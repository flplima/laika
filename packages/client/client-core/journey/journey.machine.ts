/**
 * Typed chat-journey model-based test statechart (`packages/client/client-core/journey/journey.machine.ts`),
 * defined as a pure TypeScript `StatechartSpec` and interpreted directly at
 * runtime via `createStatechartMachine()` with zero codegen and zero JSON files.
 */
import {
  compileJsonMachine,
  createStatechartMachine,
  type StatechartSpec,
} from "@laika/shared/statecharts/statechart.schema";
import type { Context, Events } from "./journey.types";

export const chatJourneyMachineSpec: StatechartSpec<
  never,
  never,
  never,
  ChatJourneyStateId,
  never,
  never,
  never
> = {
  id: "chatJourney",
  description:
    "Model-based test statechart for the user-visible chat journey (connection x question options).",
  module: "../packages/client/client-core/journey",
  types: "./journey.types",
  initial: "composerOnline",
  states: {
    composerOnline: {
      on: {
        ASSISTANT_ASKS: "questionOnline",
        CONNECTION_DROPS: "composerOffline",
      },
    },
    questionOnline: {
      on: {
        USER_TAPS_OPTION: "composerOnline",
        USER_DISMISSES: "composerOnline",
        QUESTION_TIMES_OUT: "composerOnline",
        CONNECTION_DROPS: "questionOffline",
      },
    },
    composerOffline: {
      on: {
        RECONNECTS: "composerOnline",
      },
    },
    questionOffline: {
      on: {
        USER_DISMISSES: "composerOffline",
        USER_TAPS_OPTION: "answerQueued",
        RECONNECTS: "questionOnline",
      },
    },
    answerQueued: {
      on: {
        RECONNECTS: "composerOnline",
        USER_DISMISSES: "composerOffline",
      },
    },
  },
};

const compiledJourneyMachine = compileJsonMachine(
  chatJourneyMachineSpec,
  "packages/client/client-core/journey/journey.machine.ts",
);

export const chatJourneyMachineId = compiledJourneyMachine.name;
export const chatJourneyMachineVersion = compiledJourneyMachine.version;

export type ChatJourneyStateId =
  | "composerOnline"
  | "questionOnline"
  | "composerOffline"
  | "questionOffline"
  | "answerQueued";

export type ChatJourneyStatePath =
  | "composerOnline"
  | "questionOnline"
  | "composerOffline"
  | "questionOffline"
  | "answerQueued";

export const chatJourneyStatePaths = [
  "composerOnline",
  "questionOnline",
  "composerOffline",
  "questionOffline",
  "answerQueued",
] as const;

export type ChatJourneyLeafStatePath =
  | "composerOnline"
  | "questionOnline"
  | "composerOffline"
  | "questionOffline"
  | "answerQueued";

export type ChatJourneyEventType =
  | "ASSISTANT_ASKS"
  | "CONNECTION_DROPS"
  | "QUESTION_TIMES_OUT"
  | "RECONNECTS"
  | "USER_DISMISSES"
  | "USER_TAPS_OPTION";

export type ChatJourneyInternalEventType = never;

export type ChatJourneyEvent = Events[ChatJourneyEventType];
export type ChatJourneyInternalEvent = {
  readonly type: ChatJourneyInternalEventType;
};

type Exact<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never]
  ? true
  : {
      readonly onlyInStatechart: Exclude<A, B>;
      readonly onlyInTypeScript: Exclude<B, A>;
    };
type LiteralTypes = {
  [K in ChatJourneyEventType]: Events[K] extends { readonly type: K }
    ? true
    : { readonly typeIsNotTheLiteral: K };
}[ChatJourneyEventType];

export const chatJourneyContract: {
  readonly events: Exact<ChatJourneyEventType, keyof Events>;
  readonly eventTypesAreLiterals: LiteralTypes;
} = {
  events: true,
  eventTypesAreLiterals: true,
};

export type ChatJourneyActorSources = Record<string, never>;
export type ChatJourneyActions<
  _A extends ChatJourneyActorSources = ChatJourneyActorSources,
> = Record<string, never>;
export type ChatJourneyGuards<
  _A extends ChatJourneyActorSources = ChatJourneyActorSources,
> = Record<string, never>;
export type ChatJourneyInputs<
  _A extends ChatJourneyActorSources = ChatJourneyActorSources,
> = Record<string, never>;
export type ChatJourneyEffects<
  _A extends ChatJourneyActorSources = ChatJourneyActorSources,
> = Record<string, never>;

export interface ChatJourneyImplementation<
  A extends ChatJourneyActorSources = ChatJourneyActorSources,
  X extends ChatJourneyEffects<A> = ChatJourneyEffects<A>,
> {
  readonly context: Context;
  readonly actors: A;
  readonly actions: ChatJourneyActions<A>;
  readonly guards: ChatJourneyGuards<A>;
  readonly inputs: ChatJourneyInputs<A>;
  readonly effects: X;
}

export function createChatJourneyMachine<
  const A extends ChatJourneyActorSources = ChatJourneyActorSources,
  const X extends ChatJourneyEffects<A> = ChatJourneyEffects<A>,
>(impl: ChatJourneyImplementation<A, X>) {
  return createStatechartMachine<
    Context,
    Events,
    void,
    A,
    X,
    ChatJourneyActions<A>,
    ChatJourneyGuards<A>,
    ChatJourneyInputs<A>
  >(
    chatJourneyMachineSpec,
    impl,
    "packages/client/client-core/journey/journey.machine.ts",
  );
}
