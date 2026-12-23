/**
 * The host of the call actor: the clients' second state runtime, beside the
 * app actor (./app-machine.ts). `startCallHost` starts it on a client's
 * Layers for a renderer; `refreshModesOnConnect` keeps the modes on offer
 * those of the server the chat is connected to.
 */

import { Context, Effect, Exit, Layer, Scope } from "effect";
import { createEffectActor, type EffectActor } from "@xstate/effect";
import { transition } from "xstate";

import type { AppHost } from "./app-machine";
import type { TaggedMessage } from "./app/app.events";
import { connectionOf } from "./app/app.selectors";
import { invitationAnsweredBy } from "./call-invite";
import { actions, guards, initialContext, inputs } from "./call/call.actions";
import { actors, effects } from "./call/call.effects";
import { messageToCallEvent, toCallModel } from "./call/call.events";
import { createCallMachine } from "./call/call.machine";
import type { CallModel } from "./call/call.types";
import { CallAudio, type CallLevels } from "./services/call-audio.service";
import type { CallServices } from "./services/call.layer";

/** The call machine: `callMachineSpec` wired to its TypeScript and Effect logic. */
export const callMachine = createCallMachine({
  context: initialContext,
  actors,
  actions,
  guards,
  inputs,
  effects,
});

export type CallActor = EffectActor<typeof callMachine>;

/** The call actor as a renderer hosts it: UI Msgs in, call Models out. */
export interface CallHost {
  readonly actor: CallActor;
  /** False where this platform cannot make calls (`CallAudio.available`). */
  readonly available: boolean;
  readonly model: () => CallModel;
  /** Send a call Msg (`{ _tag, ...fields }`) to the actor as its event. */
  readonly send: (message: TaggedMessage) => void;
  /** Ask the server which calls it offers. A no-op where calls cannot run. */
  readonly refreshModes: () => void;
  /**
   * How loud the microphone and Laika are now, for the call screen's figure
   * to read each frame. Not state: it never passes through the actor.
   */
  readonly levels: () => CallLevels;
  /** Called after every snapshot the actor takes. */
  readonly subscribe: (listener: () => void) => { unsubscribe(): void };
  /** Stops the actor; a call in progress ends and releases the microphone. */
  readonly stop: () => void;
}

export function startCallHost(layer: Layer.Layer<CallServices>): CallHost {
  const scope = Effect.runSync(Scope.make());
  const services = Effect.runSync(Layer.buildWithScope(layer, scope));
  const audio = Context.get(services, CallAudio);
  const actor = Effect.runSync(
    createEffectActor(callMachine).pipe(
      Effect.provideContext(services),
      Scope.provide(scope),
    ),
  );
  return {
    actor,
    available: audio.available,
    model: () => toCallModel(actor.getSnapshot()),
    send: (message) => {
      const event = messageToCallEvent(message);
      // The actor takes the event from its mailbox, after the tap is over.
      // Audio must be unlocked during it, and only if a call will start.
      const [next] = transition(
        callMachine,
        actor.getSnapshot() as never,
        event as never,
      );
      if (
        toCallModel(actor.getSnapshot()).status === "idle" &&
        toCallModel(next as never).status === "connecting"
      ) {
        audio.unlock();
      }
      actor.send(event as never);
    },
    refreshModes: () => {
      if (audio.available) {
        actor.send({ type: "MODES_REQUESTED", data: {} } as never);
      }
    },
    levels: () => audio.levels(),
    subscribe: (listener) => actor.subscribe(() => listener()),
    stop: () => {
      Effect.runFork(Scope.close(scope, Exit.void));
    },
  };
}

/**
 * Load the modes each time the chat connects: at start, after a drop (the
 * server may have restarted with other plugins) and on a move to another
 * server. Returns the cleanup.
 */
export function refreshModesOnConnect(app: AppHost, call: CallHost): () => void {
  let connected = false;
  const check = () => {
    const now =
      connectionOf(app.actor.getSnapshot().value)._tag === "Connected";
    if (now && !connected) call.refreshModes();
    connected = now;
  };
  const subscription = app.subscribe(check);
  check();
  return () => subscription.unsubscribe();
}

/**
 * The app host, with the answer of a call invitation also starting the call.
 * The tap goes to the app actor as any answer does (the label is the reply
 * the server records), and to the call actor as `AnsweredCallInvite`, in the
 * same tap so audio can be unlocked. The two actors stay apart: only this
 * seam sees both. Which invitation, if any, is read from the chat before the
 * tap lands; a replayed invitation is no tap, so it never starts a call.
 */
export function linkCallInvites(app: AppHost, call: CallHost): AppHost {
  return {
    ...app,
    send: (message, options) => {
      const invite = invitationAnsweredBy(app.model().messages, message);
      app.send(message, options);
      if (invite) {
        call.send({
          _tag: "AnsweredCallInvite",
          modeId: invite.mode,
          title: invite.title,
        });
      }
    },
  };
}

export { callLayer, type CallServices } from "./services/call.layer";
export type { CallModel, CallVoice } from "./call/call.types";
export type { CallLevels } from "./services/call-audio.service";
