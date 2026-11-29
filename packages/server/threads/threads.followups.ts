import {
  ThreadFollowupCancelledEvent,
  ThreadFollowupFiredEvent,
  ThreadFollowupScheduledEvent,
  type ThreadFollowupBy,
  type ThreadFollowupCancelledData,
  type ThreadFollowupFiredData,
  type ThreadFollowupScheduledData,
} from "@laika/shared/events";
import type { ServerEvent } from "../events/events.service";

/**
 * Follow-ups: wake a thread at a time, once or every N, by sending it a
 * message. Pure parts: the fold, the next-fire rule, the time parsing the
 * tools use, and the preamble a fired run reads. The timer that fires them
 * lives in `threads.service.ts`. Spec: `docs/agent-threads.md`, "Follow-ups".
 */

/** Shortest interval a repeating follow-up may have. */
export const MIN_FOLLOWUP_EVERY_MS = 60_000;
/** A repeating follow-up with no `until` and no `maxRuns` stops this long after its first fire. */
export const FOLLOWUP_CAP_MS = 6 * 60 * 60_000;
/** Most follow-ups a thread may have active when it schedules one itself. */
export const MAX_THREAD_FOLLOWUPS = 3;
/** A fire more than this late says so (`lateMs`). */
export const FOLLOWUP_LATE_MS = 30_000;
/** Follow-up rounds a rebuilt conversation keeps in full; older ones are one line each. */
export const FOLLOWUP_ROUNDS_KEPT = 6;

export type FollowupState = "active" | "done" | "cancelled";

export interface FollowupView {
  /** The ThreadFollowupScheduledEvent's id. */
  readonly id: string;
  readonly threadId: string;
  readonly message: string;
  readonly at: number;
  readonly everyMs?: number;
  readonly until?: number;
  readonly maxRuns?: number;
  readonly quiet: boolean;
  readonly by: ThreadFollowupBy;
  readonly scheduledAt: number;
  /** Fires so far. */
  readonly fired: number;
  /** The last fire: when it was due and when it went (due + lateMs). */
  readonly lastDueAt?: number;
  readonly lastFiredAt?: number;
  /** `done`: a one-off that fired. `cancelled`: see `cancelledBy`. */
  readonly state: FollowupState;
  readonly cancelledBy?: ThreadFollowupCancelledData["by"];
}

/** Each fire's number, by the ThreadFollowupFiredEvent id. */
export type FollowupFires = Map<string, { followupId: string; n: number; dueAt: number }>;

/**
 * Apply one event to the follow-up table. Pure; the boot fold and the live
 * stream share it. `owns(threadId)` keeps only the follow-ups of threads this
 * server runs: only their owner fires them.
 */
export const applyFollowupEvent = (
  followups: Map<string, FollowupView>,
  event: ServerEvent,
  owns: (threadId: string) => boolean = () => true,
  fires?: FollowupFires,
): void => {
  switch (event.type) {
    case ThreadFollowupScheduledEvent.type: {
      const d = event.data as Partial<ThreadFollowupScheduledData> | null;
      if (!d || typeof d.threadId !== "string" || !owns(d.threadId)) return;
      if (typeof d.at !== "number" || typeof d.message !== "string") return;
      if (followups.has(event.id)) return;
      followups.set(event.id, {
        id: event.id,
        threadId: d.threadId,
        message: d.message,
        at: d.at,
        ...(typeof d.everyMs === "number" ? { everyMs: d.everyMs } : {}),
        ...(typeof d.until === "number" ? { until: d.until } : {}),
        ...(typeof d.maxRuns === "number" ? { maxRuns: d.maxRuns } : {}),
        quiet: d.quiet === true,
        by: d.by ?? "main",
        scheduledAt: event.timestamp,
        fired: 0,
        state: "active",
      });
      return;
    }
    case ThreadFollowupFiredEvent.type: {
      const d = event.data as ThreadFollowupFiredData;
      const f = followups.get(d.followupId);
      if (!f) return;
      fires?.set(event.id, { followupId: f.id, n: d.n, dueAt: d.scheduledAt });
      if (f.state !== "active" || d.n <= f.fired) return;
      followups.set(f.id, {
        ...f,
        fired: d.n,
        lastDueAt: d.scheduledAt,
        lastFiredAt: d.scheduledAt + (d.lateMs ?? 0),
        state: f.everyMs === undefined ? "done" : "active",
      });
      return;
    }
    case ThreadFollowupCancelledEvent.type: {
      const d = event.data as ThreadFollowupCancelledData;
      const f = followups.get(d.followupId);
      if (!f || f.state === "cancelled") return;
      followups.set(f.id, { ...f, state: "cancelled", cancelledBy: d.by });
      return;
    }
  }
};

export const foldFollowups = (
  events: Iterable<ServerEvent>,
  owns?: (threadId: string) => boolean,
): { followups: Map<string, FollowupView>; fires: FollowupFires } => {
  const followups = new Map<string, FollowupView>();
  const fires: FollowupFires = new Map();
  for (const e of events) applyFollowupEvent(followups, e, owns, fires);
  return { followups, fires };
};

/** When a repeating follow-up stops: its `until`, or the 6 h cap. */
export const followupEnd = (
  f: Pick<FollowupView, "at" | "everyMs" | "until" | "maxRuns">,
): { at: number; by: "until" | "cap" } | null => {
  if (f.until !== undefined) return { at: f.until, by: "until" };
  if (f.everyMs !== undefined && f.maxRuns === undefined) {
    return { at: f.at + FOLLOWUP_CAP_MS, by: "cap" };
  }
  return null;
};

/**
 * When the follow-up is next due, or why it is over. Repeating fires sit on
 * a grid, `at + k·everyMs`; the next one is the first slot after the last
 * fire went. So a fire that went late (the server was down) is followed by
 * the next slot after it, never by a burst of the missed ones. `after`: a
 * slot this server skipped (the last fire was still queued) also counts.
 */
export type NextFire =
  | { readonly kind: "due"; readonly at: number }
  | { readonly kind: "over"; readonly by?: "until" | "cap" | "max_runs" };

export const nextFire = (f: FollowupView, after?: number): NextFire => {
  if (f.state !== "active") return { kind: "over" };
  if (f.maxRuns !== undefined && f.fired >= f.maxRuns) {
    return { kind: "over", by: "max_runs" };
  }
  let slot: number;
  const last = Math.max(f.lastFiredAt ?? -Infinity, after ?? -Infinity);
  if (f.everyMs === undefined) {
    if (f.fired > 0) return { kind: "over" };
    slot = f.at;
  } else if (last === -Infinity) {
    slot = f.at;
  } else {
    const k = Math.max(0, Math.floor((last - f.at) / f.everyMs) + 1);
    slot = f.at + k * f.everyMs;
  }
  const end = followupEnd(f);
  if (end && slot > end.at) {
    return { kind: "over", by: end.by };
  }
  return { kind: "due", at: slot };
};

// ── Time: what the tools take ──────────────────────────────────────────────

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** "10m", "1h30m", "90s", "2 hours", "5 min" → ms; null when it isn't one. */
export const parseDuration = (text: string): number | null => {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  const re =
    /(\d+(?:\.\d+)?)\s*(seconds|second|secs|sec|s|minutes|minute|mins|min|m|hours|hour|hrs|hr|h|days|day|d)(?![a-z])/y;
  let total = 0;
  let pos = 0;
  let m: RegExpExecArray | null;
  re.lastIndex = 0;
  while ((m = re.exec(t)) !== null) {
    total += Number(m[1]) * UNIT_MS[m[2]![0]!]!;
    pos = re.lastIndex;
    while (t[pos] === " " || t[pos] === ",") pos++;
    re.lastIndex = pos;
  }
  if (pos !== t.length || total <= 0) return null;
  return Math.round(total);
};

/** The UTC offset (ms) of `timeZone` at `epochMs`. */
const offsetAt = (epochMs: number, timeZone: string): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(epochMs / 1000) * 1000;
};

/** A wall-clock time in `timeZone` → epoch ms. */
export const zonedTime = (
  wall: { y: number; mo: number; d: number; h: number; mi: number; s?: number },
  timeZone: string,
): number => {
  const naive = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s ?? 0);
  // Two passes settle the offset across a DST change.
  let guess = naive - offsetAt(naive, timeZone);
  guess = naive - offsetAt(guess, timeZone);
  return guess;
};

/** The wall clock in `timeZone` at `epochMs`. */
const wallAt = (epochMs: number, timeZone: string) => {
  const local = new Date(epochMs + offsetAt(epochMs, timeZone));
  return {
    y: local.getUTCFullYear(),
    mo: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    h: local.getUTCHours(),
    mi: local.getUTCMinutes(),
  };
};

/** "2026-11-28 23:20", in `timeZone`. */
export const formatLocal = (epochMs: number, timeZone: string): string => {
  const w = wallAt(epochMs, timeZone);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${w.y}-${p(w.mo)}-${p(w.d)} ${p(w.h)}:${p(w.mi)}`;
};

/**
 * The current time line every thread run's system prompt starts with:
 * "Now: Saturday 2026-11-28 23:24 (Asia/Tokyo)", 24 h, in `timeZone`.
 */
export const nowLine = (epochMs: number, timeZone: string): string => {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(
    new Date(epochMs),
  );
  return `Now: ${weekday} ${formatLocal(epochMs, timeZone)} (${timeZone}).`;
};

/** "5 min", "1 h 30 min", "45 s". */
export const formatDuration = (ms: number): string => {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000} d`;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return [h ? `${h} h` : "", m ? `${m} min` : "", s ? `${s} s` : ""]
    .filter(Boolean)
    .join(" ") || "0 s";
};

/**
 * A time the user said, in their time zone: "23:20" (the next one: today if
 * still ahead, else tomorrow), an ISO date-time without an offset (wall time
 * in `timeZone`), or one with `Z`/an offset (as is). Null when it is none.
 */
export const parseClockTime = (
  text: string,
  now: number,
  timeZone: string,
): number | null => {
  const t = text.trim();
  const hm = /^(\d{1,2})[:h](\d{2})$/i.exec(t);
  if (hm) {
    const h = Number(hm[1]);
    const mi = Number(hm[2]);
    if (h > 23 || mi > 59) return null;
    const today = wallAt(now, timeZone);
    let at = zonedTime({ ...today, h, mi }, timeZone);
    if (at <= now) {
      const next = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1));
      at = zonedTime(
        { y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate(), h, mi },
        timeZone,
      );
    }
    return at;
  }
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      t,
    );
  if (!iso) return null;
  if (iso[7]) {
    const ms = Date.parse(t.replace(" ", "T"));
    return Number.isFinite(ms) ? ms : null;
  }
  return zonedTime(
    {
      y: Number(iso[1]),
      mo: Number(iso[2]),
      d: Number(iso[3]),
      h: Number(iso[4]),
      mi: Number(iso[5]),
      s: iso[6] ? Number(iso[6]) : 0,
    },
    timeZone,
  );
};

export interface FollowupTimeInput {
  readonly at?: string;
  readonly in?: string;
  readonly every?: string;
  readonly until?: string;
  readonly max_runs?: number;
  readonly quiet?: boolean;
}

export interface FollowupTimes {
  readonly at: number;
  readonly everyMs?: number;
  readonly until?: number;
  readonly maxRuns?: number;
  readonly quiet: boolean;
}

/**
 * The tool's words → the event's numbers, or the reason they don't work.
 * Defaults: a repeating follow-up starts one interval from now and is quiet;
 * a one-off is not.
 */
export const parseFollowupTimes = (
  input: FollowupTimeInput,
  now: number,
  timeZone: string,
): { ok: true; value: FollowupTimes } | { ok: false; reason: string } => {
  const fail = (reason: string) => ({ ok: false as const, reason });
  if (input.at?.trim() && input.in?.trim()) return fail("Give `at` or `in`, not both.");
  let everyMs: number | undefined;
  if (input.every?.trim()) {
    const ms = parseDuration(input.every);
    if (ms === null) return fail(`\`every\` "${input.every}" is not a duration like "5m" or "1h".`);
    everyMs = ms;
  }
  let at: number | undefined;
  if (input.at?.trim()) {
    const ms = parseClockTime(input.at, now, timeZone);
    if (ms === null) {
      return fail(`\`at\` "${input.at}" is not a time like "23:20" or "2026-12-01T09:00".`);
    }
    at = ms;
  } else if (input.in?.trim()) {
    const ms = parseDuration(input.in);
    if (ms === null) return fail(`\`in\` "${input.in}" is not a duration like "10m".`);
    at = now + ms;
  } else if (everyMs !== undefined) {
    at = now + everyMs;
  } else {
    return fail("Say when: `at` (\"23:20\"), `in` (\"10m\") or `every` (\"5m\").");
  }
  let until: number | undefined;
  if (input.until?.trim()) {
    const ms =
      parseClockTime(input.until, now, timeZone) ??
      (parseDuration(input.until) !== null ? now + parseDuration(input.until)! : null);
    if (ms === null) {
      return fail(`\`until\` "${input.until}" is not a time like "23:00" or a duration like "2h".`);
    }
    until = ms;
  }
  const maxRuns = input.max_runs;
  if (everyMs === undefined && (until !== undefined || maxRuns !== undefined)) {
    return fail("`until` and `max_runs` need `every`: a one-off fires once.");
  }
  const value: FollowupTimes = {
    at,
    ...(everyMs !== undefined ? { everyMs } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
    quiet: input.quiet ?? everyMs !== undefined,
  };
  const invalid = validateFollowup(value, now);
  return invalid ? fail(invalid) : { ok: true, value };
};

/** The limits the server holds every follow-up to; null when it's fine. */
export const validateFollowup = (
  f: Pick<FollowupTimes, "at" | "everyMs" | "until" | "maxRuns">,
  now: number,
): string | null => {
  if (!Number.isFinite(f.at)) return "The first fire time is not a time.";
  if (f.at < now - FOLLOWUP_LATE_MS) return "That time has already passed.";
  if (f.everyMs !== undefined && !(f.everyMs >= MIN_FOLLOWUP_EVERY_MS)) {
    return `\`every\` must be at least ${formatDuration(MIN_FOLLOWUP_EVERY_MS)}.`;
  }
  if (f.maxRuns !== undefined && !(Number.isInteger(f.maxRuns) && f.maxRuns >= 1)) {
    return "`max_runs` must be a whole number, 1 or more.";
  }
  if (f.until !== undefined && f.until <= f.at) {
    return "`until` must come after the first fire.";
  }
  return null;
};

// ── What a fired run reads ────────────────────────────────────────────────

/** The bracketed line before a fired message, in the thread's conversation. */
export const followupHeader = (
  f: Pick<FollowupView, "id" | "everyMs" | "until" | "maxRuns" | "quiet" | "at">,
  n: number,
  timeZone: string,
): string => {
  const end = followupEnd(f);
  const schedule =
    f.everyMs === undefined
      ? "a one-off"
      : [
          `every ${formatDuration(f.everyMs)}`,
          f.maxRuns !== undefined ? `at most ${f.maxRuns} times` : "",
          end ? `${end.by === "cap" ? "stops" : "until"} ${formatLocal(end.at, timeZone)}` : "",
        ]
          .filter(Boolean)
          .join(", ");
  const how = f.quiet
    ? "Quiet: nobody reads this answer. Call notify_user only when something needs the user's attention; otherwise just answer briefly for the record."
    : "Your answer goes back to Laika's main conversation.";
  const stop =
    f.everyMs !== undefined
      ? " Call stop_followup when there is nothing left to watch."
      : "";
  return `[Follow-up ${f.id} fired (fire ${n}, ${schedule}). ${how}${stop}]`;
};

/** A compact line for an old follow-up round: its time and answer, clipped. */
export const compactRoundLine = (
  firedAt: number,
  answer: string,
  timeZone: string,
  max = 160,
): string => {
  const flat = answer.replace(/\s+/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return `- ${formatLocal(firedAt, timeZone)}: ${clipped || "(no answer)"}`;
};
