/**
 * Headless iOS Native host (`packages/client/view/chat.ios-runtime.ts`)
 *
 * Runs the XState app actor (`startAppHost`) as the state runtime and draws
 * its chat Model with `renderIosNativeTree`, without any DOM or React
 * runtime. Where the platform makes calls (`callLayer` with an available
 * `CallAudio`), the call actor (`startCallHost`) runs beside it: its Model is
 * drawn on the same screen, its taps go to it, and Answer on an invitation
 * starts a call (`linkCallInvites`). Every Msg the tree emits (a tap, typing) goes to the actor as the
 * event it maps to (`messageToAppEvent`); timers are the
 * machine's own delayed sends, and foregrounding and backgrounding are
 * platform events sent to the actor (`APP_FOREGROUNDED`, `APP_BACKGROUNDED`:
 * the stream stays closed while the app is off screen).
 *
 * Used by:
 * 1. Apple JavaScriptCore (`JSContext`) on iOS via `mountIosApp()`,
 *    pushing serialized `IosNativeNode` trees to `NativeViewBridge.swift`
 *    (`__laikaOnRender`) and handling `__laikaDispatchTap`,
 *    `__laikaDispatchInput`, `__laikaAppForeground` and `__laikaAppBackground`.
 * 2. Mobile integration and model-based tests (`packages/client-mobile/src/__tests__/`),
 *    exercising the exact iOS Native `IosNativeNode` tree against all shared
 *    scenarios and all 12 transitions of the journey model.
 */

import { Option, type Layer } from "effect";
import { startAppHost, type ClientServices } from "../client-core/app-machine";
import {
  linkCallInvites,
  refreshModesOnConnect,
  startCallHost,
  type CallServices,
} from "../client-core/call-machine";
import type { CallMessage, CallModel } from "./call.model";
import {
  extractIosScreenText,
  findIosTapHandlerByLabel,
  isIosComposerVisible,
  renderIosNativeTree,
  type IosNativeNode,
  type IosNativeRenderSnapshot,
} from "./chat.ios-binding";
import { Message, type Model } from "./chat.model";
import { serverLinkTarget } from "../client-core/server-link";

export interface IosNativeRuntimeOptions {
  readonly layer: Layer.Layer<ClientServices>;
  /** The call actor's services; absent or unavailable: no calls here. */
  readonly callLayer?: Layer.Layer<CallServices>;
  readonly onRender?: (snapshot: IosNativeRenderSnapshot, model: Model) => void;
  /**
   * The app's servers (`<origin>/api`, the one in use first): a tapped link
   * to one of them opens in the app's sheet (`openLink`). Absent: every link
   * opens outside the app.
   */
  readonly serverBases?: () => ReadonlyArray<string>;
}

export interface IosNativeRuntimeHandle {
  readonly getModel: () => Model;
  /** The call Model, where calls work here; null elsewhere. */
  readonly getCallModel: () => CallModel | null;
  readonly dispatchCallMessage: (msg: CallMessage) => void;
  readonly getSnapshot: () => IosNativeRenderSnapshot;
  readonly getRoot: () => IosNativeNode;
  readonly getScreenText: (options?: {
    readonly invertedTranscript?: boolean;
  }) => string;
  readonly isComposerVisible: () => boolean;
  readonly isConnected: () => boolean;
  readonly dispatchMessage: (msg: Message) => void;
  readonly dispatchTap: (handlerId: number) => boolean;
  readonly dispatchInput: (handlerId: number, text: string) => boolean;
  readonly tapByLabel: (label: string) => boolean;
  readonly submitText: (text: string) => void;
  readonly loadOlder: () => void;
  readonly foreground: () => void;
  /** The app left the screen: the stream closes until `foreground`. */
  readonly background: () => void;
  /**
   * A tapped link: true when it opened in the app's sheet (a link to the
   * app's own server that can be shown as text), false when the caller opens
   * it outside the app. `title`: the label it came with, if any.
   */
  readonly openLink: (url: string, title?: string | null) => boolean;
  readonly dispose: () => void;
}

/**
 * At most one render per this many milliseconds for updates that do not come
 * from the user (a frame at 60 Hz). See "Render coalescing" below.
 */
export const RENDER_FRAME_MS = 16;

export const startIosNativeRuntime = async (
  options: IosNativeRuntimeOptions,
): Promise<IosNativeRuntimeHandle> => {
  const chatHost = startAppHost(options.layer);
  const callHost = options.callLayer ? startCallHost(options.callLayer) : null;
  // The call host runs only where calls work: elsewhere it is stopped, the
  // view offers no Call button and Answer says why.
  const call = callHost?.available ? callHost : null;
  if (callHost && !call) callHost.stop();
  const app = call ? linkCallInvites(chatHost, call) : chatHost;
  const stopModes = call ? refreshModesOnConnect(chatHost, call) : () => {};

  let disposed = false;
  let currentModel: Model = app.model();
  let currentCall: CallModel | null = call ? call.model() : null;
  let currentSnapshot: IosNativeRenderSnapshot = renderIosNativeTree(
    currentModel,
    currentCall ?? undefined,
  );

  const notifyRender = (skipNativeBridge = false) => {
    currentSnapshot = renderIosNativeTree(
      currentModel,
      currentCall ?? undefined,
    );
    options.onRender?.(currentSnapshot, currentModel);
    if (skipNativeBridge) return;
    const g = globalThis as { __laikaOnRender?: (json: string) => void };
    if (typeof g.__laikaOnRender === "function") {
      g.__laikaOnRender(currentSnapshot.toJSON());
    }
  };

  // ── Render coalescing ────────────────────────────────────────────────────
  // Rendering is the expensive part here: the whole tree is rebuilt,
  // serialized to JSON and decoded by Swift on the main thread. A catch-up
  // delivers hundreds of server events back to back, two model updates each,
  // so rendering after every update made startup crawl. Updates now mark the
  // view dirty and at most one render runs per frame. What the user does
  // (taps, typing) still renders at once, and every read of the snapshot
  // flushes first, so callers never see a stale tree.
  let renderDirty = false;
  let bridgeOnFlush = true;
  let renderTimer: ReturnType<typeof setTimeout> | null = null;

  const flushRender = () => {
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    if (!renderDirty || disposed) return;
    renderDirty = false;
    notifyRender(!bridgeOnFlush);
  };

  const scheduleRender = (bridge: boolean, immediate: boolean) => {
    renderDirty = true;
    // The latest state decides: an intermediate state that should not reach
    // Swift (more history requested, not loaded yet) is skipped only while
    // it is still the newest one.
    bridgeOnFlush = bridge;
    if (immediate) {
      flushRender();
      return;
    }
    if (renderTimer === null) {
      renderTimer = setTimeout(() => {
        renderTimer = null;
        flushRender();
      }, RENDER_FRAME_MS);
    }
  };

  /** Requesting older history moves the window before the rows arrive;
   *  showing that would make the transcript jump. */
  const bridgeFor = (prev: Model, next: Model): boolean =>
    !(next.loadingOlderMessages === true && prev.loadingOlderMessages !== true);

  const onSnapshot = () => {
    if (disposed) return;
    const prevModel = currentModel;
    currentModel = app.model();
    scheduleRender(bridgeFor(prevModel, currentModel), false);
  };
  const subscription = app.subscribe(onSnapshot);
  const callSubscription = call?.subscribe(() => {
    if (disposed) return;
    currentCall = call.model();
    scheduleRender(true, false);
  });

  /** Send a call Msg to the call actor; it is the user's, so render now. */
  const dispatchCallMessage = (msg: CallMessage): void => {
    if (disposed || !call) return;
    call.send(msg);
    currentCall = call.model();
    scheduleRender(true, true);
  };

  /**
   * Send a UI Msg to the actor as its event. `immediate` (input from the
   * user) renders the state it leads to right away.
   */
  const dispatchMessage = (msg: Message, immediate = false): void => {
    if (disposed) return;
    app.send(msg, { userInput: immediate });
    if (immediate) {
      const prevModel = currentModel;
      currentModel = app.model();
      scheduleRender(bridgeFor(prevModel, currentModel), true);
    }
  };

  // Swift's handler ids come from the last tree it was sent, which is
  // `currentSnapshot` until the next flush, so these resolve against it
  // without flushing first.
  const dispatchTap = (handlerId: number): boolean => {
    if (disposed) return false;
    const maybeMsg = currentSnapshot.dispatchTap(handlerId);
    if (Option.isSome(maybeMsg)) {
      // Read before the Msg re-renders and renumbers the handlers.
      const then = currentSnapshot.callAfterTap(handlerId);
      dispatchMessage(maybeMsg.value, true);
      if (Option.isSome(then)) dispatchCallMessage(then.value);
      return true;
    }
    const maybeCallMsg = currentSnapshot.dispatchCallTap(handlerId);
    if (Option.isSome(maybeCallMsg)) {
      dispatchCallMessage(maybeCallMsg.value);
      return true;
    }
    return false;
  };

  const dispatchInput = (handlerId: number, text: string): boolean => {
    if (disposed) return false;
    const maybeMsg = currentSnapshot.dispatchInput(handlerId, text);
    if (Option.isSome(maybeMsg)) {
      dispatchMessage(maybeMsg.value, true);
      return true;
    }
    return false;
  };

  /** The snapshot, rendered up to the latest model. */
  const latestSnapshot = (): IosNativeRenderSnapshot => {
    flushRender();
    return currentSnapshot;
  };

  const tapByLabel = (label: string): boolean => {
    const handlerId = findIosTapHandlerByLabel(latestSnapshot().root, label);
    if (handlerId === null) return false;
    return dispatchTap(handlerId);
  };

  const submitText = (text: string): void => {
    if (disposed) return;
    dispatchMessage(Message.ChangedDraft({ value: text }), true);
    dispatchMessage(Message.SubmittedDraft(), true);
  };

  const loadOlder = (): void => {
    if (disposed) return;
    dispatchMessage(Message.RequestedLoadOlderMessages(), true);
  };

  const foreground = (): void => {
    if (disposed) return;
    dispatchMessage(Message.ForegroundedApp(), true);
  };

  const background = (): void => {
    if (disposed) return;
    dispatchMessage(Message.BackgroundedApp(), true);
  };

  const openLink = (url: string, title?: string | null): boolean => {
    if (disposed) return false;
    const target = serverLinkTarget(
      String(url),
      options.serverBases?.() ?? [],
      typeof title === "string" ? title : null,
    );
    if (!target) return false;
    dispatchMessage(Message.OpenedAttachmentSheet(target), true);
    return true;
  };

  // Expose JavaScriptCore global callbacks for Swift (`NativeViewBridge.swift`)
  // and `__laikaActor` compatibility hook for existing scenario tests.
  const g = globalThis as Record<string, unknown>;
  g.__laikaDispatchTap = dispatchTap;
  g.__laikaDispatchInput = dispatchInput;
  g.__laikaLoadOlder = loadOlder;
  g.__laikaAppForeground = foreground;
  g.__laikaAppBackground = background;
  g.__laikaOpenLink = openLink;
  g.__laikaActor = {
    send: (event: unknown) => {
      if (!event || typeof event !== "object") return;
      const e = event as {
        type?: string;
        data?: { content?: string };
        messageId?: string;
      };
      if (
        e.type === "USER_MESSAGE_SUBMITTED" &&
        typeof e.data?.content === "string"
      ) {
        submitText(e.data.content);
      } else if (e.type === "APP_FOREGROUNDED") {
        foreground();
      } else if (e.type === "APP_BACKGROUNDED") {
        background();
      } else if (
        e.type === "CANCEL_PENDING_QUESTION" &&
        typeof e.messageId === "string"
      ) {
        dispatchMessage(
          Message.DismissedQuestion({ messageId: e.messageId }),
          true,
        );
      }
    },
  };

  // Out-of-process control for development: the macOS app forwards
  // `bin/macos-ctl` commands here when launched with LAIKA_DEBUG_CONTROL=1.
  // Strings in, a JSON string out, so Swift never touches JS objects.
  const debugState = (): string => {
    let model: unknown;
    try {
      model = JSON.parse(JSON.stringify(currentModel));
    } catch {
      model = "unserializable";
    }
    return JSON.stringify({
      connection: currentModel.connection._tag,
      composerVisible: isIosComposerVisible(latestSnapshot().root),
      screenText: extractIosScreenText(latestSnapshot().root),
      model,
      call: currentCall,
    });
  };
  g.__laikaDebug = {
    send: (text: string): string => {
      submitText(String(text));
      return JSON.stringify({ ok: true });
    },
    tap: (label: string): string =>
      JSON.stringify({ ok: tapByLabel(String(label)) }),
    // Typed, not sent: what the field does with a long or many-line draft.
    draft: (text: string): string => {
      if (!disposed) {
        dispatchMessage(Message.ChangedDraft({ value: String(text) }), true);
      }
      return JSON.stringify({ ok: true });
    },
    state: debugState,
  };

  // Initial render (the actor has already started loading messages)
  notifyRender();

  return {
    getModel: () => currentModel,
    getCallModel: () => currentCall,
    dispatchCallMessage,
    getSnapshot: latestSnapshot,
    getRoot: () => latestSnapshot().root,
    getScreenText: (opts) => extractIosScreenText(latestSnapshot().root, opts),
    isComposerVisible: () => isIosComposerVisible(latestSnapshot().root),
    isConnected: () => currentModel.connection._tag === "Connected",
    dispatchMessage,
    dispatchTap,
    dispatchInput,
    tapByLabel,
    submitText,
    loadOlder,
    foreground,
    background,
    openLink,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (renderTimer !== null) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }
      delete g.__laikaDispatchTap;
      delete g.__laikaDispatchInput;
      delete g.__laikaLoadOlder;
      delete g.__laikaAppForeground;
      delete g.__laikaAppBackground;
      delete g.__laikaOpenLink;
      delete g.__laikaActor;
      delete g.__laikaDebug;
      subscription.unsubscribe();
      callSubscription?.unsubscribe();
      stopModes();
      call?.stop();
      app.stop();
    },
  };
};
