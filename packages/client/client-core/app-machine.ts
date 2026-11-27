/**
 * The client app machine, shared by @laika/client-web and @laika/client-mobile:
 * the only state runtime the clients run. `startAppHost` starts it for a
 * renderer, and `toChatModel(snapshot)` is the `Model` the view draws.
 * `app/__tests__/app.golden.test.ts` pins it, step by step, to the `Model`
 * sequence the MVU `update` it replaced produced.
 *
 * Architectural division of responsibilities (enforced by `eslint.config.mjs`):
 * 1. XState (`app/app.machine.ts` + `app/app.actions.ts`):
 *    State management — states, transitions, timers, guards, and pure context updates.
 * 2. Rendering (`chat.ui.ts`, `chat.react-binding.ts`, `chat.ios-binding.ts`):
 *    one platform-agnostic view (`UiBuilder` + `viewChat`), drawn by React on the web
 *    (`@laika/client/react/app.hooks`) and as `IosNativeNode` trees on iOS.
 * 3. Effect (`services/`, `app/app.effects.ts`):
 *    All side effects — local database, SSE streams, HTTP POSTs, and DI Layers.
 */

import { Effect, Exit, Scope, type Layer } from "effect";
import { createEffectActor, type EffectActor } from "@xstate/effect";
import { transition } from "xstate";

import { createAppMachine } from "./app/app.machine";
import { actions, guards, initialContext, inputs } from "./app/app.actions";
import { actors, effects } from "./app/app.effects";
import { messageToAppEvent, type TaggedMessage } from "./app/app.events";
import { toChatModel } from "./app/app.selectors";
import type { ChatModel } from "./services/chat-data.schema";
import type { ClientServices } from "./services/client.layer";

/** The app machine: `appMachineSpec` wired to its TypeScript and Effect logic. */
export const appMachine = createAppMachine({
  context: initialContext,
  actors,
  actions,
  guards,
  inputs,
  effects,
});

export type AppActor = EffectActor<typeof appMachine>;
export type AppSnapshot = ReturnType<AppActor["getSnapshot"]>;

export interface AppActorHandle {
  readonly actor: AppActor;
  /** Stops the actor and interrupts everything it runs (SSE, pending saves). */
  readonly stop: () => void;
}

/**
 * Start the app machine in its own Effect scope with the client's services.
 * Synchronous: the actor exists and has its initial snapshot on return, so a
 * renderer can read it in the same frame. `stop()` closes the scope.
 */
export function startAppActor(
  layer: Layer.Layer<ClientServices>,
): AppActorHandle {
  const scope = Effect.runSync(Scope.make());
  const actor = Effect.runSync(
    createEffectActor(appMachine).pipe(
      Effect.provide(layer),
      Scope.provide(scope),
    ),
  );
  return {
    actor,
    stop: () => {
      Effect.runFork(Scope.close(scope, Exit.void));
    },
  };
}

/**
 * The snapshot `event` leads to from `snapshot`, computed with XState's pure
 * `transition` and nothing run.
 */
export function previewAppEvent(
  snapshot: AppSnapshot,
  event: { readonly type: string; readonly data?: unknown },
): AppSnapshot {
  const [next] = transition(appMachine, snapshot as never, event as never);
  return next as AppSnapshot;
}

/** The app actor as a renderer hosts it: UI Msgs in, chat Models out. */
export interface AppHost {
  readonly actor: AppActor;
  /**
   * The chat Model to draw: the actor's snapshot, plus the user input it
   * has not applied yet.
   */
  readonly model: () => ChatModel;
  /**
   * Send a UI Msg (`{ _tag, ...fields }`) to the actor as its event
   * (`messageToAppEvent`). `userInput` also applies it to `model()` at once.
   */
  readonly send: (
    message: TaggedMessage,
    options?: { readonly userInput?: boolean },
  ) => void;
  /** Called after every snapshot the actor takes. */
  readonly subscribe: (listener: () => void) => { unsubscribe(): void };
  readonly stop: () => void;
}

/**
 * Start the app actor for a renderer, shared by the web and iOS clients.
 *
 * The actor applies events from its mailbox, a moment after they are sent.
 * What the user does must still show in the same frame (the old MVU
 * `update` was synchronous), so user input is also applied with XState's
 * pure `transition` (`previewAppEvent`) on top of the actor's snapshot,
 * until the actor has applied it itself (its `@xstate.transition`
 * inspection event names the same event object).
 */
export function startAppHost(layer: Layer.Layer<ClientServices>): AppHost {
  const { actor, stop } = startAppActor(layer);
  type AppEvent = ReturnType<typeof messageToAppEvent>;
  const unapplied: AppEvent[] = [];
  const inspection = actor.inspect((inspected) => {
    if (inspected.type !== "@xstate.transition" || unapplied.length === 0) {
      return;
    }
    const event = (inspected as { readonly event?: unknown }).event;
    const index = unapplied.indexOf(event as AppEvent);
    if (index >= 0) unapplied.splice(index, 1);
  });
  return {
    actor,
    model: () =>
      toChatModel(
        unapplied.reduce(
          (snapshot, event) => previewAppEvent(snapshot, event),
          actor.getSnapshot(),
        ),
      ),
    send: (message, options) => {
      const event = messageToAppEvent(message);
      if (options?.userInput) unapplied.push(event);
      actor.send(event as never);
    },
    subscribe: (listener) => actor.subscribe(() => listener()),
    stop: () => {
      inspection.unsubscribe();
      stop();
    },
  };
}

export { clientLayer, type ClientServices } from "./services/client.layer";
export { REPLAY_PROGRESS_THRESHOLD, SECRET_MASK } from "./app/app.actions";
export { messageToAppEvent, toChatModel };
export type { Context as AppContext, QueuedMessage } from "./app/app.types";
export type { AppStatePath } from "./app/app.machine";
