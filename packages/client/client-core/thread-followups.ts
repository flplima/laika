/**
 * Follow-ups: what wakes an agent thread at a time, once or every N
 * (packages/server/docs/agent-threads.md §10).
 *
 * The client's part of the fold behind `thread-cards.ts`, and the lines a
 * card and its sheet show. Pure: "next" comes from the events, never from a
 * clock, and times are written in the device's local time, 24 h.
 */

import {
  ThreadFollowupCancelledEvent,
  ThreadFollowupCancelRequestedEvent,
  ThreadFollowupFiredEvent,
  ThreadFollowupScheduledEvent,
  type ThreadFollowupCancelledData,
} from "@laika/shared/events";

export const FOLLOWUP_SCHEDULED = ThreadFollowupScheduledEvent.type;
export const FOLLOWUP_FIRED = ThreadFollowupFiredEvent.type;
export const FOLLOWUP_CANCELLED = ThreadFollowupCancelledEvent.type;
/** Client-emittable: the ✕ of a follow-up's row. */
export const FOLLOWUP_CANCEL_REQUESTED = ThreadFollowupCancelRequestedEvent.type;

/** The follow-up events the card fold handles (all in `THREAD_EVENT_TYPES`). */
export const FOLLOWUP_EVENT_TYPES: ReadonlySet<string> = new Set([
  FOLLOWUP_SCHEDULED,
  FOLLOWUP_FIRED,
  FOLLOWUP_CANCELLED,
  FOLLOWUP_CANCEL_REQUESTED,
]);

/** Who or what ended a follow-up: the shared `by`, as a list to check against. */
export const FOLLOWUP_ENDS = [
  "user",
  "main",
  "thread",
  "until",
  "cap",
  "max_runs",
] as const satisfies ReadonlyArray<ThreadFollowupCancelledData["by"]>;
export type ThreadFollowupEnd = ThreadFollowupCancelledData["by"];

/** One follow-up of a thread, as its card keeps it. */
export interface ThreadFollowup {
  /** The id of the event that scheduled it. */
  readonly id: string;
  readonly message: string;
  /** The first fire, epoch ms. */
  readonly at: number;
  /** Absent: once. */
  readonly everyMs?: number;
  readonly until?: number;
  readonly maxRuns?: number;
  readonly quiet: boolean;
  /** How many times it fired: the highest `n` seen. */
  readonly fired: number;
  /** When the last fire was due, and when it happened. */
  readonly lastScheduledAt?: number;
  readonly lastFiredAt?: number;
  /** ✕ was pressed; the server has not confirmed yet. */
  readonly cancelling?: boolean;
  /** Set once it is cancelled: who or what ended it. */
  readonly endedBy?: ThreadFollowupEnd;
}

/** One fire, kept to head the message it sent in the sheet. */
export interface ThreadFollowupFire {
  /** The fired event's id: the `messageId` of the message it sends. */
  readonly id: string;
  readonly n: number;
  readonly scheduledAt: number;
  readonly lateMs?: number;
}

/** A card keeps its active follow-ups and this many of the ended ones. */
export const MAX_ENDED_FOLLOWUPS = 20;
/** As many fires as the sheet keeps entries. */
export const MAX_FOLLOWUP_FIRES = 60;

export interface FollowupState {
  readonly followups?: ReadonlyArray<ThreadFollowup>;
  readonly fires?: ReadonlyArray<ThreadFollowupFire>;
}

/** Still going to fire: not cancelled, and not a one-off that already did. */
export const isFollowupActive = (f: ThreadFollowup): boolean =>
  f.endedBy === undefined && (f.everyMs !== undefined || f.fired === 0);

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const capped = (
  followups: ReadonlyArray<ThreadFollowup>,
): ReadonlyArray<ThreadFollowup> => {
  const ended = followups.filter((f) => !isFollowupActive(f));
  if (ended.length <= MAX_ENDED_FOLLOWUPS) return followups;
  const drop = new Set(ended.slice(0, -MAX_ENDED_FOLLOWUPS));
  return followups.filter((f) => !drop.has(f));
};

/**
 * What one follow-up event changes on its thread's card; null for nothing
 * (a replay, an unknown follow-up, bad data).
 */
export const foldFollowupEvent = (
  state: FollowupState,
  event: {
    readonly eventId: string;
    readonly eventType: string;
    readonly timestamp: number;
    readonly data: unknown;
  },
  clipMessage: (text: string) => string,
): FollowupState | null => {
  // Wire data is unchecked here: read each field defensively.
  const d = (event.data ?? {}) as Record<string, unknown>;
  const followups = state.followups ?? [];

  if (event.eventType === FOLLOWUP_SCHEDULED) {
    const at = finite(d.at);
    if (at === undefined || followups.some((f) => f.id === event.eventId)) {
      return null;
    }
    const everyMs = finite(d.everyMs);
    const until = finite(d.until);
    const maxRuns = finite(d.maxRuns);
    return {
      followups: capped([
        ...followups,
        {
          id: event.eventId,
          message: clipMessage(typeof d.message === "string" ? d.message : ""),
          at,
          ...(everyMs !== undefined && everyMs > 0 ? { everyMs } : {}),
          ...(until !== undefined ? { until } : {}),
          ...(maxRuns !== undefined ? { maxRuns } : {}),
          quiet: d.quiet === true,
          fired: 0,
        },
      ]),
    };
  }

  const followup = followups.find((f) => f.id === d.followupId);
  const patch = (
    next: Partial<ThreadFollowup>,
  ): ReadonlyArray<ThreadFollowup> =>
    capped(
      followups.map((f) => (f === followup ? { ...f, ...next } : f)),
    );

  switch (event.eventType) {
    case FOLLOWUP_FIRED: {
      const n = finite(d.n);
      const scheduledAt = finite(d.scheduledAt);
      if (n === undefined || scheduledAt === undefined) return null;
      const fires = state.fires ?? [];
      if (fires.some((f) => f.id === event.eventId)) return null;
      const lateMs = finite(d.lateMs);
      const fire: ThreadFollowupFire = {
        id: event.eventId,
        n,
        scheduledAt,
        ...(lateMs !== undefined ? { lateMs } : {}),
      };
      return {
        fires: [...fires, fire]
          .sort((a, b) => a.scheduledAt - b.scheduledAt)
          .slice(-MAX_FOLLOWUP_FIRES),
        // An older fire, sent again, doesn't move the follow-up back.
        ...(followup && n > followup.fired
          ? {
              followups: patch({
                fired: n,
                lastScheduledAt: scheduledAt,
                lastFiredAt: event.timestamp,
              }),
            }
          : {}),
      };
    }
    case FOLLOWUP_CANCEL_REQUESTED:
      return followup && isFollowupActive(followup) && !followup.cancelling
        ? { followups: patch({ cancelling: true }) }
        : null;
    case FOLLOWUP_CANCELLED: {
      const by = FOLLOWUP_ENDS.find((end) => end === d.by);
      if (!followup || !by || followup.endedBy !== undefined) return null;
      return { followups: patch({ endedBy: by, cancelling: false }) };
    }
    default:
      return null;
  }
};

/**
 * When it fires next: `at`, then the first step of `at + k × every` after
 * the last fire (a late one skips the steps it slept through). Null once it
 * won't fire again.
 */
export const nextFollowupAt = (f: ThreadFollowup): number | null => {
  if (!isFollowupActive(f)) return null;
  if (f.maxRuns !== undefined && f.fired >= f.maxRuns) return null;
  let next = f.at;
  if (f.everyMs !== undefined && f.fired > 0) {
    const last = Math.max(f.lastScheduledAt ?? f.at, f.lastFiredAt ?? f.at);
    next = f.at + (Math.floor((last - f.at) / f.everyMs) + 1) * f.everyMs;
  }
  return f.until !== undefined && next > f.until ? null : next;
};

const two = (n: number): string => String(n).padStart(2, "0");

/** `23:15`, in the device's time zone. */
export const clockTime = (ms: number): string => {
  const date = new Date(ms);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
};

/** `45 s`, `5 min`, `1 h 30 min`, `2 d`. */
export const durationText = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600 && seconds % 60 !== 0) {
    return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  }
  const minutes = Math.round(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return [
    days ? `${days} d` : null,
    hours ? `${hours} h` : null,
    minutes % 60 ? `${minutes % 60} min` : null,
  ]
    .filter(Boolean)
    .join(" ");
};

/**
 * What a card's status line adds: the active follow-up that fires soonest,
 * `⏰ 23:20` or `⏰ every 5 min`, and `+1` for each other. Null with none.
 */
export const followupBadge = (state: FollowupState): string | null => {
  const soonest = (f: ThreadFollowup): number => nextFollowupAt(f) ?? Infinity;
  const active = (state.followups ?? [])
    .filter(isFollowupActive)
    .sort((a, b) => soonest(a) - soonest(b));
  const first = active[0];
  if (!first) return null;
  const when =
    first.everyMs === undefined
      ? clockTime(first.at)
      : `every ${durationText(first.everyMs)}`;
  return `⏰ ${when}${active.length > 1 ? ` +${active.length - 1}` : ""}`;
};

/** `⏰ every 5 min until 23:30` or `⏰ at 23:20`. */
export const followupSchedule = (f: ThreadFollowup): string => {
  if (f.everyMs === undefined) return `⏰ at ${clockTime(f.at)}`;
  const until = f.until === undefined ? "" : ` until ${clockTime(f.until)}`;
  return `⏰ every ${durationText(f.everyMs)}${until}`;
};

/** A follow-up's row in the sheet. */
export const followupLine = (f: ThreadFollowup): string => {
  const next = f.everyMs === undefined ? null : nextFollowupAt(f);
  const count =
    f.maxRuns !== undefined && f.everyMs !== undefined
      ? `${f.fired} of ${f.maxRuns} checks`
      : f.fired > 0
        ? `${f.fired} ${f.fired === 1 ? "check" : "checks"}`
        : null;
  return [
    followupSchedule(f),
    next === null ? null : `next ${clockTime(next)}`,
    count,
    f.cancelling ? "cancelling…" : null,
  ]
    .filter(Boolean)
    .join(" · ");
};

const END_REASONS: Record<ThreadFollowupEnd, string> = {
  user: "cancelled by you",
  main: "cancelled by Laika",
  thread: "cancelled by the thread",
  until: "until",
  cap: "cap",
  max_runs: "max runs",
};

/**
 * The one muted line once nothing is active: how the newest ended follow-up
 * ended. A one-off that fired needs none, its check is in the conversation.
 */
export const followupEndedLine = (state: FollowupState): string | null => {
  const followups = state.followups ?? [];
  if (followups.some(isFollowupActive)) return null;
  const last = followups[followups.length - 1];
  if (!last?.endedBy || (last.everyMs === undefined && last.fired > 0)) {
    return null;
  }
  return `⏰ ended (${END_REASONS[last.endedBy]})`;
};

/** The conversation's entry for a fire: `⏰ check 3 · 23:15 · late 12 min`. */
export const followupCheckLine = (
  fire: ThreadFollowupFire | undefined,
  /** When the message was sent, for a fire the card doesn't have. */
  sentAt: number | undefined,
): string => {
  if (!fire) {
    return sentAt === undefined
      ? "⏰ check"
      : `⏰ check · ${clockTime(sentAt)}`;
  }
  const late = fire.lateMs
    ? // Whole minutes once it is more than one: nobody needs the seconds.
      ` · late ${durationText(fire.lateMs < 60_000 ? fire.lateMs : Math.round(fire.lateMs / 60_000) * 60_000)}`
    : "";
  return `⏰ check ${fire.n} · ${clockTime(fire.scheduledAt)}${late}`;
};
