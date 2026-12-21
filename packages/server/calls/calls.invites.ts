import type { CallInvite } from "@laika/shared/call";
import {
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type MessageActionSelectedData,
  type MessageCreatedData,
} from "@laika/shared/events";
import type { ServerEvent } from "../events/events.service";

/**
 * Invitations to a call (`ctx.call.invite`), pure parts: the options and
 * their defaults, the message an invitation is, and the fold of the log that
 * says which invitations are open and which snoozes are still to come back.
 * The service that sends them and brings snoozed ones back is
 * `calls.invites.service.ts`.
 *
 * Everything an invitation needs later rides on its own message, under
 * `metadata.callInviteState`, so the log alone rebuilds it: no event type of
 * its own. A snooze is the user's `MessageActionSelectedEvent`; it is done
 * once a later invitation names it in `snoozedFrom`.
 */

export const DEFAULT_SNOOZE_MINUTES = 15;
export const DEFAULT_MAX_SNOOZES = 2;
export const DEFAULT_EXPIRES_MINUTES = 60;
/** A snooze due while the server was down still comes back, up to this late. */
export const SNOOZE_LATE_LIMIT_MS = 60 * 60_000;

/** What a plugin passes to `ctx.call.invite`. */
export interface CallInviteOptions {
  /** The message. Default: "<Title>: ready when you are." */
  readonly text?: string;
  /** Button labels. Defaults "Answer", "Later", "Not now". */
  readonly answer?: string;
  readonly snooze?: string;
  readonly decline?: string;
  /** How long "Later" puts it off. Default 15. */
  readonly snoozeMinutes?: number;
  /** How many times it can be put off. Default 2; 0 means no "Later" button. */
  readonly maxSnoozes?: number;
  /** How long an unanswered invitation waits. Default 60. */
  readonly expiresMinutes?: number;
  /**
   * What Laika says when the user puts it off. `{when}` becomes "at 18:45"
   * when the server knows the user's time zone (`TZ`), else "in 15 minutes".
   * Default: "OK, I'll ask again {when}." `null`: say nothing.
   */
  readonly snoozeReply?: string | null;
}

/** What `ctx.call.invite` resolves with. */
export type CallInviteResult =
  | { readonly sent: true; readonly messageId: string }
  | {
      readonly sent: false;
      /**
       * `call_live`: a call is on the line on this server. `open`: an
       * invitation to this mode is still unanswered. `snoozed`: one was put
       * off and will come back by itself.
       */
      readonly reason: "call_live" | "open" | "snoozed";
    };

/** Server-side state of an invitation, kept on its message. */
export interface CallInviteState {
  readonly text: string;
  /** The "Later" label, kept while `snoozesLeft` reaches 0 on a later message. */
  readonly snoozeLabel: string;
  readonly snoozeMinutes: number;
  /** Snoozes still possible from THIS message. */
  readonly snoozesLeft: number;
  readonly expiresMinutes: number;
  readonly snoozeReply: string | null;
  /** The invitation this one brings back after a snooze. */
  readonly snoozedFrom?: string;
}

export const DEFAULT_SNOOZE_REPLY = "OK, I'll ask again {when}.";

const label = (value: string | undefined, fallback: string): string =>
  value?.trim() ? value.trim() : fallback;

const isCount = (n: number) => Number.isInteger(n) && n >= 0;
const isPositive = (n: number) => Number.isFinite(n) && n > 0;

/** The options with their defaults, or what is wrong with them. */
export const normalizeInviteOptions = (
  title: string,
  options: CallInviteOptions = {},
): { ok: true; state: CallInviteState; answer: string; decline: string } | { ok: false; error: string } => {
  const snoozeMinutes = options.snoozeMinutes ?? DEFAULT_SNOOZE_MINUTES;
  const maxSnoozes = options.maxSnoozes ?? DEFAULT_MAX_SNOOZES;
  const expiresMinutes = options.expiresMinutes ?? DEFAULT_EXPIRES_MINUTES;
  if (!isPositive(snoozeMinutes)) return { ok: false, error: "snoozeMinutes must be above 0" };
  if (!isCount(maxSnoozes)) return { ok: false, error: "maxSnoozes must be a whole number, 0 or more" };
  if (!isPositive(expiresMinutes)) return { ok: false, error: "expiresMinutes must be above 0" };
  const answer = label(options.answer, "Answer");
  const snooze = label(options.snooze, "Later");
  const decline = label(options.decline, "Not now");
  if (new Set([answer, snooze, decline]).size < 3) {
    return { ok: false, error: "answer, snooze and decline need three different labels" };
  }
  return {
    ok: true,
    answer,
    decline,
    state: {
      text: label(options.text, `${title}: ready when you are.`),
      snoozeLabel: snooze,
      snoozeMinutes,
      snoozesLeft: maxSnoozes,
      expiresMinutes,
      snoozeReply: options.snoozeReply === undefined ? DEFAULT_SNOOZE_REPLY : options.snoozeReply,
    },
  };
};

/** The assistant message an invitation is. */
export const inviteMessage = (
  invite: { mode: string; title: string; answer: string; decline: string },
  state: CallInviteState,
): MessageCreatedData => {
  const callInvite: CallInvite = {
    mode: invite.mode,
    title: invite.title,
    answer: invite.answer,
    snooze: state.snoozesLeft > 0 ? state.snoozeLabel : null,
    decline: invite.decline,
  };
  return {
    content: state.text,
    role: "assistant",
    type: "text",
    metadata: { callInviteState: state },
    actions: [callInvite.answer, ...(callInvite.snooze ? [callInvite.snooze] : []), callInvite.decline],
    answerTimeoutMs: state.expiresMinutes * 60_000,
    callInvite,
  };
};

/** The invitation a snooze brings back: one snooze less. */
export const snoozedAgain = (record: InviteRecord): MessageCreatedData =>
  inviteMessage(
    { mode: record.invite.mode, title: record.invite.title, answer: record.invite.answer, decline: record.invite.decline },
    { ...record.state, snoozesLeft: Math.max(0, record.state.snoozesLeft - 1), snoozedFrom: record.id },
  );

export interface InviteRecord {
  readonly id: string;
  /** The server that sent it: the only one that brings it back. */
  readonly origin: string | undefined;
  readonly sentAt: number;
  readonly deadline: number;
  readonly invite: CallInvite;
  readonly state: CallInviteState;
}

export interface InviteAnswer {
  /** The selection event. */
  readonly id: string;
  readonly selected: string | null;
  readonly at: number;
}

/** The invitations in the log, their answers, and which snoozes came back. */
export interface InvitesFold {
  readonly invites: Map<string, InviteRecord>;
  /** By invitation id. The first answer counts. May arrive before its invitation. */
  readonly answers: Map<string, InviteAnswer>;
  /** Invitations a later one brought back (`snoozedFrom`). */
  readonly resent: Set<string>;
}

export const emptyInvites = (): InvitesFold => ({
  invites: new Map(),
  answers: new Map(),
  resent: new Set(),
});

const stateOf = (data: MessageCreatedData): CallInviteState | null => {
  const raw = data.metadata?.callInviteState as Partial<CallInviteState> | undefined;
  if (!raw || typeof raw.snoozeMinutes !== "number" || typeof raw.snoozesLeft !== "number") return null;
  return raw as CallInviteState;
};

/**
 * Fold one event in, in place. Order-free: an answer replicated before its
 * invitation still counts. Returns true when it changed anything.
 */
export const foldInvite = (fold: InvitesFold, event: ServerEvent): boolean => {
  if (event.type === MessageCreatedEvent.type) {
    const data = event.data as MessageCreatedData;
    if (data.role !== "assistant" || !data.callInvite) return false;
    const state = stateOf(data);
    if (!state || fold.invites.has(event.id)) return false;
    fold.invites.set(event.id, {
      id: event.id,
      origin: event.origin,
      sentAt: event.timestamp,
      deadline: event.timestamp + (data.answerTimeoutMs ?? state.expiresMinutes * 60_000),
      invite: data.callInvite,
      state,
    });
    if (state.snoozedFrom) fold.resent.add(state.snoozedFrom);
    return true;
  }
  if (event.type === MessageActionSelectedEvent.type) {
    const data = event.data as MessageActionSelectedData;
    if (fold.answers.has(data.messageId)) return false;
    fold.answers.set(data.messageId, { id: event.id, selected: data.selected, at: event.timestamp });
    return true;
  }
  return false;
};

export const foldInvites = (events: Iterable<ServerEvent>): InvitesFold => {
  const fold = emptyInvites();
  for (const event of events) foldInvite(fold, event);
  return fold;
};

/** Unanswered, and not past its deadline. */
export const isOpen = (fold: InvitesFold, record: InviteRecord, now: number): boolean =>
  !fold.answers.has(record.id) && now < record.deadline;

export interface PendingSnooze {
  readonly record: InviteRecord;
  /** The selection that put it off. */
  readonly answer: InviteAnswer;
  readonly dueAt: number;
}

/** Put off by the user and not brought back yet, whoever sent it. */
export const pendingSnooze = (fold: InvitesFold, record: InviteRecord): PendingSnooze | null => {
  const answer = fold.answers.get(record.id);
  if (!answer || answer.selected === null) return null;
  if (record.invite.snooze === null || answer.selected !== record.invite.snooze) return null;
  if (fold.resent.has(record.id)) return null;
  return { record, answer, dueAt: answer.at + record.state.snoozeMinutes * 60_000 };
};

/** Why this mode cannot be invited to now, or null. Live calls are the caller's. */
export const blockedBy = (fold: InvitesFold, mode: string, now: number): "open" | "snoozed" | null => {
  let snoozed = false;
  for (const record of fold.invites.values()) {
    if (record.invite.mode !== mode) continue;
    if (isOpen(fold, record, now)) return "open";
    const snooze = pendingSnooze(fold, record);
    if (snooze && now - snooze.dueAt <= SNOOZE_LATE_LIMIT_MS) snoozed = true;
  }
  return snoozed ? "snoozed" : null;
};

/**
 * The snoozes `node` brings back: those of invitations it sent. Each one is
 * `due` (fire now), `wait` (not yet) or `late` (more than an hour past: the
 * server was down; dropped).
 */
export const snoozesOf = (
  fold: InvitesFold,
  node: string,
  now: number,
): Array<PendingSnooze & { readonly when: "due" | "wait" | "late" }> => {
  const out: Array<PendingSnooze & { when: "due" | "wait" | "late" }> = [];
  for (const record of fold.invites.values()) {
    if ((record.origin ?? node) !== node) continue;
    const snooze = pendingSnooze(fold, record);
    if (!snooze) continue;
    const when = now < snooze.dueAt ? "wait" : now - snooze.dueAt > SNOOZE_LATE_LIMIT_MS ? "late" : "due";
    out.push({ ...snooze, when });
  }
  return out;
};

/** "{when}" in a snooze reply: a clock time when the zone is known. */
export const snoozeWhen = (dueAt: number, minutes: number, timeZone: string | null): string => {
  if (timeZone) {
    try {
      const clock = new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone,
      }).format(new Date(dueAt));
      return `at ${clock}`;
    } catch {
      // An unknown zone: fall back to the duration.
    }
  }
  return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
};
