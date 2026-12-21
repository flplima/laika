/**
 * The conversation gate's pure logic: which messages open a question or a
 * secret request, which answers close one, and when a question expires.
 * statecharts/conversation-gate.machine.json decides when each runs; nothing here
 * does I/O.
 */
import type {
  ConversationGateActions,
  ConversationGateGuards,
  ConversationGateInputs,
} from "./gate.machine";
import type { actors } from "./gate.effects";
import type { Context, OpenQuestion } from "./gate.types";

/** How long a question waits for an answer unless it says otherwise. */
export const DEFAULT_ANSWER_TIMEOUT_MS = 10 * 60 * 1000;

type Actors = typeof actors;

export const emptyContext: Context = { openQuestions: [], openSecrets: [] };

const currentQuestion = (context: Context): OpenQuestion | undefined =>
  context.openQuestions.at(-1);

const secretRequestOf = (
  metadata: Record<string, unknown> | null | undefined,
): { skill: string; handler: string } | null => {
  const req = metadata?.secretRequest as
    | { skill?: unknown; handler?: unknown }
    | undefined;
  return typeof req?.skill === "string" && typeof req.handler === "string"
    ? { skill: req.skill, handler: req.handler }
    : null;
};

export const guards: ConversationGateGuards<Actors> = {
  isQuestion: ({ event }) =>
    event.data.role === "assistant" && (event.data.actions?.length ?? 0) > 0,

  isSecretRequest: ({ event }) =>
    event.data.role === "assistant" && secretRequestOf(event.data.metadata) !== null,

  hasOpenQuestion: ({ context }) => context.openQuestions.length > 0,
  hasOpenSecret: ({ context }) => context.openSecrets.length > 0,

  answersOpenQuestion: ({ context, event }) =>
    context.openQuestions.some((q) => q.id === event.data.messageId),
  answersOnlyOpenQuestion: ({ context, event }) =>
    context.openQuestions.length === 1 &&
    context.openQuestions[0]!.id === event.data.messageId,

  resolvesOpenSecret: ({ context, event }) =>
    context.openSecrets.some((s) => s.id === event.data.messageId),
  resolvesOnlyOpenSecret: ({ context, event }) =>
    context.openSecrets.length === 1 &&
    context.openSecrets[0]!.id === event.data.messageId,
};

export const actions: ConversationGateActions<Actors> = {
  openQuestion: ({ context, event }) => {
    const timeout = event.data.answerTimeoutMs;
    const question: OpenQuestion = {
      id: event.id,
      actions: event.data.actions ?? [],
      // From the message's own timestamp, not from "now": a fold at boot (or
      // a replay) computes the same deadline the live server did.
      deadline:
        event.timestamp +
        (typeof timeout === "number" && timeout > 0 ? timeout : DEFAULT_ANSWER_TIMEOUT_MS),
      ...(event.origin ? { origin: event.origin } : {}),
      ...(event.data.callInvite ? { callInvite: true } : {}),
    };
    return {
      openQuestions: [
        ...context.openQuestions.filter((q) => q.id !== question.id),
        question,
      ],
    };
  },

  closeQuestion: ({ context, event }) => ({
    openQuestions: context.openQuestions.filter((q) => q.id !== event.data.messageId),
  }),

  openSecret: ({ context, event }) => {
    const req = secretRequestOf(event.data.metadata)!;
    return {
      openSecrets: [
        ...context.openSecrets.filter((s) => s.id !== event.id),
        { id: event.id, ...req },
      ],
    };
  },

  closeSecret: ({ context, event }) => ({
    openSecrets: context.openSecrets.filter((s) => s.id !== event.data.messageId),
  }),
};

export const inputs: ConversationGateInputs<Actors> = {
  currentDeadline: ({ context }) => ({
    deadline: currentQuestion(context)?.deadline ?? 0,
  }),
};

export { currentQuestion };
