/**
 * An invitation to a voice call: an assistant message whose `callInvite`
 * (`@laika/shared/call`) rides in its metadata beside its `actions`. Pure:
 * what the view draws from it, and which tap answers it.
 *
 * The server handles snooze, decline and expiry. A client only starts the
 * call, and only when the user taps the answer (`invitationAnsweredBy`):
 * an invitation replayed from the log never starts one by itself.
 */

import type { CallInvite } from "@laika/shared/call";
import type { TaggedMessage } from "./app/app.events";

/** What a device that cannot make calls says when asked for one. */
export const CALLS_UNAVAILABLE = "Calls aren't available on this device yet.";

/** Where an invitation stands, from its action-button state. */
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

interface InviteMeta {
  readonly callInvite?: unknown;
  readonly answerTimeoutMs?: unknown;
  readonly answered?: unknown;
  readonly selected?: unknown;
  readonly callUnavailable?: unknown;
}

const parseMeta = (metadata: string | null | undefined): InviteMeta | null => {
  if (!metadata) return null;
  try {
    const meta = JSON.parse(metadata) as unknown;
    return typeof meta === "object" && meta !== null ? (meta as InviteMeta) : null;
  } catch {
    return null;
  }
};

const asInvite = (value: unknown): CallInvite | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.mode !== "string" ||
    !v.mode ||
    typeof v.answer !== "string" ||
    typeof v.decline !== "string" ||
    !(v.snooze === null || v.snooze === undefined || typeof v.snooze === "string")
  ) {
    return null;
  }
  return {
    mode: v.mode,
    title: typeof v.title === "string" && v.title ? v.title : v.mode,
    answer: v.answer,
    snooze: typeof v.snooze === "string" ? v.snooze : null,
    decline: v.decline,
  };
};

const outcomeOf = (invite: CallInvite, meta: InviteMeta): CallInviteOutcome => {
  if (meta.answered !== true) return "open";
  switch (meta.selected) {
    case invite.answer:
      return "answered";
    case invite.decline:
      return "declined";
    default:
      return invite.snooze !== null && meta.selected === invite.snooze
        ? "snoozed"
        : "expired";
  }
};

/** The invitation a message carries, and where it stands; null for others. */
export const callInviteOf = (message: {
  readonly role: string;
  readonly metadata?: string | null;
}): CallInviteState | null => {
  if (message.role !== "assistant") return null;
  const meta = parseMeta(message.metadata);
  const invite = meta ? asInvite(meta.callInvite) : null;
  if (!meta || !invite) return null;
  return {
    invite,
    outcome: outcomeOf(invite, meta),
    unavailableHere: meta.callUnavailable === true,
  };
};

/**
 * How long an invitation waits for an answer when the server does not say
 * (`answerTimeoutMs` on the message).
 */
export const DEFAULT_INVITE_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * The open invitations among `messages`, each with the time (epoch ms) past
 * which it has missed: its message's time plus its `answerTimeoutMs`. The
 * server says so too, with a `MessageActionSelectedEvent`; this is for a
 * client that cannot wait for it (it was closed, or the event is late).
 */
export const openInviteDeadlines = (
  messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly createdAt: string;
    readonly metadata?: string | null;
  }>,
): ReadonlyArray<{ readonly id: string; readonly deadline: number }> =>
  messages.flatMap((m) => {
    const state = callInviteOf(m);
    if (!state || state.outcome !== "open") return [];
    const at = Date.parse(m.createdAt);
    if (!Number.isFinite(at)) return [];
    const timeout = parseMeta(m.metadata)?.answerTimeoutMs;
    return [
      {
        id: m.id,
        deadline:
          at +
          (typeof timeout === "number" && timeout > 0
            ? timeout
            : DEFAULT_INVITE_TIMEOUT_MS),
      },
    ];
  });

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
  messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly metadata?: string | null;
  }>,
  msg: TaggedMessage,
): CallInvite | null => {
  if (msg._tag !== "TappedQuestionOption") return null;
  const target = messages.find((m) => m.id === msg.messageId);
  const state = target ? callInviteOf(target) : null;
  if (!state || state.outcome !== "open") return null;
  return msg.option === state.invite.answer ? state.invite : null;
};
