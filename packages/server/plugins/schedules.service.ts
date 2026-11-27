import { Context, Effect, Layer, Stream } from "effect";
import { CronJob, CronTime } from "cron";
import {
  CronFiredEvent,
  MessageCreatedEvent,
  ScheduleCreatedEvent,
  ScheduleDeletedEvent,
  SchedulePausedEvent,
  ScheduleUpdatedEvent,
  type CustomScheduleData,
} from "@laika/shared/events";
import {
  customCron,
  WEEKDAYS,
  type CustomScheduleInput,
  type ScheduleView,
} from "@laika/shared/schedules";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { AppConfig } from "../runtime/runtime.config";
import {
  type EventLogError,
  ScheduleNotDeletable,
  ScheduleNotFound,
} from "../runtime/runtime.errors";
import { SkillRegistry } from "./plugins.registry";

/**
 * Every schedule Laika runs, as the app's Cron page lists them.
 *
 *  - **Skill** schedules are the skills' `onSchedule` triggers. They are code,
 *    run by `CronLive`, and can only be paused.
 *  - **Custom** schedules are made on the Cron page: on some weekdays at a
 *    time, Laika receives the schedule's prompt as a `system` message, which
 *    the classifier routes exactly like one the user typed (skills, fallback
 *    reply, push). This service runs their jobs.
 *
 * Nothing here is stored: both kinds' state is a projection of the
 * `Schedule*Event`s, folded from the log at boot and then kept current from
 * the bus. Writes go through events; each is applied here at once too, so a
 * response reflects it, and applying the bus copy again is a no-op.
 */

export type { ScheduleView };

const pad = (n: string): string => n.padStart(2, "0");

const describeDays = (dow: string): string | null => {
  if (dow === "1,2,3,4,5" || dow === "1-5") return "Weekdays";
  if (dow === "0,6") return "Weekends";
  const days = dow.split(",");
  return days.every((d) => /^[0-6]$/.test(d))
    ? days.map((d) => WEEKDAYS[Number(d)]).join(", ")
    : null;
};

/** The common cron shapes in words; anything else is shown as written. */
export const describeCron = (expr: string): string => {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts;
  const isNum = (s: string) => /^\d+$/.test(s);
  if (parts.every((p) => p === "*")) return "Every minute";
  const everyN = /^\*\/(\d+)$/.exec(min);
  if (everyN && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return `Every ${everyN[1]} minutes`;
  if (isNum(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return `Hourly at :${pad(min)}`;
  if (isNum(min) && isNum(hour) && dom === "*" && mon === "*") {
    const at = `${pad(hour)}:${pad(min)}`;
    if (dow === "*") return `Daily at ${at}`;
    const days = describeDays(dow);
    if (days) return `${days} at ${at}`;
  }
  return expr;
};

const nextRun = (cron: string, timezone: string): number | null => {
  try {
    return new CronTime(cron, timezone).sendAt().toMillis();
  } catch {
    return null;
  }
};

const make = Effect.gen(function* () {
  const registry = yield* SkillRegistry;
  const events = yield* Events;
  const log = yield* EventLog;
  const userTimezone = yield* AppConfig.userTimezone;
  // Off: the projection (and so the Cron page) stays current, but no custom
  // schedule fires here. Another server runs them.
  const runsSchedules = yield* AppConfig.runsSchedules;
  const services = yield* Effect.context<never>();
  const run = <A, E>(eff: Effect.Effect<A, E>): Promise<A> =>
    Effect.runPromise(Effect.provideContext(eff, services));

  const paused = new Map<string, boolean>();
  const custom = new Map<string, CustomScheduleData>();
  const jobs = new Map<string, CronJob>();

  /**
   * A custom schedule's run: `CronFiredEvent` as the causation root, then the
   * prompt as a `system` message caused by it. The classifier takes it from
   * there.
   */
  const fire = (s: CustomScheduleData): Effect.Effect<void, EventLogError> =>
    Effect.gen(function* () {
      const fired = yield* events.emit({
        type: CronFiredEvent.type,
        causationId: null,
        data: { skill: "cron", handler: s.scheduleId, firedAt: Date.now() },
      });
      yield* events.emit({
        type: MessageCreatedEvent.type,
        causationId: fired.id,
        data: {
          content: s.prompt,
          role: "system" as const,
          type: "text" as const,
          metadata: { scheduleId: s.scheduleId },
        },
      });
    });

  const startJob = (s: CustomScheduleData): void => {
    jobs.get(s.scheduleId)?.stop();
    if (!runsSchedules) return;
    const job = new CronJob(
      customCron(s.days, s.time),
      () => {
        if (paused.get(s.scheduleId)) return;
        const current = custom.get(s.scheduleId);
        if (!current) return;
        run(fire(current)).catch((err) =>
          console.error(`Schedule ${s.scheduleId} failed: ${String(err)}`),
        );
      },
      null,
      true,
      userTimezone,
    );
    jobs.set(s.scheduleId, job);
  };

  const stopJob = (id: string): void => {
    jobs.get(id)?.stop();
    jobs.delete(id);
  };

  /** Fold one event into the state (and the running jobs). Idempotent. */
  const apply = (event: { type: string; data: unknown }, live: boolean): void => {
    switch (event.type) {
      case SchedulePausedEvent.type: {
        const d = event.data as SchedulePausedEvent["data"];
        paused.set(d.scheduleId, d.paused);
        return;
      }
      case ScheduleCreatedEvent.type:
      case ScheduleUpdatedEvent.type: {
        const d = event.data as CustomScheduleData;
        custom.set(d.scheduleId, d);
        if (live) startJob(d);
        return;
      }
      case ScheduleDeletedEvent.type: {
        const d = event.data as ScheduleDeletedEvent["data"];
        custom.delete(d.scheduleId);
        paused.delete(d.scheduleId);
        if (live) stopJob(d.scheduleId);
        return;
      }
    }
  };

  const SCHEDULE_TYPES = new Set<string>([
    SchedulePausedEvent.type,
    ScheduleCreatedEvent.type,
    ScheduleUpdatedEvent.type,
    ScheduleDeletedEvent.type,
  ]);
  /** Newest schedule event id folded so far, to spot a late arrival. */
  let newestId = "";

  /**
   * Rebuild the state from the whole log in id order and reconcile the
   * running jobs with it. For a schedule event replicated late (older than
   * one already applied): "last write wins" only holds in id order.
   */
  const refold = (history: ReadonlyArray<{ id: string; type: string; data: unknown }>): void => {
    paused.clear();
    custom.clear();
    newestId = "";
    for (const event of history) {
      apply(event, false);
      if (SCHEDULE_TYPES.has(event.type) && event.id > newestId) newestId = event.id;
    }
    for (const id of [...jobs.keys()]) if (!custom.has(id)) stopJob(id);
    for (const s of custom.values()) startJob(s);
  };

  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and harmless to apply twice). A reader: it follows local AND
  // replicated events, so a schedule made on another server shows up here.
  const subscription = yield* events.subscribeAllQueue;
  refold(yield* Effect.orDie(log.all()));
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(subscription), (event) => {
      if (!SCHEDULE_TYPES.has(event.type)) return Effect.void;
      if (event.id < newestId) {
        return Effect.orDie(log.all()).pipe(Effect.map(refold));
      }
      newestId = event.id;
      return Effect.sync(() => apply(event, true));
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const job of jobs.values()) job.stop();
    }),
  );

  const defaultTz = process.env.TZ ?? "UTC";

  const skillView = (entry: (typeof registry.scheduleEntries)[number]): ScheduleView => {
    const timezone = entry.trigger.timezone ?? defaultTz;
    const isPaused = paused.get(entry.id) ?? false;
    return {
      id: entry.id,
      source: "skill",
      skill: entry.skill,
      handler: entry.handler,
      emoji: entry.emoji ?? null,
      description: entry.trigger.description ?? null,
      cron: entry.trigger.cron,
      timezone,
      when: describeCron(entry.trigger.cron),
      nextRunAt: isPaused ? null : nextRun(entry.trigger.cron, timezone),
      paused: isPaused,
      deletable: false,
      days: null,
      time: null,
      prompt: null,
    };
  };

  const customView = (s: CustomScheduleData): ScheduleView => {
    const cron = customCron(s.days, s.time);
    const isPaused = paused.get(s.scheduleId) ?? false;
    return {
      id: s.scheduleId,
      source: "custom",
      skill: null,
      handler: null,
      emoji: null,
      description: null,
      cron,
      timezone: userTimezone,
      when: describeCron(cron),
      nextRunAt: isPaused ? null : nextRun(cron, userTimezone),
      paused: isPaused,
      deletable: true,
      days: s.days,
      time: s.time,
      prompt: s.prompt,
    };
  };

  const skillEntry = (id: string) =>
    registry.scheduleEntries.find((e) => e.id === id);

  /** Synchronous, for `CronLive`'s hot path. */
  const isPaused = (id: string): boolean => paused.get(id) ?? false;

  /** Custom schedules first, newest first (their ids are UUIDv7). */
  const list: Effect.Effect<ReadonlyArray<ScheduleView>> = Effect.sync(() => [
    ...[...custom.values()]
      .sort((a, b) => b.scheduleId.localeCompare(a.scheduleId))
      .map(customView),
    ...registry.scheduleEntries.map(skillView),
  ]);

  const viewOf = (id: string): ScheduleView | null => {
    const c = custom.get(id);
    if (c) return customView(c);
    const e = skillEntry(id);
    return e ? skillView(e) : null;
  };

  const setPaused = (
    id: string,
    value: boolean,
  ): Effect.Effect<ScheduleView, ScheduleNotFound | EventLogError> =>
    Effect.gen(function* () {
      if (!viewOf(id)) return yield* Effect.fail(new ScheduleNotFound({ id }));
      const event = yield* events.emit({
        type: SchedulePausedEvent.type,
        data: { scheduleId: id, paused: value },
      });
      apply(event, true);
      return viewOf(id)!;
    });

  const create = (
    input: CustomScheduleInput,
  ): Effect.Effect<ScheduleView, EventLogError> =>
    Effect.gen(function* () {
      const event = yield* events.emit({
        type: ScheduleCreatedEvent.type,
        data: { scheduleId: uuidv7(), ...input },
      });
      apply(event, true);
      return customView(event.data);
    });

  const update = (
    id: string,
    input: CustomScheduleInput,
  ): Effect.Effect<ScheduleView, ScheduleNotFound | EventLogError> =>
    Effect.gen(function* () {
      if (!custom.has(id)) return yield* Effect.fail(new ScheduleNotFound({ id }));
      const event = yield* events.emit({
        type: ScheduleUpdatedEvent.type,
        data: { scheduleId: id, ...input },
      });
      apply(event, true);
      return customView(event.data);
    });

  const remove = (
    id: string,
  ): Effect.Effect<void, ScheduleNotFound | ScheduleNotDeletable | EventLogError> =>
    Effect.gen(function* () {
      if (skillEntry(id)) return yield* Effect.fail(new ScheduleNotDeletable({ id }));
      if (!custom.has(id)) return yield* Effect.fail(new ScheduleNotFound({ id }));
      const event = yield* events.emit({
        type: ScheduleDeletedEvent.type,
        data: { scheduleId: id },
      });
      apply(event, true);
    });

  /** Run a custom schedule now, paused or not (the Cron page's "Run now"). */
  const runNow = (
    id: string,
  ): Effect.Effect<void, ScheduleNotFound | EventLogError> =>
    Effect.gen(function* () {
      const s = custom.get(id);
      if (!s) return yield* Effect.fail(new ScheduleNotFound({ id }));
      yield* fire(s);
    });

  /** How many custom-schedule jobs are armed here (0 with LAIKA_RUNS_SCHEDULES off). */
  const activeJobs: Effect.Effect<number> = Effect.sync(() => jobs.size);

  return { list, isPaused, setPaused, create, update, remove, runNow, activeJobs };
});

export class Schedules extends Context.Service<
  Schedules,
  Effect.Success<typeof make>
>()("Schedules") {
  static readonly Default = Layer.effect(Schedules)(make);
}
