/**
 * What a stored message asks, as the clients read it: its prompt
 * (`@laika/shared/message.prompt`) and where its answer stands. Pure: every
 * client reads questions and invitations through here, never through the
 * message's raw metadata.
 *
 * `ServerEvents` folds a `MessageCreatedEvent` into the message's metadata
 * JSON: `actions`, `answered`, `selected` (and `answeredText`, a typed
 * answer), and, when the server sent them,
 * `prompt`, `callInvite` and `answerTimeoutMs`. That is all `promptOf` needs,
 * so a message stored before the server sent `prompt` (or from an old
 * server) gets the prompt derived from `callInvite` or `actions`.
 */

import {
  promptDeadline,
  promptOf,
  type MessagePrompt,
  type PromptButton,
} from "@laika/shared/message.prompt";
import type { CallInvite } from "@laika/shared/call";

/** A message's prompt and where its answer stands. */
export interface MessagePromptState {
  readonly prompt: MessagePrompt;
  /** It has an answer (a button, or none: dismissed, missed). */
  readonly answered: boolean;
  /** The label it was answered with; null when unanswered or answered with none. */
  readonly selected: string | null;
  /** The button `selected` names, if one does. */
  readonly button: PromptButton | null;
  /** The typed answer it was answered with (`MessagePrompt.input`); null otherwise. */
  readonly text: string | null;
  /** Epoch ms past which it has gone unanswered (`promptDeadline`); null without a valid time. */
  readonly deadline: number | null;
  /** The invitation to a call it carries, for the card that draws one. */
  readonly callInvite: CallInvite | null;
}

type Meta = Record<string, unknown>;

const parseMeta = (metadata: string | null | undefined): Meta | null => {
  if (!metadata) return null;
  try {
    const meta = JSON.parse(metadata) as unknown;
    return typeof meta === "object" && meta !== null && !Array.isArray(meta)
      ? (meta as Meta)
      : null;
  } catch {
    return null;
  }
};

const isString = (v: unknown): v is string => typeof v === "string";

/** The invitation in `callInvite`, or null when it is not one. */
export const asCallInvite = (value: unknown): CallInvite | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    !isString(v.mode) ||
    !v.mode ||
    !isString(v.answer) ||
    !isString(v.decline) ||
    !(v.snooze === null || v.snooze === undefined || isString(v.snooze))
  ) {
    return null;
  }
  return {
    mode: v.mode,
    title: isString(v.title) && v.title ? v.title : v.mode,
    answer: v.answer,
    snooze: isString(v.snooze) ? v.snooze : null,
    decline: v.decline,
  };
};

const asButton = (value: unknown): PromptButton | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!isString(v.id) || !isString(v.label)) return null;
  return isString(v.role)
    ? { id: v.id, label: v.label, role: v.role }
    : { id: v.id, label: v.label };
};

const asInput = (value: unknown): { readonly placeholder: string } | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  return isString(v.placeholder) ? { placeholder: v.placeholder } : null;
};

/**
 * An explicit prompt, checked field by field; null when any is off. It asks
 * something: a button, or a text field (`input`) with no buttons at all.
 */
const asPrompt = (value: unknown): MessagePrompt | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const input = asInput(v.input);
  if (!Array.isArray(v.buttons) || (v.buttons.length === 0 && !input)) return null;
  const buttons = v.buttons.map(asButton);
  if (buttons.some((b) => b === null)) return null;
  const flags = [
    "closedByOtherMessages",
    "firstAnswerWins",
    "lateAnswersIgnored",
    "cancelledByHandlerFailure",
    "capturesComposer",
    "answerableAfterReload",
  ] as const;
  if (
    !isString(v.kind) ||
    (v.match !== "exact" && v.match !== "loose") ||
    typeof v.timeoutMs !== "number" ||
    !(v.pushCategory === null || isString(v.pushCategory)) ||
    flags.some((f) => typeof v[f] !== "boolean")
  ) {
    return null;
  }
  return {
    kind: v.kind,
    buttons: buttons as PromptButton[],
    match: v.match,
    closedByOtherMessages: v.closedByOtherMessages as boolean,
    firstAnswerWins: v.firstAnswerWins as boolean,
    lateAnswersIgnored: v.lateAnswersIgnored as boolean,
    cancelledByHandlerFailure: v.cancelledByHandlerFailure as boolean,
    capturesComposer: v.capturesComposer as boolean,
    answerableAfterReload: v.answerableAfterReload as boolean,
    timeoutMs: v.timeoutMs,
    pushCategory: (v.pushCategory as string | null) ?? null,
    ...(input ? { input } : {}),
  };
};

/**
 * The prompt in a message's metadata (an object, as on the wire or parsed):
 * `promptOf` over its checked fields. Null when it asks nothing.
 */
export const promptOfMetadata = (meta: Meta): MessagePrompt | null => {
  const prompt = asPrompt(meta.prompt);
  const callInvite = asCallInvite(meta.callInvite);
  const actions =
    Array.isArray(meta.actions) && meta.actions.every(isString)
      ? (meta.actions as string[])
      : undefined;
  const answerTimeoutMs =
    typeof meta.answerTimeoutMs === "number" ? meta.answerTimeoutMs : undefined;
  return promptOf({
    ...(prompt ? { prompt } : {}),
    ...(callInvite ? { callInvite } : {}),
    ...(actions ? { actions } : {}),
    ...(answerTimeoutMs !== undefined ? { answerTimeoutMs } : {}),
  });
};

/** What the clients store of a message: enough to read its prompt. */
export interface PromptedMessage {
  readonly id: string;
  readonly role: string;
  readonly content?: string;
  readonly createdAt?: string;
  readonly metadata?: string | null;
}

/** The prompt an assistant message asks, and where it stands; null for any other. */
export const messagePromptOf = (
  message: PromptedMessage,
): MessagePromptState | null => {
  if (message.role !== "assistant") return null;
  const meta = parseMeta(message.metadata);
  if (!meta) return null;
  const prompt = promptOfMetadata(meta);
  if (!prompt) return null;
  const answered = meta.answered === true;
  const selected = answered && isString(meta.selected) ? meta.selected : null;
  const text =
    answered && selected === null && isString(meta.answeredText) && meta.answeredText
      ? meta.answeredText
      : null;
  const askedAt = message.createdAt ? Date.parse(message.createdAt) : NaN;
  return {
    prompt,
    answered,
    selected,
    button:
      selected === null
        ? null
        : (prompt.buttons.find((b) => b.label === selected) ?? null),
    text,
    deadline: Number.isFinite(askedAt) ? promptDeadline(prompt, askedAt) : null,
    callInvite: asCallInvite(meta.callInvite),
  };
};

/** The button of `prompt` a press on `label` is; null when it has none. */
export const buttonLabelled = (
  prompt: MessagePrompt,
  label: string,
): PromptButton | null => prompt.buttons.find((b) => b.label === label) ?? null;

/**
 * Whether a message's prompt still takes an answer on this client: it is
 * unanswered, the session's first catch-up is done (`serverInitializedAt`),
 * and it was asked in this session unless it is `answerableAfterReload`.
 * Its deadline closes it through the log (the server's answer event, or the
 * app machine's `expireInvites` for one that outlives a reload), never
 * through a clock read here.
 */
export const isPromptOpen = (
  message: PromptedMessage,
  state: MessagePromptState,
  serverInitializedAt: number | null,
): boolean => {
  if (serverInitializedAt === null || state.answered) return false;
  if (state.prompt.answerableAfterReload) return true;
  const createdMs = message.createdAt ? Date.parse(message.createdAt) : NaN;
  return !(Number.isFinite(createdMs) && createdMs < serverInitializedAt);
};

/** The prompt that owns the composer, see {@link activePromptOf}. */
export interface ActivePrompt {
  readonly messageId: string;
  /** The message's text, what the options bar says. */
  readonly text: string;
  /** Its buttons' labels, in order. */
  readonly labels: ReadonlyArray<string>;
  readonly state: MessagePromptState;
}

/**
 * The one rule for which prompt is active: the newest unanswered prompt that
 * `capturesComposer`, asked at or after `serverInitializedAt` (the session's
 * first catch-up) unless it is `answerableAfterReload`. A question from
 * before this session never takes the composer; an invitation from history
 * does while it is open (its deadline closes it: the app machine's `expireInvites`). Null
 * before the first catch-up. `ordered` is the transcript, oldest first.
 */
export const activePromptOf = (
  ordered: ReadonlyArray<PromptedMessage>,
  serverInitializedAt: number | null,
): ActivePrompt | null => {
  for (let i = ordered.length - 1; i >= 0; i--) {
    const msg = ordered[i];
    if (!msg) continue;
    const state = messagePromptOf(msg);
    if (!state || !state.prompt.capturesComposer) continue;
    if (!isPromptOpen(msg, state, serverInitializedAt)) continue;
    return {
      messageId: msg.id,
      text: msg.content ?? "",
      labels: state.prompt.buttons.map((b) => b.label),
      state,
    };
  }
  return null;
};

/**
 * The open prompts among `messages` that outlive a reload
 * (`answerableAfterReload`), each with its deadline. The server closes them
 * too, with a `MessageActionSelectedEvent`; this is for a client that cannot
 * wait for it (it was closed, or the event is late).
 */
export const openPromptDeadlines = (
  messages: ReadonlyArray<PromptedMessage>,
): ReadonlyArray<{ readonly id: string; readonly deadline: number }> =>
  messages.flatMap((m) => {
    const state = messagePromptOf(m);
    if (
      !state ||
      state.answered ||
      !state.prompt.answerableAfterReload ||
      state.deadline === null
    ) {
      return [];
    }
    return [{ id: m.id, deadline: state.deadline }];
  });
