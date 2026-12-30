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
import {
  acceptAnswer,
  promptDeadline,
  promptOf,
} from "@laika/shared/message.prompt";
import type { Context, Events, OpenQuestion } from "./gate.types";

type Actors = typeof actors;

export const emptyContext: Context = { openQuestions: [], openSecrets: [] };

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

/**
 * The open question this selection closes, if any. Any answer the question's
 * rules take closes it, and so does a late one: past its deadline it is over
 * either way. Only an answer naming none of an exact prompt's buttons (or
 * typed to a prompt with no text field) leaves
 * it open. The log is what ingest let in, so this agrees with it.
 */
const closedBy = (
  context: Context,
  event: Events["MessageActionSelectedEvent"],
): OpenQuestion | undefined => {
  const question = context.openQuestions.find((q) => q.id === event.data.messageId);
  if (!question) return undefined;
  const verdict = acceptAnswer(
    question.prompt,
    { answered: false, deadline: question.deadline },
    {
      selected: event.data.selected,
      ...(event.data.buttonId !== undefined ? { buttonId: event.data.buttonId } : {}),
      ...(event.data.text !== undefined ? { text: event.data.text } : {}),
    },
    event.timestamp,
  );
  return verdict.accepted || (verdict.reason !== "unknown_button" && verdict.reason !== "no_input")
    ? question
    : undefined;
};

export const guards: ConversationGateGuards<Actors> = {
  isQuestion: ({ event }) =>
    // A button or a text field: promptOf is null for a prompt with neither.
    event.data.role === "assistant" && promptOf(event.data) !== null,

  isSecretRequest: ({ event }) =>
    event.data.role === "assistant" && secretRequestOf(event.data.metadata) !== null,

  hasOpenQuestion: ({ context }) => context.openQuestions.length > 0,
  hasOpenSecret: ({ context }) => context.openSecrets.length > 0,

  answersOpenQuestion: ({ context, event }) => closedBy(context, event) !== undefined,
  answersOnlyOpenQuestion: ({ context, event }) =>
    context.openQuestions.length === 1 && closedBy(context, event) !== undefined,

  resolvesOpenSecret: ({ context, event }) =>
    context.openSecrets.some((s) => s.id === event.data.messageId),
  resolvesOnlyOpenSecret: ({ context, event }) =>
    context.openSecrets.length === 1 &&
    context.openSecrets[0]!.id === event.data.messageId,
};

export const actions: ConversationGateActions<Actors> = {
  openQuestion: ({ context, event }) => {
    // isQuestion guards this transition: the message has a prompt.
    const prompt = promptOf(event.data)!;
    const question: OpenQuestion = {
      id: event.id,
      actions: prompt.buttons.map((b) => b.label),
      // From the message's own timestamp, not from "now": a fold at boot (or
      // a replay) computes the same deadline the live server did.
      deadline: promptDeadline(prompt, event.timestamp),
      ...(event.origin ? { origin: event.origin } : {}),
      prompt,
      ...(event.data.askedBy ? { askedBy: event.data.askedBy } : {}),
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
  // Every open question's deadline, not only the newest one's: the timer
  // (gate.effects) waits for the earliest one this server expires.
  openDeadlines: ({ context }) => ({
    questions: context.openQuestions.map((q) => ({
      id: q.id,
      deadline: q.deadline,
      ...(q.origin !== undefined ? { origin: q.origin } : {}),
    })),
  }),
};
