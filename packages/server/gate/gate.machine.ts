/**
 * Typed server conversation-gate statechart (`packages/server/gate/gate.machine.ts`),
 * defined as a pure TypeScript `StatechartSpec` and interpreted directly at
 * runtime via `createStatechartMachine()` with zero codegen and zero JSON files.
 */
import type { AnyActorLogic, InputFrom, OutputFrom } from "xstate";
import type { EffectActionArgs } from "@xstate/effect";
import type { Effect } from "effect";
import {
  compileJsonMachine,
  createStatechartMachine,
  type StatechartSpec,
} from "@laika/shared/statecharts/statechart.schema";
import type { Context, Events, Input } from "./gate.types";

export const conversationGateMachineSpec: StatechartSpec<
  keyof ConversationGateActions & string,
  keyof ConversationGateEffects & string,
  keyof ConversationGateGuards & string,
  ConversationGateStateId,
  keyof ConversationGateActorSources & string,
  keyof ConversationGateInputs & string,
  keyof Context & string
> = {
  id: "conversationGate",
  description:
    "Server conversation gate statechart: parallel question and secret regions deciding how the next user message is routed.",
  module: "../packages/server/gate",
  types: "./gate.types",
  hasInput: true,
  contextKeys: ["openQuestions", "openSecrets"],
  type: "parallel",
  states: {
    question: {
      initial: "restoringQuestion",
      states: {
        restoringQuestion: {
          always: [
            {
              guard: "hasOpenQuestion",
              target: "awaitingAnswer",
            },
            {
              target: "noQuestion",
            },
          ],
        },
        noQuestion: {
          on: {
            MessageCreatedEvent: {
              guard: "isQuestion",
              target: "awaitingAnswer",
              actions: ["openQuestion"],
            },
          },
        },
        awaitingAnswer: {
          initial: "waitingForDeadline",
          on: {
            MessageCreatedEvent: {
              guard: "isQuestion",
              target: "awaitingAnswer",
              actions: ["openQuestion"],
            },
            MessageActionSelectedEvent: [
              {
                guard: "answersOnlyOpenQuestion",
                target: "noQuestion",
                actions: ["closeQuestion"],
              },
              {
                guard: "answersOpenQuestion",
                target: "awaitingAnswer",
                actions: ["closeQuestion"],
              },
            ],
          },
          states: {
            waitingForDeadline: {
              invoke: {
                id: "answerDeadline",
                src: "answerDeadline",
                input: "currentDeadline",
                onDone: {
                  target: "cancellingExpired",
                  effects: ["cancelUnanswered"],
                },
              },
            },
            cancellingExpired: {},
          },
        },
      },
    },
    secret: {
      initial: "restoringSecret",
      states: {
        restoringSecret: {
          always: [
            {
              guard: "hasOpenSecret",
              target: "awaitingSecret",
            },
            {
              target: "noSecret",
            },
          ],
        },
        noSecret: {
          on: {
            MessageCreatedEvent: {
              guard: "isSecretRequest",
              target: "awaitingSecret",
              actions: ["openSecret"],
            },
          },
        },
        awaitingSecret: {
          on: {
            MessageCreatedEvent: {
              guard: "isSecretRequest",
              target: "awaitingSecret",
              actions: ["openSecret"],
            },
            MessageActionSelectedEvent: [
              {
                guard: "resolvesOnlyOpenSecret",
                target: "noSecret",
                actions: ["closeSecret"],
              },
              {
                guard: "resolvesOpenSecret",
                target: "awaitingSecret",
                actions: ["closeSecret"],
              },
            ],
          },
        },
      },
    },
  },
};

const compiledGateMachine = compileJsonMachine(
  conversationGateMachineSpec,
  "packages/server/gate/gate.machine.ts",
);

export const conversationGateMachineId = compiledGateMachine.name;
export const conversationGateMachineVersion = compiledGateMachine.version;

export type ConversationGateStateId =
  | "question"
  | "restoringQuestion"
  | "noQuestion"
  | "awaitingAnswer"
  | "waitingForDeadline"
  | "cancellingExpired"
  | "secret"
  | "restoringSecret"
  | "noSecret"
  | "awaitingSecret";

export type ConversationGateStatePath =
  | "question"
  | "question.restoringQuestion"
  | "question.noQuestion"
  | "question.awaitingAnswer"
  | "question.awaitingAnswer.waitingForDeadline"
  | "question.awaitingAnswer.cancellingExpired"
  | "secret"
  | "secret.restoringSecret"
  | "secret.noSecret"
  | "secret.awaitingSecret";

export const conversationGateStatePaths = [
  "question",
  "question.restoringQuestion",
  "question.noQuestion",
  "question.awaitingAnswer",
  "question.awaitingAnswer.waitingForDeadline",
  "question.awaitingAnswer.cancellingExpired",
  "secret",
  "secret.restoringSecret",
  "secret.noSecret",
  "secret.awaitingSecret",
] as const;

export type ConversationGateLeafStatePath =
  | "question.restoringQuestion"
  | "question.noQuestion"
  | "question.awaitingAnswer.waitingForDeadline"
  | "question.awaitingAnswer.cancellingExpired"
  | "secret.restoringSecret"
  | "secret.noSecret"
  | "secret.awaitingSecret";

export type ConversationGateEventType =
  | "MessageActionSelectedEvent"
  | "MessageCreatedEvent";

export type ConversationGateInternalEventType = never;

export type ConversationGateEvent = Events[ConversationGateEventType];
export type ConversationGateInternalEvent = {
  readonly type: ConversationGateInternalEventType;
};
export type ConversationGateDoneEvent<TOutput> = {
  readonly type: "xstate.done.actor";
  readonly actorId: string;
  readonly output: TOutput;
};
export type ConversationGateErrorEvent = {
  readonly type: "xstate.error.actor";
  readonly actorId: string;
  readonly error: unknown;
};
export type ConversationGateAnyEvent<
  A extends ConversationGateActorSources = ConversationGateActorSources,
> =
  | ConversationGateEvent
  | ConversationGateInternalEvent
  | ConversationGateDoneEvent<OutputFrom<A["answerDeadline"]>>
  | ConversationGateErrorEvent
  | { readonly type: "xstate.init" };

type Exact<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never]
  ? true
  : {
      readonly onlyInStatechart: Exclude<A, B>;
      readonly onlyInTypeScript: Exclude<B, A>;
    };
type LiteralTypes = {
  [K in ConversationGateEventType]: Events[K] extends { readonly type: K }
    ? true
    : { readonly typeIsNotTheLiteral: K };
}[ConversationGateEventType];

export const conversationGateContract: {
  readonly events: Exact<ConversationGateEventType, keyof Events>;
  readonly eventTypesAreLiterals: LiteralTypes;
  readonly datamodel: Exact<"openQuestions" | "openSecrets", keyof Context>;
} = {
  events: true,
  eventTypesAreLiterals: true,
  datamodel: true,
};

export type ConversationGateActorSources = {
  readonly answerDeadline: AnyActorLogic;
};

type Args<E> = { readonly context: Context; readonly event: E };
export type ConversationGateContextPatch = Partial<Context> | void;

export type ConversationGateActions<
  _A extends ConversationGateActorSources = ConversationGateActorSources,
> = {
  readonly closeQuestion: (
    args: Args<Events["MessageActionSelectedEvent"]>,
  ) => ConversationGateContextPatch;
  readonly closeSecret: (
    args: Args<Events["MessageActionSelectedEvent"]>,
  ) => ConversationGateContextPatch;
  readonly openQuestion: (
    args: Args<Events["MessageCreatedEvent"]>,
  ) => ConversationGateContextPatch;
  readonly openSecret: (
    args: Args<Events["MessageCreatedEvent"]>,
  ) => ConversationGateContextPatch;
};

export type ConversationGateGuards<
  A extends ConversationGateActorSources = ConversationGateActorSources,
> = {
  readonly answersOnlyOpenQuestion: (
    args: Args<Events["MessageActionSelectedEvent"]>,
  ) => boolean;
  readonly answersOpenQuestion: (
    args: Args<Events["MessageActionSelectedEvent"]>,
  ) => boolean;
  readonly hasOpenQuestion: (
    args: Args<ConversationGateAnyEvent<A>>,
  ) => boolean;
  readonly hasOpenSecret: (args: Args<ConversationGateAnyEvent<A>>) => boolean;
  readonly isQuestion: (args: Args<Events["MessageCreatedEvent"]>) => boolean;
  readonly isSecretRequest: (
    args: Args<Events["MessageCreatedEvent"]>,
  ) => boolean;
  readonly resolvesOnlyOpenSecret: (
    args: Args<Events["MessageActionSelectedEvent"]>,
  ) => boolean;
  readonly resolvesOpenSecret: (
    args: Args<Events["MessageActionSelectedEvent"]>,
  ) => boolean;
};

export type ConversationGateInputs<
  A extends ConversationGateActorSources = ConversationGateActorSources,
> = {
  readonly currentDeadline: (
    args: Args<ConversationGateAnyEvent<A>>,
  ) => InputFrom<A["answerDeadline"]>;
};

export type ConversationGateEffects<
  A extends ConversationGateActorSources = ConversationGateActorSources,
> = {
  readonly cancelUnanswered: (
    args: EffectActionArgs<
      Context,
      ConversationGateDoneEvent<OutputFrom<A["answerDeadline"]>>
    >,
  ) => Effect.Effect<void, never, any>;
};

export interface ConversationGateImplementation<
  A extends ConversationGateActorSources,
  X extends ConversationGateEffects<A>,
> {
  readonly context: (input: Input) => Context;
  readonly actors: A;
  readonly actions: ConversationGateActions<A>;
  readonly guards: ConversationGateGuards<A>;
  readonly inputs: ConversationGateInputs<A>;
  readonly effects: X;
}

export function createConversationGateMachine<
  const A extends ConversationGateActorSources,
  const X extends ConversationGateEffects<A>,
>(impl: ConversationGateImplementation<A, X>) {
  return createStatechartMachine<
    Context,
    Events,
    Input,
    A,
    X,
    ConversationGateActions<A>,
    ConversationGateGuards<A>,
    ConversationGateInputs<A>
  >(
    conversationGateMachineSpec,
    impl,
    "packages/server/gate/gate.machine.ts",
  );
}
