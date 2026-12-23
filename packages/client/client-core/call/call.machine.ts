/**
 * The live voice call statechart, a pure `StatechartSpec` interpreted at
 * runtime. The clients run it beside the app machine, not inside it: a call
 * lives and dies on its own socket, and chat keeps working while it runs.
 *
 * `inCall` invokes the audio session (`CallAudio.start`) for as long as the
 * call lasts, so leaving it by any path closes the socket and frees the
 * microphone. A socket that drops mid-call is the session's to take back:
 * the machine only shows `reconnecting` until it says how that went.
 */
import type { AnyActorLogic, InputFrom } from "xstate";
import type { EffectActionArgs } from "@xstate/effect";
import type { Effect } from "effect";
import {
  compileJsonMachine,
  createStatechartMachine,
  type StatechartSpec,
} from "@laika/shared/statecharts/statechart.schema";
import type { Context, Events, InternalEvents } from "./call.types";

/**
 * Stop waiting for a call to wind down (the server's `ended`, then the audio
 * left to play). Longer than the audio service's own drain limit.
 */
export const END_TIMEOUT_DELAY = "12s";

const hangUp = { target: "idle", actions: ["clearCall"] } as const;

/** `ended`: play what is left, or say what went wrong. */
const onEnded = [
  {
    guard: "endedBadly",
    target: "failed",
    actions: ["storeEnd", "storeEndFailure"],
  },
  { target: "ending", actions: ["storeEnd"] },
] as const;

export const callMachineSpec: StatechartSpec<
  keyof CallActions & string,
  keyof CallEffects & string,
  keyof CallGuards & string,
  CallStateId,
  keyof CallActorSources & string,
  keyof CallInputs & string,
  keyof Context & string
> = {
  id: "call",
  description:
    "A live voice call: the modes on offer, the call in progress and how it ended.",
  module: "../packages/client/client-core/call",
  types: "./call.types",
  contextKeys: [
    "modes",
    "pickerOpen",
    "mode",
    "callId",
    "remainingSec",
    "limitSec",
    "phase",
    "muted",
    "turns",
    "tools",
    "bookmarks",
    "lines",
    "lineSeq",
    "assistantSpeaking",
    "minimized",
    "notice",
    "endReason",
    "failure",
  ],
  initial: "idle",
  on: {
    MODES_REQUESTED: { effects: ["loadModes"] },
    MODES_LOADED: { actions: ["storeModes"] },
  },
  states: {
    idle: {
      on: {
        PICKER_TOGGLED: { actions: ["togglePicker"] },
        MODE_SELECTED: {
          guard: "modeIsKnown",
          target: "inCall",
          actions: ["beginCall"],
        },
        // Answering an invitation: its mode may be one this server does not
        // list (it came from another), so it starts by id. In a call, the
        // answer starts nothing.
        INVITE_ANSWERED: { target: "inCall", actions: ["beginInvitedCall"] },
      },
    },
    inCall: {
      initial: "connecting",
      invoke: { id: "session", src: "session", input: "sessionInput" },
      on: {
        TIMER_TICKED: { actions: ["storeTimer"] },
        TRANSCRIPT_RECEIVED: { actions: ["storeTurn"] },
        INTERRUPTED: { actions: ["closeAssistantTurn"] },
        TOOL_CHANGED: { actions: ["storeTool"] },
        BOOKMARK_ADDED: { actions: ["countBookmark"] },
        NOTICE_RECEIVED: { actions: ["storeNotice"] },
        PLAYBACK_CHANGED: { actions: ["storePlayback"] },
        CALL_MINIMIZED: { actions: ["minimize"] },
        CALL_RESTORED: { actions: ["restore"] },
        SESSION_FAILED: { target: "failed", actions: ["storeFailure"] },
        SESSION_CLOSED: { target: "failed", actions: ["storeDropped"] },
      },
      states: {
        connecting: {
          on: {
            CALL_STARTED: { target: "live", actions: ["storeStarted"] },
            CALL_ENDED: onEnded,
            END_REQUESTED: hangUp,
          },
        },
        live: {
          on: {
            MUTE_TOGGLED: { actions: ["toggleMuted"], effects: ["sendMute"] },
            EXTEND_REQUESTED: { effects: ["sendExtend"] },
            CALL_ENDED: onEnded,
            CALL_DROPPED: { target: "reconnecting", actions: ["storeDrop"] },
            END_REQUESTED: { target: "ending", effects: ["sendEnd"] },
          },
        },
        reconnecting: {
          on: {
            CALL_RESUMED: { target: "live", actions: ["storeTimer"] },
            // The answer to a resume that came too late: the call is gone,
            // however it ended.
            CALL_ENDED: {
              target: "failed",
              actions: ["storeEnd", "storeEndFailure"],
            },
            // The session gave up.
            SESSION_FAILED: {
              target: "failed",
              actions: ["storeDropped", "storeFailure"],
            },
            // There is nobody to tell: leave, and the server lets it go.
            END_REQUESTED: hangUp,
          },
        },
        ending: {
          entry: [
            {
              send: "END_TIMEOUT",
              delay: END_TIMEOUT_DELAY,
              id: "endTimeout",
            },
          ],
          exit: [{ cancel: "endTimeout" }],
          on: {
            CALL_ENDED: { actions: ["storeEnd"] },
            // The user is done with this call however it closes, and a
            // second End does not wait for the server.
            SESSION_CLOSED: hangUp,
            SESSION_FAILED: hangUp,
            END_TIMEOUT: hangUp,
            END_REQUESTED: hangUp,
          },
        },
      },
    },
    failed: {
      // What went wrong is said on the call screen, minimized or not.
      entry: [{ action: "restore" }],
      on: {
        FAILURE_DISMISSED: hangUp,
        INVITE_ANSWERED: { target: "inCall", actions: ["beginInvitedCall"] },
      },
    },
  },
};

const compiledCallMachine = compileJsonMachine(
  callMachineSpec,
  "packages/client/client-core/call/call.machine.ts",
);

export const callMachineVersion = compiledCallMachine.version;

export type CallStateId =
  | "idle"
  | "inCall"
  | "connecting"
  | "live"
  | "reconnecting"
  | "ending"
  | "failed";

export type CallEventType = keyof Events & string;
export type CallEvent = Events[CallEventType];
export type CallAnyEvent = CallEvent | InternalEvents[keyof InternalEvents];

type Exact<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never]
  ? true
  : {
      readonly onlyInStatechart: Exclude<A, B>;
      readonly onlyInTypeScript: Exclude<B, A>;
    };

/** The context keys the spec declares are the ones the context has. */
export const callContract: {
  readonly datamodel: Exact<
    (typeof callMachineSpec.contextKeys & {})[number],
    keyof Context
  >;
} = { datamodel: true };

export type CallActorSources = { readonly session: AnyActorLogic };

type Args<E> = { readonly context: Context; readonly event: E };
export type CallContextPatch = Partial<Context> | void;
type On<K extends CallEventType> = (args: Args<Events[K]>) => CallContextPatch;
type OnAny = (args: Args<CallAnyEvent>) => CallContextPatch;

export type CallActions = {
  readonly storeModes: On<"MODES_LOADED">;
  readonly togglePicker: On<"PICKER_TOGGLED">;
  readonly beginCall: On<"MODE_SELECTED">;
  readonly beginInvitedCall: On<"INVITE_ANSWERED">;
  readonly storeStarted: On<"CALL_STARTED">;
  readonly storeTimer: On<"TIMER_TICKED" | "CALL_RESUMED">;
  readonly storeDrop: On<"CALL_DROPPED">;
  readonly storeTurn: On<"TRANSCRIPT_RECEIVED">;
  readonly closeAssistantTurn: On<"INTERRUPTED">;
  readonly storeTool: On<"TOOL_CHANGED">;
  readonly countBookmark: On<"BOOKMARK_ADDED">;
  readonly storeNotice: On<"NOTICE_RECEIVED">;
  readonly storePlayback: On<"PLAYBACK_CHANGED">;
  readonly minimize: On<"CALL_MINIMIZED">;
  readonly restore: OnAny;
  readonly toggleMuted: On<"MUTE_TOGGLED">;
  readonly storeEnd: On<"CALL_ENDED">;
  readonly storeEndFailure: On<"CALL_ENDED">;
  readonly storeFailure: On<"SESSION_FAILED">;
  readonly storeDropped: On<"SESSION_CLOSED" | "SESSION_FAILED">;
  readonly clearCall: OnAny;
};

export type CallGuards = {
  readonly modeIsKnown: (args: Args<Events["MODE_SELECTED"]>) => boolean;
  readonly endedBadly: (args: Args<Events["CALL_ENDED"]>) => boolean;
};

export type CallInputs<A extends CallActorSources = CallActorSources> = {
  readonly sessionInput: (args: Args<CallAnyEvent>) => InputFrom<A["session"]>;
};

type Fx = (
  args: EffectActionArgs<Context, CallAnyEvent>,
) => Effect.Effect<void, never, any>;

export type CallEffects = {
  readonly loadModes: Fx;
  readonly sendMute: Fx;
  readonly sendExtend: Fx;
  readonly sendEnd: Fx;
};

export interface CallImplementation<
  A extends CallActorSources,
  X extends CallEffects,
> {
  readonly context: Context;
  readonly actors: A;
  readonly actions: CallActions;
  readonly guards: CallGuards;
  readonly inputs: CallInputs<A>;
  readonly effects: X;
}

export function createCallMachine<
  const A extends CallActorSources,
  const X extends CallEffects,
>(impl: CallImplementation<A, X>) {
  return createStatechartMachine<
    Context,
    Events,
    void,
    A,
    X,
    CallActions,
    CallGuards,
    CallInputs<A>
  >(callMachineSpec, impl, "packages/client/client-core/call/call.machine.ts");
}
