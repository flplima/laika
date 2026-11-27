/**
 * Headless iOS Native host (`packages/client/view/chat.ios-runtime.ts`)
 *
 * Runs the XState app actor (`startAppHost`) as the state runtime and draws
 * its chat Model with `renderIosNativeTree`, without any DOM or React
 * runtime. Every Msg the tree emits (a tap, typing) goes to the actor as the
 * event it maps to (`messageToAppEvent`); timers are the
 * machine's own delayed sends, and foregrounding is a platform event sent to
 * the actor (`APP_FOREGROUNDED`).
 *
 * Used by:
 * 1. Apple JavaScriptCore (`JSContext`) on iOS via `mountIosApp()`,
 *    pushing serialized `IosNativeNode` trees to `NativeViewBridge.swift`
 *    (`__laikaOnRender`) and handling `__laikaDispatchTap`,
 *    `__laikaDispatchInput`, and `__laikaAppForeground`.
 * 2. Mobile integration and model-based tests (`packages/client-mobile/src/__tests__/`),
 *    exercising the exact iOS Native `IosNativeNode` tree against all shared
 *    scenarios and all 12 transitions of the journey model.
 */

import { Option, type Layer } from "effect";
import { startAppHost, type ClientServices } from "../client-core/app-machine";
import {
  extractIosScreenText,
  findIosTapHandlerByLabel,
  isIosComposerVisible,
  renderIosNativeTree,
  type IosNativeNode,
  type IosNativeRenderSnapshot,
} from "./chat.ios-binding";
import { Message, type Model } from "./chat.model";

export interface IosNativeRuntimeOptions {
  readonly layer: Layer.Layer<ClientServices>;
  readonly onRender?: (snapshot: IosNativeRenderSnapshot, model: Model) => void;
}

export interface IosNativeRuntimeHandle {
  readonly getModel: () => Model;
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
  const app = startAppHost(options.layer);

  let disposed = false;
  let currentModel: Model = app.model();
  let currentSnapshot: IosNativeRenderSnapshot =
    renderIosNativeTree(currentModel);

  const notifyRender = (skipNativeBridge = false) => {
    currentSnapshot = renderIosNativeTree(currentModel);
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
      dispatchMessage(maybeMsg.value, true);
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

  // Expose JavaScriptCore global callbacks for Swift (`NativeViewBridge.swift`)
  // and `__laikaActor` compatibility hook for existing scenario tests.
  const g = globalThis as Record<string, unknown>;
  g.__laikaDispatchTap = dispatchTap;
  g.__laikaDispatchInput = dispatchInput;
  g.__laikaLoadOlder = loadOlder;
  g.__laikaAppForeground = foreground;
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
    });
  };
  g.__laikaDebug = {
    send: (text: string): string => {
      submitText(String(text));
      return JSON.stringify({ ok: true });
    },
    tap: (label: string): string =>
      JSON.stringify({ ok: tapByLabel(String(label)) }),
    state: debugState,
  };

  // Initial render (the actor has already started loading messages)
  notifyRender();

  return {
    getModel: () => currentModel,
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
      delete g.__laikaActor;
      delete g.__laikaDebug;
      subscription.unsubscribe();
      app.stop();
    },
  };
};
