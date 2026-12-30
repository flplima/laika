import { Deferred, Effect, Semaphore } from "effect";
import {
  ThreadFollowupCancelledEvent,
  ThreadFollowupCancelRequestedEvent,
  ThreadFollowupFiredEvent,
  ThreadFollowupScheduledEvent,
  THREAD_FOLLOWUP_EVENT_TYPES,
  type ThreadFollowupBy,
  type ThreadFollowupCancelledData,
  type ThreadFollowupFiredData,
  type ThreadFollowupScheduledData,
} from "@laika/shared/events";
import type { Events, ServerEvent } from "../events/events.service";
import { withCausation } from "../runtime/runtime.causation";
import { ThreadError } from "../runtime/runtime.errors";
import type { ThreadView } from "./threads.fold";
import {
  applyFollowupEvent,
  followupEnd,
  FOLLOWUP_LATE_MS,
  MAX_THREAD_FOLLOWUPS,
  nextFire,
  parseFollowupTimes,
  validateFollowup,
  type FollowupFires,
  type FollowupView,
} from "./threads.followups";
import type { ThreadsApi } from "./threads.handle";
import {
  followupSummary,
  type FollowupSummarySource,
  type ThreadFollowupInput,
} from "./threads.tools";

/**
 * The follow-ups' live side (docs/agent-threads.md, "Follow-ups"): the timer
 * that fires them (and expires a thread's question that waited too long), scheduling and cancelling, and what a thread run's own
 * follow-up tools call. The pure rules are in `threads.followups.ts`.
 */

/** What `ThreadsApi.scheduleFollowup` takes: the event's numbers. */
export interface ScheduleFollowupOptions {
  readonly threadId: string;
  readonly message: string;
  readonly at: number;
  readonly everyMs?: number;
  readonly until?: number;
  readonly maxRuns?: number;
  readonly quiet: boolean;
  readonly by: ThreadFollowupBy;
}

/** What the follow-ups need from the Threads service. */
export interface FollowupTimerDeps {
  readonly events: Events["Service"];
  readonly threads: ReadonlyMap<string, ThreadView>;
  /** The fold of this server's threads' follow-ups (`foldFollowups`). */
  readonly followups: Map<string, FollowupView>;
  readonly fires: FollowupFires;
  readonly ownsThread: (threadId: string) => boolean;
  readonly timeZone: string;
  /** Apply a thread event at once (the service's `onEvent`). */
  readonly onEvent: (event: ServerEvent) => Effect.Effect<void>;
  /** Write to a thread (`ThreadsApi.send`). */
  readonly send: ThreadsApi["send"];
  /** Resume every question whose wait passed at `now` (the service's). */
  readonly expireDue: (now: number) => Effect.Effect<void>;
  /** The soonest deadline of a question still waiting, or null. */
  readonly nextExpiry: () => number | null;
}

export const makeFollowupTimer = (deps: FollowupTimerDeps) => {
  const { events, threads, followups, fires, ownsThread, timeZone } = deps;

  // One timer fiber sleeps until the next fire (at most a minute), or until a
  // change wakes it. A fire logs ThreadFollowupFiredEvent, then sends the
  // thread its message (`from: "schedule"`), which queues and drains like
  // any other. Only this server fires: the fold holds only its threads.
  let wakeUp = Deferred.makeUnsafe<void>();
  const wake = Effect.suspend(() => Deferred.succeed(wakeUp, undefined)).pipe(Effect.asVoid);
  // A slot skipped because the last fire was still queued, so the next slot
  // comes after it. In memory: after a restart the queued fire is answered.
  const skipped = new Map<string, number>();
  const fireLock = Semaphore.makeUnsafe(1);

  const onFollowupEvent = (event: ServerEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!THREAD_FOLLOWUP_EVENT_TYPES.has(event.type)) return;
      if (event.type === ThreadFollowupCancelRequestedEvent.type) {
        const id = (event.data as { followupId?: string } | null)?.followupId;
        const f = id ? followups.get(id) : undefined;
        if (!f) return;
        yield* cancelFollowupNow(f.id, "user", event.id);
        return;
      }
      applyFollowupEvent(followups, event, ownsThread, fires);
      yield* wake;
    });

  const emitFollowup = (input: { type: string; data: unknown; causationId?: string }) =>
    events.emit(input).pipe(
      Effect.tap((event) => onFollowupEvent(event)),
      Effect.tap((event) => deps.onEvent(event)),
      Effect.mapError(
        (cause) => new ThreadError({ message: "Could not log the follow-up", cause }),
      ),
    );

  /** End a follow-up for good. False when it already ended or is not ours. */
  const cancelFollowupNow = (
    followupId: string,
    by: ThreadFollowupCancelledData["by"],
    causationId?: string,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const f = followups.get(followupId);
      if (!f || f.state !== "active") return false;
      yield* emitFollowup({
        type: ThreadFollowupCancelledEvent.type,
        data: { followupId, threadId: f.threadId, by } satisfies ThreadFollowupCancelledData,
        causationId: causationId ?? followupId,
      });
      skipped.delete(followupId);
      return true;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  /** Fire every follow-up due at `now`; end those that are over. */
  const fireDue = (now: number): Effect.Effect<void> =>
    fireLock.withPermit(
      Effect.gen(function* () {
        for (const f of [...followups.values()]) {
          if (f.state !== "active") continue;
          const next = nextFire(f, skipped.get(f.id));
          if (next.kind === "over") {
            if (next.by) yield* cancelFollowupNow(f.id, next.by);
            continue;
          }
          if (next.at > now) continue;
          const end = followupEnd(f);
          if (end && now > end.at) {
            // Due before its end, but the server slept past it: over.
            yield* cancelFollowupNow(f.id, end.by);
            continue;
          }
          const view = threads.get(f.threadId);
          if (!view) continue;
          // It waits for the user's answer: no fire now. A repeating one
          // skips this slot; a one-off stays due and fires once it goes on.
          if (view.state === "needs_input") {
            if (f.everyMs !== undefined) skipped.set(f.id, now);
            continue;
          }
          if (view.queued.some((m) => m.followupId === f.id)) {
            skipped.set(f.id, now);
            yield* Effect.logInfo(
              `Threads: follow-up ${f.id} for #${view.name} skipped; its last fire is still queued`,
            );
            continue;
          }
          const late = now - next.at;
          const fired = yield* emitFollowup({
            type: ThreadFollowupFiredEvent.type,
            data: {
              followupId: f.id,
              threadId: f.threadId,
              n: f.fired + 1,
              scheduledAt: next.at,
              ...(late > FOLLOWUP_LATE_MS ? { lateMs: late } : {}),
            } satisfies ThreadFollowupFiredData,
            causationId: f.id,
          }).pipe(Effect.option);
          if (fired._tag === "None") continue;
          skipped.delete(f.id);
          yield* withCausation(
            fired.value.id,
            deps.send(f.threadId, f.message, {
              from: "schedule",
              messageId: fired.value.id,
              followupId: f.id,
            }),
          ).pipe(Effect.ignore);
          // Its last fire: say so now, not at the next slot.
          const after = followups.get(f.id);
          const then = after ? nextFire(after) : null;
          if (then?.kind === "over" && then.by) yield* cancelFollowupNow(f.id, then.by);
        }
      }),
    );

  const timer = Effect.gen(function* () {
    for (;;) {
      wakeUp = Deferred.makeUnsafe<void>();
      const signal = wakeUp;
      yield* fireDue(Date.now());
      // Questions that waited long enough go on with their assumption.
      yield* deps.expireDue(Date.now());
      let soonest = Date.now() + 60_000;
      for (const f of followups.values()) {
        // A thread waiting for an answer fires nothing until it goes on.
        if (threads.get(f.threadId)?.state === "needs_input") continue;
        const next = nextFire(f, skipped.get(f.id));
        if (next.kind === "due") soonest = Math.min(soonest, next.at);
      }
      const expiry = deps.nextExpiry();
      if (expiry !== null) soonest = Math.min(soonest, expiry);
      const waitMs = Math.max(0, soonest - Date.now());
      yield* Effect.raceFirst(
        Effect.sleep(`${waitMs} millis`),
        Deferred.await(signal),
      );
    }
  });

  const scheduleFollowup = (
    opts: ScheduleFollowupOptions,
  ): Effect.Effect<FollowupView, ThreadError> =>
    Effect.gen(function* () {
      const view = threads.get(opts.threadId);
      if (!view) {
        return yield* Effect.fail(new ThreadError({ message: `No thread ${opts.threadId}` }));
      }
      const message = opts.message.trim();
      if (!message) {
        return yield* Effect.fail(
          new ThreadError({ message: "A follow-up needs a message for the thread." }),
        );
      }
      const invalid = validateFollowup(opts, Date.now());
      if (invalid) return yield* Effect.fail(new ThreadError({ message: invalid }));
      const event = yield* emitFollowup({
        type: ThreadFollowupScheduledEvent.type,
        data: {
          threadId: view.id,
          message,
          at: opts.at,
          ...(opts.everyMs !== undefined ? { everyMs: opts.everyMs } : {}),
          ...(opts.until !== undefined ? { until: opts.until } : {}),
          ...(opts.maxRuns !== undefined ? { maxRuns: opts.maxRuns } : {}),
          quiet: opts.quiet,
          by: opts.by,
        } satisfies ThreadFollowupScheduledData,
      });
      return followups.get(event.id)!;
    });

  /** `stop_followup`: the thread ends one of its own follow-ups. */
  const stopFromThread = (
    threadId: string,
    followupId: string | undefined,
  ): Effect.Effect<{ followupId: string; stopped: boolean }, ThreadError> =>
    Effect.gen(function* () {
      if (!followupId) {
        return yield* Effect.fail(
          new ThreadError({
            message: "No follow-up woke this run; give the `id` of the one to stop.",
          }),
        );
      }
      const f = followups.get(followupId);
      if (!f || f.threadId !== threadId) {
        return yield* Effect.fail(
          new ThreadError({ message: `This thread has no follow-up ${followupId}.` }),
        );
      }
      return { followupId, stopped: yield* cancelFollowupNow(followupId, "thread") };
    });

  const nextFollowupFire = (followupId: string): number | null => {
    const f = followups.get(followupId);
    const next = f ? nextFire(f, skipped.get(f.id)) : null;
    return next?.kind === "due" ? next.at : null;
  };

  /** What `followupSummary` reads, for a thread run's own tools. */
  const summarySource: FollowupSummarySource = {
    timeZone,
    get: (threadId) => threads.get(threadId) ?? null,
    nextFollowupFire,
  };

  const activeFollowups = (threadId: string): FollowupView[] =>
    [...followups.values()].filter((f) => f.threadId === threadId && f.state === "active");

  /** A thread run's `schedule_followup`: on itself, `by: "thread"`, at most 3 active. */
  const scheduleFromThread = (
    threadId: string,
    input: ThreadFollowupInput,
  ): Effect.Effect<ReturnType<typeof followupSummary>, ThreadError> =>
    Effect.gen(function* () {
      const active = activeFollowups(threadId);
      if (active.length >= MAX_THREAD_FOLLOWUPS) {
        return yield* Effect.fail(
          new ThreadError({
            message:
              `This thread already has ${active.length} follow-ups going (at most ` +
              `${MAX_THREAD_FOLLOWUPS}); cancel_followup one first.`,
          }),
        );
      }
      const times = parseFollowupTimes(input, Date.now(), timeZone);
      if (!times.ok) return yield* Effect.fail(new ThreadError({ message: times.reason }));
      const f = yield* scheduleFollowup({
        threadId,
        message: input.message,
        ...times.value,
        by: "thread",
      });
      return followupSummary(f, summarySource);
    });

  /** A thread run's `list_followups`: its own active ones. */
  const ownFollowups = (threadId: string) =>
    Effect.succeed({
      followups: activeFollowups(threadId).map((f) => followupSummary(f, summarySource)),
    });

  /** A thread run's `cancel_followup`: one of its own, or (no id) all of them. */
  const cancelFromThread = (
    threadId: string,
    followupId: string | undefined,
  ): Effect.Effect<{ cancelled: string[] }, ThreadError> =>
    Effect.gen(function* () {
      if (followupId) {
        const f = followups.get(followupId);
        if (!f || f.threadId !== threadId) {
          return yield* Effect.fail(
            new ThreadError({ message: `This thread has no follow-up ${followupId}.` }),
          );
        }
        const stopped = yield* cancelFollowupNow(followupId, "thread");
        return { cancelled: stopped ? [followupId] : [] };
      }
      const cancelled: string[] = [];
      for (const f of activeFollowups(threadId)) {
        if (yield* cancelFollowupNow(f.id, "thread")) cancelled.push(f.id);
      }
      return { cancelled };
    });

  return {
    wake,
    onFollowupEvent,
    cancelFollowupNow,
    fireDue,
    timer,
    scheduleFollowup,
    nextFollowupFire,
    stopFromThread,
    scheduleFromThread,
    ownFollowups,
    cancelFromThread,
  };
};
