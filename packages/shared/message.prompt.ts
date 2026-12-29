/**
 * What an assistant message asks the user, as one typed value: its buttons
 * and the rules its answer follows. The server reads these rules, never the
 * kind of message, so a new kind of question is a new preset, not a new `if`
 * in every subscriber.
 *
 * A message states one explicitly (`MessageCreatedData.prompt`), or one is
 * derived from the older wire fields every client already sends and reads:
 * `callInvite` gives the strict preset, `actions` the loose one. See
 * {@link promptOf}. Pure: no I/O, runs on the server and in every client.
 */
import type { CallInvite } from "./call";
import type { MessageCreatedData } from "./events";

/** One button of a prompt. */
export interface PromptButton {
  /**
   * Stable within its prompt. A derived prompt names them as documented on
   * {@link promptOf}; an explicit prompt names its own.
   */
  readonly id: string;
  /** What the button says, and what an old client posts as `selected`. */
  readonly label: string;
  /**
   * What the button does, for a reader that needs more than its label: a call
   * invitation's buttons are `answer`, `snooze` and `decline`.
   */
  readonly role?: string;
}

export interface MessagePrompt {
  /** `"question"`, `"callInvite"`, later others. Descriptive: no rule reads it. */
  readonly kind: string;
  readonly buttons: ReadonlyArray<PromptButton>;
  /**
   * How a typed reply is matched to a button. `exact`: only a button's label
   * (trimmed, any case) answers it, and an answer naming no button is
   * rejected. `loose`: the labels, then the model; any answer is taken.
   */
  readonly match: "exact" | "loose";
  /**
   * A reply that picks no button closes it unanswered (`selected: null`).
   * When false, such a reply passes it by and goes on as an ordinary
   * message, and the prompt stays open.
   */
  readonly closedByOtherMessages: boolean;
  /** A second answer, once it has one, is ignored. */
  readonly firstAnswerWins: boolean;
  /** An answer at or after its deadline is ignored. */
  readonly lateAnswersIgnored: boolean;
  /** A failing handler of the plugin that asked it cancels it (`selected: null`). */
  readonly cancelledByHandlerFailure: boolean;
  /** While open, the clients put its buttons in place of the message field. */
  readonly capturesComposer: boolean;
  /** The clients keep it answerable across a reload or a restart, until its deadline. */
  readonly answerableAfterReload: boolean;
  /** How long (ms) it waits for an answer, from the message's own timestamp. */
  readonly timeoutMs: number;
  /**
   * The APNs category its push notification carries, whose buttons answer it
   * from the notification. Null: a plain notification.
   */
  readonly pushCategory: string | null;
}

/** How long a question waits for an answer unless it says otherwise. */
export const DEFAULT_QUESTION_TIMEOUT_MS = 10 * 60_000;
/** How long an invitation to a call waits unless it says otherwise (as the clients). */
export const DEFAULT_CALL_INVITE_TIMEOUT_MS = 60 * 60_000;

/**
 * APNs categories of an invitation to a call: the iPhone registers both, with
 * the buttons Answer, Later and Not now (Later only in the first).
 */
export const CALL_INVITE_CATEGORY = "LAIKA_CALL_INVITE";
export const CALL_INVITE_NO_SNOOZE_CATEGORY = "LAIKA_CALL_INVITE_NO_SNOOZE";

const timeoutOr = (timeout: number | undefined, fallback: number): number =>
  typeof timeout === "number" && timeout > 0 ? timeout : fallback;

/**
 * The loose preset: an ordinary question with buttons. Button `i` has id
 * `String(i)`, its position in `labels`.
 */
export const questionPrompt = (
  labels: ReadonlyArray<string>,
  timeoutMs?: number,
): MessagePrompt => ({
  kind: "question",
  buttons: labels.map((label, i) => ({ id: String(i), label })),
  match: "loose",
  closedByOtherMessages: true,
  firstAnswerWins: false,
  lateAnswersIgnored: false,
  cancelledByHandlerFailure: true,
  capturesComposer: true,
  answerableAfterReload: false,
  timeoutMs: timeoutOr(timeoutMs, DEFAULT_QUESTION_TIMEOUT_MS),
  pushCategory: null,
});

/**
 * The strict preset: an invitation to a call. Its buttons are `answer`,
 * `snooze` (when it has one) and `decline`, each with that word as both its
 * id and its role.
 */
export const callInvitePrompt = (invite: CallInvite, timeoutMs?: number): MessagePrompt => ({
  kind: "callInvite",
  buttons: [
    { id: "answer", label: invite.answer, role: "answer" },
    ...(invite.snooze ? [{ id: "snooze", label: invite.snooze, role: "snooze" }] : []),
    { id: "decline", label: invite.decline, role: "decline" },
  ],
  match: "exact",
  closedByOtherMessages: false,
  firstAnswerWins: true,
  lateAnswersIgnored: true,
  cancelledByHandlerFailure: false,
  // Its buttons take the message field's place, as a question's do: the
  // app is usually opened from its push, to answer it.
  capturesComposer: true,
  answerableAfterReload: true,
  timeoutMs: timeoutOr(timeoutMs, DEFAULT_CALL_INVITE_TIMEOUT_MS),
  pushCategory: invite.snooze ? CALL_INVITE_CATEGORY : CALL_INVITE_NO_SNOOZE_CATEGORY,
});

/**
 * What a message asks, or null when it asks nothing: its explicit `prompt`;
 * else the strict preset from `callInvite` (ids `answer`/`snooze`/`decline`);
 * else the loose preset from `actions` (ids `"0"`, `"1"`, … by position);
 * else null. `answerTimeoutMs` is the derived presets' `timeoutMs`.
 */
export const promptOf = (
  data: Pick<MessageCreatedData, "prompt" | "callInvite" | "actions" | "answerTimeoutMs">,
): MessagePrompt | null => {
  if (data.prompt) return data.prompt;
  if (data.callInvite) return callInvitePrompt(data.callInvite, data.answerTimeoutMs);
  if (data.actions && data.actions.length > 0) return questionPrompt(data.actions, data.answerTimeoutMs);
  return null;
};

/** Epoch ms after which a prompt asked at `askedAt` has gone unanswered. */
export const promptDeadline = (prompt: MessagePrompt, askedAt: number): number =>
  askedAt + prompt.timeoutMs;

/** What is known about a prompt when an answer to it arrives. */
export interface PromptState {
  /** It already has an answer. */
  readonly answered: boolean;
  /** Epoch ms, see {@link promptDeadline}. */
  readonly deadline: number;
}

/** An answer, as `MessageActionSelectedEvent` carries it. */
export interface PromptAnswer {
  /** A button's label, or null for "no response" / dismissed. */
  readonly selected: string | null;
  /** The button's id, when the client sent it. */
  readonly buttonId?: string;
}

export type AnswerVerdict =
  | {
      readonly accepted: true;
      /** The button it picks; null for "no response", or a loose answer naming none. */
      readonly button: PromptButton | null;
    }
  | {
      readonly accepted: false;
      readonly reason: "unknown_button" | "late" | "already_answered";
    };

/**
 * Whether `answer` answers `prompt`, by the prompt's rules. `selected: null`
 * (no response, dismissed) never names an unknown button. A `buttonId` is
 * looked up first; `selected`, when both are sent, must be that button's
 * label. A loose prompt takes any answer it is still open to.
 */
export const acceptAnswer = (
  prompt: MessagePrompt,
  state: PromptState,
  answer: PromptAnswer,
  now: number,
): AnswerVerdict => {
  if (prompt.firstAnswerWins && state.answered) {
    return { accepted: false, reason: "already_answered" };
  }
  if (prompt.lateAnswersIgnored && now >= state.deadline) {
    return { accepted: false, reason: "late" };
  }
  const byId =
    answer.buttonId !== undefined ? prompt.buttons.find((b) => b.id === answer.buttonId) : undefined;
  const byLabel =
    answer.selected !== null ? prompt.buttons.find((b) => b.label === answer.selected) : undefined;
  const button =
    answer.buttonId !== undefined
      ? byId !== undefined && (answer.selected === null || answer.selected === byId.label)
        ? byId
        : undefined
      : byLabel;
  const names = answer.buttonId !== undefined || answer.selected !== null;
  if (prompt.match === "exact" && names && button === undefined) {
    return { accepted: false, reason: "unknown_button" };
  }
  return { accepted: true, button: button ?? null };
};
