/**
 * React glue for the XState app actor (`AppHost`), platform-agnostic: no DOM,
 * no `react-dom`. A React host reads the chat Model with `useAppModel(host)`
 * and draws it with `viewChat` + the React binding
 * (`@laika/client/view/chat.react-binding`).
 *
 * XState decides, React renders: the hook is a `useSyncExternalStore` over the
 * host's `subscribe` / `model`, and its `dispatch` sends every UI Msg to the
 * actor as user input.
 */

import {
  useCallback,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { AppHost } from "../client-core/app-machine";
import type { CallHost, CallModel } from "../client-core/call-machine";
import type { CallMessage } from "../view/call.model";
import { makeReactCallPieces } from "../view/call.react-binding";
import { viewCall } from "../view/call.ui";
import type { Message, Model } from "../view/chat.model";
import { makeReactUiBuilder, reactView } from "../view/chat.react-binding";
import type { CallChrome } from "../view/chat.ui";

/** An actor's host seen as a React external store. */
export interface ModelStore<M, Msg> {
  readonly subscribe: (onChange: () => void) => () => void;
  /** The current Model; the same object until something changes. */
  readonly getSnapshot: () => M;
  /** A UI Msg: user input, so its Model is the next snapshot at once. */
  readonly dispatch: (message: Msg) => void;
}

export type AppModelStore = ModelStore<Model, Message>;

/** What the store needs of a host: `AppHost` and `CallHost` both have it. */
interface ModelHost<M, Msg> {
  readonly model: () => M;
  readonly send: (
    message: Msg,
    options?: { readonly userInput?: boolean },
  ) => void;
  readonly subscribe: (listener: () => void) => { unsubscribe(): void };
}

/** Runs `draw` before the next frame; returns a cancel. */
export type ScheduleFrame = (draw: () => void) => () => void;

const nextAnimationFrame: ScheduleFrame = (draw) => {
  if (typeof requestAnimationFrame === "function") {
    const handle = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(handle);
  }
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) draw();
  });
  return () => {
    cancelled = true;
  };
};

/**
 * Wrap a host as a store.
 *
 * The actor's snapshots are drawn once per animation frame, as the old MVU runtime's
 * renderer did: a catch-up makes the actor take a snapshot per server event,
 * and a frame shows the latest Model only, computed once (`model()` is
 * lazy and cached until the next change).
 *
 * User input is drawn at once: `dispatch` sends the Msg with
 * `{ userInput: true }`, which applies it to the host's `model()` before the
 * actor gets to it, and notifies React in the same event. A controlled
 * `<textarea>` needs exactly that: its value must change in the same event.
 */
export function createModelStore<M, Msg>(
  host: ModelHost<M, Msg>,
  scheduleFrame: ScheduleFrame = nextAnimationFrame,
): ModelStore<M, Msg> {
  const listeners = new Set<() => void>();
  let cached: M | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let cancelFrame: (() => void) | null = null;
  const draw = () => {
    cancelFrame?.();
    cancelFrame = null;
    cached = null;
    for (const listener of listeners) listener();
  };
  const actorChanged = () => {
    cancelFrame ??= scheduleFrame(() => {
      cancelFrame = null;
      draw();
    });
  };
  return {
    subscribe: (onChange) => {
      listeners.add(onChange);
      if (unsubscribeHost === null) {
        const subscription = host.subscribe(actorChanged);
        unsubscribeHost = () => subscription.unsubscribe();
        // Whatever the actor did while nobody listened.
        actorChanged();
      }
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0 && unsubscribeHost !== null) {
          unsubscribeHost();
          unsubscribeHost = null;
          cancelFrame?.();
          cancelFrame = null;
        }
      };
    },
    getSnapshot: () => (cached ??= host.model()),
    dispatch: (message) => {
      host.send(message, { userInput: true });
      draw();
    },
  };
}

/**
 * The host's chat Model, re-rendered on every change, and the `dispatch` the
 * React binding hands its Msgs to.
 */
export function useAppModel(host: AppHost): {
  readonly model: Model;
  readonly dispatch: (message: Message) => void;
} {
  const store = useMemo(
    () => createModelStore<Model, Message>(host),
    [host],
  );
  const model = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const dispatch = useCallback(
    (message: Message) => store.dispatch(message),
    [store],
  );
  return { model, dispatch };
}

/**
 * The whole chat, `viewChat` drawn with the React binding, kept current.
 * `call` is what `useCallView` returns, on a client that makes calls.
 */
export function useChatView(
  host: AppHost,
  call?: ReactCallView,
  /** The recorder's level, for the recording composer's waveform. */
  voiceLevel?: () => number,
): ReactNode {
  const { model, dispatch } = useAppModel(host);
  return reactView(model, dispatch, call, call?.dispatch, voiceLevel);
}

/** `viewCall`'s pieces, and the call actor's dispatch (the drawer's call row). */
export interface ReactCallView extends CallChrome<ReactNode> {
  readonly dispatch?: (message: CallMessage) => void;
}

/**
 * The Call button, the choice of mode, the call screen and its pill, kept
 * current, for `useChatView`.
 */
export function useCallView(host: CallHost): ReactCallView {
  const store = useMemo(
    () => createModelStore<CallModel, CallMessage>(host),
    [host],
  );
  const model = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const ui = useMemo(
    () => ({
      ...makeReactUiBuilder<CallMessage>(store.dispatch),
      ...makeReactCallPieces(store.dispatch, host.levels),
    }),
    [store, host],
  );
  return useMemo(
    () => ({ ...viewCall(model, ui), dispatch: store.dispatch }),
    [model, ui, store],
  );
}
