/**
 * An invitation to a voice call: an assistant message whose `callInvite`
 * (`@laika/shared/call`) rides in its metadata beside its `actions`, read
 * through its prompt (`message-prompt.ts`): buttons with the roles `answer`,
 * `snooze` and `decline`. Pure: what the view draws from it, and which tap
 * answers it.
 *
 * The server handles snooze, decline and expiry. A client only starts the
 * call, and only when the user taps the answer (`invitationAnsweredBy`):
 * an invitation replayed from the log never starts one by itself.
 */

import type { CallInvite } from "@laika/shared/call";
import type { TaggedMessage } from "./app/app.events";
import {
  buttonLabelled,
  messagePromptOf,
  type PromptedMessage,
} from "./message-prompt";

/** What a device that cannot make calls says when asked for one. */
export const CALLS_UNAVAILABLE = "Calls aren't available on this device yet.";

/** Where an invitation stands, from its prompt's answer. */
export type CallInviteOutcome =
  | "open"
  | "answered"
  | "snoozed"
  | "declined"
  /** No answer in time (the server's `selected: null`), or dismissed here. */
  | "expired";

export interface CallInviteState {
  readonly invite: CallInvite;
  readonly outcome: CallInviteOutcome;
  /** Answer was tapped on a device that cannot make calls. */
  readonly unavailableHere: boolean;
}

const unavailableHere = (metadata: string | null | undefined): boolean => {
  try {
    return (JSON.parse(metadata ?? "null") as { callUnavailable?: unknown } | null)
      ?.callUnavailable === true;
  } catch {
    return false;
  }
};

/**
 * The invitation a message carries, and where it stands; null for others.
 * Where it stands is the role of the button it was answered with.
 */
export const callInviteOf = (message: PromptedMessage): CallInviteState | null => {
  const state = messagePromptOf(message);
  if (!state?.callInvite) return null;
  const role = state.button?.role;
  const outcome: CallInviteOutcome = !state.answered
    ? "open"
    : role === "answer"
      ? "answered"
      : role === "decline"
        ? "declined"
        : role === "snooze"
          ? "snoozed"
          : "expired";
  return {
    invite: state.callInvite,
    outcome,
    unavailableHere: unavailableHere(message.metadata),
  };
};

/** The line under an invitation once it is settled, or while it waits. */
export const callInviteStatus = (state: CallInviteState): string | null => {
  switch (state.outcome) {
    case "answered":
      return `📞 ${state.invite.answer}`;
    case "snoozed":
      return `⏰ ${state.invite.snooze ?? "Snoozed"}`;
    case "declined":
      return `✕ ${state.invite.decline}`;
    case "expired":
      return "Missed: no answer";
    case "open":
      return null;
  }
};

/**
 * The invitation a UI Msg answers, read from the chat as it is before the
 * Msg lands: a tap on the answer label of an open invitation. Null for any
 * other Msg, so the chat replaying its log never starts a call.
 */
export const invitationAnsweredBy = (
  messages: ReadonlyArray<PromptedMessage>,
  msg: TaggedMessage,
): CallInvite | null => {
  if (msg._tag !== "TappedQuestionOption") return null;
  const target = messages.find((m) => m.id === msg.messageId);
  const state = target ? messagePromptOf(target) : null;
  if (!state?.callInvite || state.answered) return null;
  return typeof msg.option === "string" &&
    buttonLabelled(state.prompt, msg.option)?.role === "answer"
    ? state.callInvite
    : null;
};
