/**
 * Schedules with several servers: the projection follows replicated events
 * (in id order, even when one arrives late), and LAIKA_RUNS_SCHEDULES=false
 * keeps the projection and the API working while nothing fires here.
 */
import { Effect, Layer, Ref } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CronFiredEvent,
  ScheduleCreatedEvent,
  ScheduleDeletedEvent,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { Thinking } from "../core/thinking.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { CronLive } from "./plugins.cron";
import { SkillRegistry } from "./plugins.registry";
import { Schedules } from "./schedules.service";
import { RemoteDispatch } from "./plugins.remote-dispatch";
import { PeerDirectory } from "../events/peers.directory";

type Registry = SkillRegistry["Service"];

const registryWith = (scheduleEntries: unknown[]) =>
  Layer.succeed(SkillRegistry)({
    scheduleEntries,
    buildSchedContext: () => ({}),
  } as unknown as Registry);

const run = <A, E>(
  config: Record<string, string>,
  scheduleEntries: unknown[],
  effect: Effect.Effect<A, E, Events | EventLog | Schedules>,
  withCron = false,
) => {
  const tmp = path.join(os.tmpdir(), `laika-sched-${Date.now()}-${Math.random()}.sqlite`);
  const base = Schedules.Default.pipe(
    Layer.provideMerge(registryWith(scheduleEntries)),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
  );
  const layer = (
    withCron
      ? CronLive.pipe(
          Layer.provideMerge(RemoteDispatch.Default.pipe(Layer.provide(PeerDirectory.Default))),
          Layer.provideMerge(Thinking.Default),
          Layer.provideMerge(base),
        )
      : base
  ).pipe(
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: tmp, LAIKA_NODE: "node-a", ...config })),
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(layer),
      Effect.ensuring(Effect.sync(() => fs.rmSync(tmp, { force: true }))),
    ),
  );
};

const remote = (id: string, type: string, data: unknown): ServerEvent & { origin: string } => ({
  id,
  type,
  causationId: null,
  timestamp: Date.now(),
  source: "server",
  data,
  origin: "node-b",
});

const custom = (scheduleId: string) => ({
  scheduleId,
  days: [1, 2, 3, 4, 5],
  time: "07:30",
  prompt: "good morning",
});

describe("Schedules with replicated events", () => {
  it("shows a schedule made on a peer, and folds a late arrival in id order", async () => {
    const shown = uuidv7();
    const created = uuidv7();
    const deleted = uuidv7();
    const gone = uuidv7();
    const out = await run({}, [], Effect.gen(function* () {
      const events = yield* Events;
      const schedules = yield* Schedules;
      yield* events.absorb(remote(uuidv7(), ScheduleCreatedEvent.type, custom(shown)));
      // Deleted on the peer, but the delete arrives before the create.
      yield* events.absorb(remote(deleted, ScheduleDeletedEvent.type, { scheduleId: gone }));
      yield* events.absorb(remote(created, ScheduleCreatedEvent.type, custom(gone)));
      yield* Effect.sleep("30 millis");
      return {
        ids: (yield* schedules.list).map((s) => s.id),
        jobs: yield* schedules.activeJobs,
      };
    }));
    expect(out.ids).toEqual([shown]);
    expect(out.jobs).toBe(1);
  });

  it("LAIKA_RUNS_SCHEDULES=false: the Cron page works, no job is armed", async () => {
    const out = await run({ LAIKA_RUNS_SCHEDULES: "false" }, [], Effect.gen(function* () {
      const schedules = yield* Schedules;
      const view = yield* schedules.create({ days: [0, 6], time: "09:00", prompt: "hi" });
      yield* schedules.setPaused(view.id, true);
      return {
        list: yield* schedules.list,
        jobs: yield* schedules.activeJobs,
      };
    }));
    expect(out.list).toHaveLength(1);
    expect(out.list[0]).toMatchObject({ paused: true, prompt: "hi" });
    expect(out.jobs).toBe(0);
  });

  it.each([
    ["true", true],
    ["false", false],
  ])("skill cron jobs fire only when LAIKA_RUNS_SCHEDULES=%s", async (flag, fires) => {
    const calls = Effect.runSync(Ref.make(0));
    const entry = {
      id: "probe:tick",
      skill: "probe",
      handler: "tick",
      trigger: {
        kind: "schedule",
        cron: "* * * * * *",
        silent: false,
        handler: async () => {
          Effect.runSync(Ref.update(calls, (n) => n + 1));
        },
      },
    };
    const fired = await run(
      { LAIKA_RUNS_SCHEDULES: flag },
      [entry],
      Effect.gen(function* () {
        const log = yield* EventLog;
        yield* Effect.sleep("1300 millis");
        return (yield* log.all()).filter((e) => e.type === CronFiredEvent.type).length;
      }),
      true,
    );
    const n = Effect.runSync(Ref.get(calls));
    if (fires) {
      expect(n).toBeGreaterThan(0);
      expect(fired).toBeGreaterThan(0);
    } else {
      expect(n).toBe(0);
      expect(fired).toBe(0);
    }
  });
});
