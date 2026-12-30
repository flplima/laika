/**
 * One parked tool call (an approval), as a pure TypeScript `StatechartSpec`
 * interpreted at runtime by `createStatechartMachine()`: zero codegen.
 *
 *   requested ──approve──▶ approved ──started──▶ started ──finished──▶ finished
 *       │                     │                     └──finished(unknown)──▶ unknown
 *       ├──reject──▶ rejected └──expired (at run time)──▶ expired
 *       └──expired (deadline)──▶ expired
 *
 * Every transition is an event in the log; the machine is a projection of
 * them (./actions.service folds it at boot), never a stored snapshot.
 */
import type { AnyActorLogic, InputFrom, OutputFrom } from "xstate";
import type { EffectActionArgs } from "@xstate/effect";
import type { Effect } from "effect";
import {
  compileJsonMachine,
  createStatechartMachine,
  type StatechartSpec,
} from "@laika/shared/statecharts/statechart.schema";
import type { Context, Events, Input } from "./actions.types";

export const actionMachineSpec: StatechartSpec<
  keyof ActionActions & string,
  keyof ActionEffects & string,
  keyof ActionGuards & string,
  ActionStateId,
  keyof ActionActorSources & string,
  keyof ActionInputs & string,
  keyof Context & string
> = {
  id: "action",
  description:
    "One parked tool call: requested until the user approves, rejects or lets it expire; an approved call is started, then finished.",
  module: "../packages/server/actions",
  types: "./actions.types",
  hasInput: true,
  contextKeys: ["action"],
  initial: "restoringAction",
  states: {
    restoringAction: {
      always: [
        { guard: "isRequested", target: "requested" },
        { guard: "isApproved", target: "approved" },
        { guard: "isStarted", target: "started" },
        { guard: "isFinished", target: "finished" },
        { guard: "isRejected", target: "rejected" },
        { guard: "isExpired", target: "expired" },
        { target: "unknown" },
      ],
    },
    requested: {
      initial: "waitingForDecision",
      on: {
        ActionDecidedEvent: [
          {
            guard: "approves",
            target: "approved",
            actions: ["recordDecision"],
            effects: ["runApproved"],
          },
          {
            guard: "rejects",
            target: "rejected",
            actions: ["recordDecision"],
          },
        ],
        ActionExpiredEvent: {
          target: "expired",
          actions: ["markExpired"],
        },
      },
      states: {
        waitingForDecision: {
          invoke: {
            id: "expiry",
            src: "expiryDeadline",
            input: "deadline",
            onDone: {
              target: "expiring",
              effects: ["expire"],
            },
          },
        },
        expiring: {},
      },
    },
    approved: {
      on: {
        ActionStartedEvent: {
          target: "started",
          actions: ["markStarted"],
        },
        ActionFinishedEvent: [
          { guard: "isUnknownOutcome", target: "unknown", actions: ["markFinished"] },
          { target: "finished", actions: ["markFinished"] },
        ],
        ActionExpiredEvent: {
          target: "expired",
          actions: ["markExpired"],
        },
      },
    },
    started: {
      on: {
        ActionFinishedEvent: [
          { guard: "isUnknownOutcome", target: "unknown", actions: ["markFinished"] },
          { target: "finished", actions: ["markFinished"] },
        ],
      },
    },
    finished: { type: "final" },
    rejected: { type: "final" },
    expired: { type: "final" },
    unknown: { type: "final" },
  },
};

const compiledActionMachine = compileJsonMachine(
  actionMachineSpec,
  "packages/server/actions/actions.machine.ts",
);

export const actionMachineId = compiledActionMachine.name;
export const actionMachineVersion = compiledActionMachine.version;

export type ActionStateId =
  | "restoringAction"
  | "requested"
  | "waitingForDecision"
  | "expiring"
  | "approved"
  | "started"
  | "finished"
  | "rejected"
  | "expired"
  | "unknown";

export type ActionStatePath =
  | "restoringAction"
  | "requested"
  | "requested.waitingForDecision"
  | "requested.expiring"
  | "approved"
  | "started"
  | "finished"
  | "rejected"
  | "expired"
  | "unknown";

export const actionStatePaths = [
  "restoringAction",
  "requested",
  "requested.waitingForDecision",
  "requested.expiring",
  "approved",
  "started",
  "finished",
  "rejected",
  "expired",
  "unknown",
] as const;

export type ActionEventType =
  | "ActionDecidedEvent"
  | "ActionStartedEvent"
  | "ActionFinishedEvent"
  | "ActionExpiredEvent";

export type ActionEvent = Events[ActionEventType];
export type ActionDoneEvent<TOutput> = {
  readonly type: "xstate.done.actor";
  readonly actorId: string;
  readonly output: TOutput;
};
export type ActionAnyEvent<A extends ActionActorSources = ActionActorSources> =
  | ActionEvent
  | ActionDoneEvent<OutputFrom<A["expiryDeadline"]>>
  | { readonly type: "xstate.error.actor"; readonly actorId: string; readonly error: unknown }
  | { readonly type: "xstate.init" };

type Exact<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never]
  ? true
  : {
      readonly onlyInStatechart: Exclude<A, B>;
      readonly onlyInTypeScript: Exclude<B, A>;
    };
type LiteralTypes = {
  [K in ActionEventType]: Events[K] extends { readonly type: K }
    ? true
    : { readonly typeIsNotTheLiteral: K };
}[ActionEventType];

export const actionContract: {
  readonly events: Exact<ActionEventType, keyof Events>;
  readonly eventTypesAreLiterals: LiteralTypes;
  readonly datamodel: Exact<"action", keyof Context>;
} = {
  events: true,
  eventTypesAreLiterals: true,
  datamodel: true,
};

export type ActionActorSources = {
  readonly expiryDeadline: AnyActorLogic;
};

type Args<E> = { readonly context: Context; readonly event: E };
export type ActionContextPatch = Partial<Context> | void;

export type ActionActions<_A extends ActionActorSources = ActionActorSources> = {
  readonly recordDecision: (args: Args<Events["ActionDecidedEvent"]>) => ActionContextPatch;
  readonly markStarted: (args: Args<Events["ActionStartedEvent"]>) => ActionContextPatch;
  readonly markFinished: (args: Args<Events["ActionFinishedEvent"]>) => ActionContextPatch;
  readonly markExpired: (args: Args<Events["ActionExpiredEvent"]>) => ActionContextPatch;
};

export type ActionGuards<A extends ActionActorSources = ActionActorSources> = {
  readonly isRequested: (args: Args<ActionAnyEvent<A>>) => boolean;
  readonly isApproved: (args: Args<ActionAnyEvent<A>>) => boolean;
  readonly isStarted: (args: Args<ActionAnyEvent<A>>) => boolean;
  readonly isFinished: (args: Args<ActionAnyEvent<A>>) => boolean;
  readonly isRejected: (args: Args<ActionAnyEvent<A>>) => boolean;
  readonly isExpired: (args: Args<ActionAnyEvent<A>>) => boolean;
  readonly approves: (args: Args<Events["ActionDecidedEvent"]>) => boolean;
  readonly rejects: (args: Args<Events["ActionDecidedEvent"]>) => boolean;
  readonly isUnknownOutcome: (args: Args<Events["ActionFinishedEvent"]>) => boolean;
};

export type ActionInputs<A extends ActionActorSources = ActionActorSources> = {
  readonly deadline: (args: Args<ActionAnyEvent<A>>) => InputFrom<A["expiryDeadline"]>;
};

export type ActionEffects<A extends ActionActorSources = ActionActorSources> = {
  readonly runApproved: (
    args: EffectActionArgs<Context, Events["ActionDecidedEvent"]>,
  ) => Effect.Effect<void, never, any>;
  readonly expire: (
    args: EffectActionArgs<Context, ActionDoneEvent<OutputFrom<A["expiryDeadline"]>>>,
  ) => Effect.Effect<void, never, any>;
};

export interface ActionImplementation<
  A extends ActionActorSources,
  X extends ActionEffects<A>,
> {
  readonly context: (input: Input) => Context;
  readonly actors: A;
  readonly actions: ActionActions<A>;
  readonly guards: ActionGuards<A>;
  readonly inputs: ActionInputs<A>;
  readonly effects: X;
}

export function createActionMachine<
  const A extends ActionActorSources,
  const X extends ActionEffects<A>,
>(impl: ActionImplementation<A, X>) {
  return createStatechartMachine<
    Context,
    Events,
    Input,
    A,
    X,
    ActionActions<A>,
    ActionGuards<A>,
    ActionInputs<A>
  >(actionMachineSpec, impl, "packages/server/actions/actions.machine.ts");
}
