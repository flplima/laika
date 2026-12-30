import { Deferred, Effect, Layer } from "effect";
import { Assets } from "../core/assets.service";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MessageCreatedEvent,
  ThreadCompletedEvent,
  ThreadFollowupCancelledEvent,
  ThreadFollowupCancelRequestedEvent,
  ThreadFollowupFiredEvent,
  ThreadFollowupScheduledEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  type ThreadFollowupScheduledData,
  type ThreadStartedData,
} from "@laika/shared/events";
import type { AgentRunOptions } from "../core/agent.service";
import { Agent } from "../core/agent.service";
import type { AgentTool } from "../core/agent.tool";
import { LanguageModel } from "../core/language-model.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { SkillRegistry } from "../plugins/plugins.registry";
import { TestConfigLayer } from "../tests/test-runtime";
import {
  FOLLOWUP_CAP_MS,
  foldFollowups,
  nextFire,
  nowLine,
  parseClockTime,
  parseDuration,
  parseFollowupTimes,
  zonedTime,
} from "./threads.followups";
import { ThreadsHandle } from "./threads.handle";
import { endReportsToMain, runModel, threadConversation, Threads } from "./threads.service";
import { makeThreadTools } from "./threads.tools";

const MIN = 60_000;
const TZ = "Asia/Tokyo"; // UTC+9, no DST

// ── Pure: time parsing ────────────────────────────────────────────────────

describe("follow-up times", () => {
  // 2026-11-28 23:00 UTC = 2026-11-29 08:00 in Tokyo.
  const now = Date.UTC(2026, 10, 28, 23, 0);

  it("says the current local time, 24 h, with its zone", () => {
    expect(nowLine(now, TZ)).toBe("Now: Sunday 2026-11-29 08:00 (Asia/Tokyo).");
    expect(nowLine(Date.UTC(2026, 10, 28, 14, 24), TZ)).toBe(
      "Now: Saturday 2026-11-28 23:24 (Asia/Tokyo).",
    );
  });

  it("parses durations", () => {
    expect(parseDuration("10m")).toBe(10 * MIN);
    expect(parseDuration("1h30m")).toBe(90 * MIN);
    expect(parseDuration("5 min")).toBe(5 * MIN);
    expect(parseDuration("2 hours")).toBe(120 * MIN);
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("soon")).toBeNull();
    expect(parseDuration("10x")).toBeNull();
  });

  it("reads HH:MM in the user's time zone, today or tomorrow", () => {
    expect(parseClockTime("23:20", now, TZ)).toBe(Date.UTC(2026, 10, 29, 14, 20));
    // 07:00 in Tokyo has passed: tomorrow's.
    expect(parseClockTime("07:00", now, TZ)).toBe(Date.UTC(2026, 10, 29, 22, 0));
    // In UTC, 23:20 is still today.
    expect(parseClockTime("23:20", now, "UTC")).toBe(Date.UTC(2026, 10, 28, 23, 20));
    expect(parseClockTime("25:00", now, TZ)).toBeNull();
  });

  it("reads ISO times: wall time in the zone without an offset, as is with one", () => {
    expect(parseClockTime("2026-12-01T09:00", now, TZ)).toBe(Date.UTC(2026, 11, 1, 0, 0));
    expect(parseClockTime("2026-12-01T09:00Z", now, TZ)).toBe(Date.UTC(2026, 11, 1, 9, 0));
    expect(parseClockTime("2026-12-01T09:00-05:00", now, TZ)).toBe(
      Date.UTC(2026, 11, 1, 14, 0),
    );
    expect(zonedTime({ y: 2026, mo: 7, d: 1, h: 12, mi: 0 }, "Europe/Berlin")).toBe(
      Date.UTC(2026, 6, 1, 10, 0),
    );
  });

  it("turns the tool's words into the event's numbers, with defaults", () => {
    expect(parseFollowupTimes({ at: "23:20" }, now, TZ)).toEqual({
      ok: true,
      value: { at: Date.UTC(2026, 10, 29, 14, 20), quiet: false },
    });
    expect(parseFollowupTimes({ in: "10m" }, now, TZ)).toEqual({
      ok: true,
      value: { at: now + 10 * MIN, quiet: false },
    });
    expect(parseFollowupTimes({ every: "5m", until: "22:00" }, now, TZ)).toEqual({
      ok: true,
      value: {
        at: now + 5 * MIN,
        everyMs: 5 * MIN,
        until: Date.UTC(2026, 10, 29, 13, 0),
        quiet: true,
      },
    });
    expect(parseFollowupTimes({ every: "5m", quiet: false, max_runs: 3 }, now, TZ)).toMatchObject({
      ok: true,
      value: { maxRuns: 3, quiet: false },
    });
  });

  it("explains what doesn't work", () => {
    const reason = (input: Parameters<typeof parseFollowupTimes>[0]) => {
      const r = parseFollowupTimes(input, now, TZ);
      return r.ok ? "" : r.reason;
    };
    expect(reason({})).toContain("Say when");
    expect(reason({ at: "23:20", in: "5m" })).toContain("not both");
    expect(reason({ every: "30s" })).toContain("at least 1 min");
    expect(reason({ in: "5m", until: "23:00" })).toContain("need `every`");
    expect(reason({ at: "2026-11-01T10:00" })).toContain("already passed");
    expect(reason({ every: "5m", max_runs: 0 })).toContain("max_runs");
    expect(reason({ every: "5m", until: "1m" })).toContain("after the first fire");
    expect(reason({ at: "tonight" })).toContain("not a time");
  });
});

// ── Pure: the fold and the next fire ──────────────────────────────────────

const ev = (
  id: string,
  type: string,
  data: unknown,
  timestamp = 1,
  extra: Partial<ServerEvent> = {},
): ServerEvent => ({
  id,
  type,
  causationId: null,
  timestamp,
  source: "server",
  data,
  ...extra,
});

const scheduled = (
  id: string,
  data: Partial<ThreadFollowupScheduledData>,
): ServerEvent =>
  ev(id, ThreadFollowupScheduledEvent.type, {
    threadId: "t1",
    message: "check the build",
    at: 1_000_000,
    quiet: true,
    by: "main",
    ...data,
  } satisfies ThreadFollowupScheduledData);

describe("foldFollowups and nextFire", () => {
  it("keeps only the follow-ups of threads this server runs", () => {
    const { followups } = foldFollowups(
      [scheduled("f1", {}), scheduled("f2", { threadId: "peer-thread" })],
      (id) => id === "t1",
    );
    expect([...followups.keys()]).toEqual(["f1"]);
  });

  it("puts repeating fires on a grid; a late fire is followed by the next slot, no burst", () => {
    const at = 1_000_000;
    const fired = (n: number, scheduledAt: number, lateMs?: number) =>
      ev(`x${n}`, ThreadFollowupFiredEvent.type, {
        followupId: "f1",
        threadId: "t1",
        n,
        scheduledAt,
        ...(lateMs ? { lateMs } : {}),
      });
    const view = (more: ServerEvent[]) =>
      foldFollowups([scheduled("f1", { at, everyMs: 5 * MIN }), ...more]).followups.get("f1")!;
    expect(nextFire(view([]))).toEqual({ kind: "due", at });
    expect(nextFire(view([fired(1, at)]))).toEqual({ kind: "due", at: at + 5 * MIN });
    // Fired 23 minutes late (down from at+5 to at+28): next is at+30.
    expect(nextFire(view([fired(1, at), fired(2, at + 5 * MIN, 23 * MIN)]))).toEqual({
      kind: "due",
      at: at + 30 * MIN,
    });
  });

  it("ends on until, max_runs and the 6 h cap; a one-off is done after its fire", () => {
    const at = 1_000_000;
    const fire = (n: number, scheduledAt: number) =>
      ev(`x${n}`, ThreadFollowupFiredEvent.type, { followupId: "f1", threadId: "t1", n, scheduledAt });
    const one = foldFollowups([scheduled("f1", { at }), fire(1, at)]).followups.get("f1")!;
    expect(one.state).toBe("done");
    expect(nextFire(one)).toEqual({ kind: "over" });
    const until = foldFollowups([
      scheduled("f1", { at, everyMs: 5 * MIN, until: at + 7 * MIN }),
      fire(1, at),
      fire(2, at + 5 * MIN),
    ]).followups.get("f1")!;
    expect(nextFire(until)).toEqual({ kind: "over", by: "until" });
    const max = foldFollowups([
      scheduled("f1", { at, everyMs: 5 * MIN, maxRuns: 1 }),
      fire(1, at),
    ]).followups.get("f1")!;
    expect(nextFire(max)).toEqual({ kind: "over", by: "max_runs" });
    const capped = foldFollowups([
      scheduled("f1", { at, everyMs: 60 * MIN }),
      fire(6, at + 6 * 60 * MIN - 60 * MIN),
    ]).followups.get("f1")!;
    expect(nextFire(capped)).toEqual({ kind: "due", at: at + FOLLOWUP_CAP_MS });
    const over = foldFollowups([
      scheduled("f1", { at, everyMs: 60 * MIN }),
      fire(7, at + FOLLOWUP_CAP_MS),
    ]).followups.get("f1")!;
    expect(nextFire(over)).toEqual({ kind: "over", by: "cap" });
  });
});

// ── Pure: the context cap ─────────────────────────────────────────────────

describe("threadConversation, follow-up context cap", () => {
  it("keeps the brief and the last 6 rounds whole, older rounds one line each", () => {
    const events: ServerEvent[] = [
      ev("t1", ThreadStartedEvent.type, {
        parentId: "main",
        title: "Build",
        goal: "Watch the build",
        tools: [],
        model: "default",
        budget: { maxSteps: 5, timeoutMs: 1000 },
      } satisfies ThreadStartedData),
      ev("c0", "ThreadCompletedEvent", { threadId: "t1", answer: "watching", stopReason: "completed" }),
    ];
    const messages = new Map<string, string>();
    const scheduledIds = new Set<string>();
    for (let r = 1; r <= 10; r++) {
      messages.set(`m${r}`, `[Follow-up fired (fire ${r})]\ncheck`);
      scheduledIds.add(`m${r}`);
      events.push(
        ev(`r${r}`, ThreadResumedEvent.type, { threadId: "t1", run: r, messageIds: [`m${r}`] }, Date.UTC(2026, 10, 28, 12, r)),
        ev(`c${r}`, "ThreadCompletedEvent", {
          threadId: "t1",
          answer: `round ${r}: still building\nmore detail`,
          stopReason: "completed",
          run: r,
        }),
      );
    }
    // Run 11 is the one being answered now.
    messages.set("m11", "check");
    scheduledIds.add("m11");
    events.push(ev("r11", ThreadResumedEvent.type, { threadId: "t1", run: 11, messageIds: ["m11"] }));
    const turns = threadConversation(events, messages, {
      rounds: { scheduled: scheduledIds, keep: 6, timeZone: "UTC" },
    });
    // Brief + run 0 answer, rounds 5..10 whole (12 turns), run 11's user turn.
    expect(turns.length).toBe(2 + 12 + 1);
    expect(turns[0]).toEqual({ role: "user", content: "Watch the build" });
    expect(turns[1]!.role).toBe("assistant");
    expect(turns[1]!.content).toContain("watching");
    expect(turns[1]!.content).toContain("[Earlier follow-up rounds, one line each");
    expect(turns[1]!.content).toContain("- 2026-11-28 12:01: round 1: still building more detail");
    expect(turns[1]!.content).toContain("- 2026-11-28 12:04: round 4");
    expect(turns[1]!.content).not.toContain("round 5");
    expect(turns[2]).toEqual({ role: "user", content: "[Follow-up fired (fire 5)]\ncheck" });
    expect(turns[turns.length - 1]).toEqual({ role: "user", content: "check" });
    // Without the option: every round whole.
    expect(threadConversation(events, messages).length).toBe(2 + 20 + 1);
  });
});

describe("runModel", () => {
  it("runs follow-up rounds on fast unless the thread has a model of its own", () => {
    expect(runModel("default", true)).toBe("fast");
    expect(runModel("smart", true)).toBe("smart");
    expect(runModel("default", false)).toBe("default");
  });
});

// ── The service ───────────────────────────────────────────────────────────

const NoSkills = Layer.succeed(SkillRegistry)({
  docs: [],
  pluginTools: [],
  rankDocs: () => Effect.succeed([]),
  searchDocs: () => () => Promise.resolve([]),
} as unknown as typeof SkillRegistry.Service);

/**
 * An agent that records each run and answers "answer N". `act(opts, n)` may
 * call the run's tools first (notify_user, stop_followup). With `hold`, every
 * run waits on its gate until the test opens it.
 */
const scriptedAgent = (
  act: (opts: AgentRunOptions, n: number) => Effect.Effect<void, unknown> = () => Effect.void,
  hold = false,
) => {
  const calls: AgentRunOptions[] = [];
  const gates: Array<Deferred.Deferred<void>> = [];
  const layer = Layer.succeed(Agent)({
    run: (opts: AgentRunOptions) =>
      Effect.gen(function* () {
        const n = calls.length;
        calls.push(opts);
        const gate = Deferred.makeUnsafe<void>();
        gates.push(gate);
        if (hold) yield* Deferred.await(gate);
        yield* act(opts, n).pipe(Effect.ignore);
        return { answer: `answer ${n}`, steps: [], stopReason: "completed" as const };
      }),
    description: "scripted",
  } as unknown as typeof Agent.Service);
  return { calls, gates, layer };
};

const callTool = (opts: AgentRunOptions, name: string, args: Record<string, unknown>) => {
  const tool = (opts.tools ?? []).find((t) => t.name === name) as
    | AgentTool<Record<string, unknown>>
    | undefined;
  if (!tool) return Effect.die(new Error(`no tool ${name}`));
  return tool.execute(args);
};

/** The thread ended its run and nothing is queued. */
const idle = (threads: typeof Threads.Service, threadId: string) =>
  until(() => {
    const t = threads.get(threadId)!;
    return t.state !== "running" && t.queued.length === 0;
  });

const until = (cond: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let i = 0; i < 400 && !cond(); i++) yield* Effect.sleep("5 millis");
    if (!cond()) return yield* Effect.die(new Error("timed out waiting"));
  });

const withThreads = <A, E>(
  dbPath: string,
  body: Effect.Effect<A, E, Threads | Events | EventLog>,
  agent: Layer.Layer<Agent, never, never>,
  tz = "UTC",
): Promise<A> => {
  const Base = Layer.mergeAll(agent, NoSkills, ThreadsHandle.Default, Assets.Default).pipe(
    Layer.provideMerge(LanguageModel.Default),
  );
  const TestLayer = Threads.Default.pipe(
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(Base),
    Layer.provide(
      TestConfigLayer({
        EVENTS_DB_PATH: dbPath,
        AI_PROVIDER: "fake",
        FAKE_AI_RESPONSE: "the answer",
        TZ: tz,
      }),
    ),
  );
  return Effect.runPromise(
    body.pipe(Effect.scoped, Effect.provide(TestLayer)) as Effect.Effect<A, E>,
  );
};

const tool = (threads: typeof Threads.Service, name: string) =>
  makeThreadTools(threads).find((t) => t.name === name) as AgentTool<Record<string, unknown>>;

const ofType = (all: ReadonlyArray<ServerEvent>, type: string) =>
  all.filter((e) => e.type === type);

describe("Threads, follow-ups", () => {
  const tmp = () =>
    path.join(os.tmpdir(), `laika-followups-${Date.now()}-${Math.random()}.sqlite`);
  const cleanup = (p: string) => {
    for (const f of [p, `${p}-wal`, `${p}-shm`]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* noop */
      }
    }
  };
  const run = async <A>(
    body: Effect.Effect<A, unknown, Threads | Events | EventLog>,
    agent: Layer.Layer<Agent, never, never>,
    tz?: string,
  ): Promise<A> => {
    const db = tmp();
    try {
      return await withThreads(db, body, agent, tz);
    } finally {
      cleanup(db);
    }
  };

  /** Spawn #build-watch and wait for its first run. */
  const spawned = Effect.gen(function* () {
    const threads = yield* Threads;
    const { threadId } = yield* threads.spawn({
      name: "build-watch",
      title: "Watch the build",
      goal: "Watch the build",
    });
    yield* threads.wait(threadId);
    return threadId;
  });

  it("a one-off at a time fires once, as a schedule message, and reports to main", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        const scheduledTool = (yield* tool(threads, "schedule_followup").execute({
          thread: "#build-watch",
          message: "is it green?",
          in: "10m",
        })) as { id: string; quiet: boolean };
        const f = threads.getFollowup(scheduledTool.id)!;
        // Nothing yet.
        yield* threads.fireDueFollowups(f.at - 1);
        expect(threads.getFollowup(f.id)!.fired).toBe(0);
        yield* threads.fireDueFollowups(f.at);
        yield* until(() => agent.calls.length === 2);
        const view = yield* threads.wait(threadId);
        // Again: a one-off is done.
        yield* threads.fireDueFollowups(f.at + 60 * MIN);
        return { f: threads.getFollowup(f.id)!, view, all: yield* log.all(), quiet: scheduledTool.quiet };
      }),
      agent.layer,
    );
    expect(out.quiet).toBe(false);
    expect(out.f).toMatchObject({ state: "done", fired: 1 });
    const fired = ofType(out.all, ThreadFollowupFiredEvent.type);
    expect(fired.map((e) => e.data)).toEqual([
      { followupId: out.f.id, threadId: out.f.threadId, n: 1, scheduledAt: out.f.at },
    ]);
    const msg = ofType(out.all, ThreadMessageSentEvent.type)[0]!;
    expect(msg.data).toMatchObject({
      from: "schedule",
      messageId: fired[0]!.id,
      followupId: out.f.id,
      content: "is it green?",
    });
    expect(msg.causationId).toBe(fired[0]!.id);
    const resumed = ofType(out.all, ThreadResumedEvent.type)[0]!;
    expect(resumed.data).toMatchObject({ reportsToMain: true });
    expect((resumed.data as { quiet?: boolean }).quiet).toBeUndefined();
    expect(out.view.mainRuns).toContain(1);
    // The run read the header, on the fast model's alias.
    const goal = agent.calls[1]!.goal;
    expect(goal).toContain(`[Follow-up ${out.f.id} fired (fire 1, a one-off)`);
    expect(goal).toContain("is it green?");
    expect(agent.calls[1]!.tools?.map((t) => t.name)).toEqual(
      expect.arrayContaining(["notify_user", "stop_followup"]),
    );
    expect(ofType(out.all, ThreadFollowupCancelledEvent.type)).toEqual([]);
  });

  it("every + until fires on the grid, then ends by until", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        const at = Date.now() + 60 * MIN;
        const f = yield* threads.scheduleFollowup({
          threadId,
          message: "status?",
          at,
          everyMs: 5 * MIN,
          until: at + 12 * MIN,
          quiet: true,
          by: "main",
        });
        for (const t of [at, at + 5 * MIN, at + 10 * MIN]) {
          yield* threads.fireDueFollowups(t);
          yield* idle(threads, threadId);
        }
        return { f: threads.getFollowup(f.id)!, all: yield* log.all() };
      }),
      agent.layer,
    );
    expect(out.f).toMatchObject({ fired: 3, state: "cancelled", cancelledBy: "until" });
    expect(ofType(out.all, ThreadFollowupFiredEvent.type).map((e) => (e.data as { n: number }).n)).toEqual([1, 2, 3]);
    expect(ofType(out.all, ThreadFollowupCancelledEvent.type).map((e) => e.data)).toEqual([
      { followupId: out.f.id, threadId: out.f.threadId, by: "until" },
    ]);
  });

  it("max_runs ends it after that many fires; with neither, the 6 h cap does", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const threadId = yield* spawned;
        const at = Date.now() + 60 * MIN;
        const max = yield* threads.scheduleFollowup({
          threadId, message: "a", at, everyMs: 5 * MIN, maxRuns: 2, quiet: true, by: "main",
        });
        const capped = yield* threads.scheduleFollowup({
          threadId, message: "b", at, everyMs: 120 * MIN, quiet: true, by: "main",
        });
        for (let k = 0; k <= 4; k++) {
          yield* threads.fireDueFollowups(at + k * 120 * MIN);
          yield* idle(threads, threadId);
        }
        return { max: threads.getFollowup(max.id)!, capped: threads.getFollowup(capped.id)! };
      }),
      agent.layer,
    );
    expect(out.max).toMatchObject({ fired: 2, state: "cancelled", cancelledBy: "max_runs" });
    // Fires at 0, 2, 4, 6 h; the 8 h slot is past the cap.
    expect(out.capped).toMatchObject({ fired: 4, state: "cancelled", cancelledBy: "cap" });
  });

  it("a quiet run stays silent; notify_user posts to the main chat", async () => {
    const agent = scriptedAgent((opts, n) =>
      n === 2 ? callTool(opts, "notify_user", { text: "the build is stuck" }) : Effect.void,
    );
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        const at = Date.now() + 60 * MIN;
        const f = yield* threads.scheduleFollowup({
          threadId, message: "stuck?", at, everyMs: 5 * MIN, quiet: true, by: "main",
        });
        yield* threads.fireDueFollowups(at);
        yield* until(() => agent.calls.length === 2 && threads.get(threadId)!.state !== "running");
        const afterQuiet = ofType(yield* log.all(), MessageCreatedEvent.type).length;
        yield* threads.fireDueFollowups(at + 5 * MIN);
        yield* until(() => agent.calls.length === 3 && threads.get(threadId)!.state !== "running");
        return { f, view: threads.get(threadId)!, afterQuiet, all: yield* log.all() };
      }),
      agent.layer,
    );
    expect(out.afterQuiet).toBe(0);
    const resumes = ofType(out.all, ThreadResumedEvent.type).map((e) => e.data);
    expect(resumes).toEqual([
      expect.objectContaining({ run: 1, quiet: true }),
      expect.objectContaining({ run: 2, quiet: true }),
    ]);
    expect(resumes.some((d) => (d as { reportsToMain?: boolean }).reportsToMain)).toBe(false);
    expect(out.view.mainRuns).toEqual([0]);
    const posted = ofType(out.all, MessageCreatedEvent.type);
    expect(posted.map((e) => e.data)).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: "#build-watch the build is stuck",
        metadata: { threadId: out.view.id, followupId: out.f.id },
      }),
    ]);
    expect(agent.calls[1]!.goal).toContain("Quiet: nobody reads this answer");
  });

  it("stop_followup ends the follow-up that woke the run", async () => {
    const agent = scriptedAgent((opts, n) =>
      n === 1 ? callTool(opts, "stop_followup", {}) : Effect.void,
    );
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const threadId = yield* spawned;
        const at = Date.now() + 60 * MIN;
        const f = yield* threads.scheduleFollowup({
          threadId, message: "done yet?", at, everyMs: 5 * MIN, quiet: true, by: "main",
        });
        yield* threads.fireDueFollowups(at);
        yield* until(() => threads.getFollowup(f.id)!.state === "cancelled");
        return threads.getFollowup(f.id)!;
      }),
      agent.layer,
    );
    expect(out).toMatchObject({ fired: 1, state: "cancelled", cancelledBy: "thread" });
  });

  it("cancels from main (by id or thread) and from the client's request; cancelling the thread doesn't", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const events = yield* Events;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        const at = Date.now() + 60 * MIN;
        const mk = (message: string) =>
          threads.scheduleFollowup({ threadId, message, at, everyMs: 5 * MIN, quiet: true, by: "main" });
        const a = yield* mk("a");
        const b = yield* mk("b");
        const c = yield* mk("c");
        yield* tool(threads, "cancel_followup").execute({ id: a.id });
        // A client's ✕, as POST /api/events would put it on the bus.
        yield* events.emit({ type: ThreadFollowupCancelRequestedEvent.type, data: { followupId: b.id } });
        yield* until(() => threads.getFollowup(b.id)!.state === "cancelled");
        const listed = (yield* tool(threads, "list_followups").execute({ thread: "build-watch" })) as {
          followups: Array<{ id: string; every: string; next: string }>;
        };
        yield* threads.cancel(threadId);
        const stillOn = threads.getFollowup(c.id)!.state;
        const byThread = (yield* tool(threads, "cancel_followup").execute({ thread: "#build-watch" })) as {
          cancelled: string[];
        };
        return { a, b, c, listed, stillOn, byThread, threads, all: yield* log.all() };
      }),
      agent.layer,
    );
    expect(out.threads.getFollowup(out.a.id)?.cancelledBy).toBe("main");
    expect(out.threads.getFollowup(out.b.id)?.cancelledBy).toBe("user");
    expect(out.listed.followups.map((f) => f.id)).toEqual([out.c.id]);
    expect(out.listed.followups[0]!.every).toBe("5 min");
    expect(out.stillOn).toBe("active");
    expect(out.byThread.cancelled).toEqual([out.c.id]);
    expect(ofType(out.all, ThreadFollowupCancelledEvent.type).map((e) => (e.data as { by: string }).by)).toEqual([
      "main",
      "user",
      "main",
    ]);
  });

  it("refuses bad follow-ups with the reason", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const threadId = yield* spawned;
        const sched = tool(threads, "schedule_followup");
        return {
          fast: (yield* Effect.flip(sched.execute({ thread: "build-watch", message: "x", every: "10s" }))).message,
          noThread: (yield* Effect.flip(sched.execute({ thread: "nope", message: "x", in: "5m" }))).message,
          api: (yield* Effect.flip(
            threads.scheduleFollowup({ threadId, message: "x", at: Date.now() + MIN, everyMs: 1000, quiet: true, by: "main" }),
          )).message,
        };
      }),
      agent.layer,
    );
    expect(out.fast).toContain("at least 1 min");
    expect(out.noThread).toContain("No thread #nope");
    expect(out.api).toContain("at least 1 min");
  });

  it("dedupes: a fire while the last one is still queued is skipped", async () => {
    const agent = scriptedAgent(undefined, true);
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const { threadId } = yield* threads.spawn({ name: "slow", title: "Slow", goal: "Slow" });
        // Run 0 is held: the thread stays running.
        const at = Date.now() + 60 * MIN;
        const f = yield* threads.scheduleFollowup({
          threadId, message: "tick", at, everyMs: 5 * MIN, quiet: true, by: "main",
        });
        yield* threads.fireDueFollowups(at);
        yield* threads.fireDueFollowups(at + 5 * MIN);
        const queued = threads.get(threadId)!.queued.length;
        const next = threads.nextFollowupFire(f.id);
        yield* until(() => agent.gates.length === 1);
        yield* Deferred.succeed(agent.gates[0]!, undefined);
        yield* until(() => agent.gates.length === 2);
        yield* Deferred.succeed(agent.gates[1]!, undefined);
        yield* threads.wait(threadId);
        return { queued, next, at, fired: ofType(yield* log.all(), ThreadFollowupFiredEvent.type).length };
      }),
      agent.layer,
    );
    expect(out.queued).toBe(1);
    expect(out.fired).toBe(1);
    expect(out.next).toBe(out.at + 10 * MIN);
  });

  it("on boot fires a missed follow-up once, late, then resumes its interval", async () => {
    const db = tmp();
    const agent = scriptedAgent();
    const t = "01a1d0cc-0000-7000-a000-000000000001";
    const f = "01a1d0cc-0000-7000-a000-000000000003";
    const at = Date.now() - 23 * MIN; // slots at -23, -18, … -3, +2
    try {
      await withThreads(
        db,
        Effect.gen(function* () {
          const log = yield* EventLog;
          yield* log.append(
            ev(t, ThreadStartedEvent.type, {
              parentId: "main",
              title: "Watch",
              name: "watch",
              goal: "Watch",
              tools: [],
              model: "default",
              budget: { maxSteps: 5, timeoutMs: 1000 },
            } satisfies ThreadStartedData),
            null,
          );
          yield* log.append(
            ev("01a1d0cc-0000-7000-a000-000000000002", "ThreadCompletedEvent", {
              threadId: t,
              answer: "ok",
              stopReason: "completed",
            }),
            null,
          );
          yield* log.append(scheduled(f, { threadId: t, at, everyMs: 5 * MIN }), null);
        }),
        scriptedAgent(() => Effect.never).layer,
      );
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          yield* until(() => (threads.getFollowup(f)?.fired ?? 0) > 0);
          yield* until(() => threads.get(t)!.state !== "running");
          return {
            fired: ofType(yield* log.all(), ThreadFollowupFiredEvent.type).map((e) => e.data),
            next: threads.nextFollowupFire(f),
          };
        }),
        agent.layer,
      );
      expect(out.fired).toEqual([
        expect.objectContaining({ followupId: f, n: 1, scheduledAt: at, lateMs: expect.any(Number) }),
      ]);
      expect((out.fired[0] as { lateMs: number }).lateMs).toBeGreaterThanOrEqual(23 * MIN);
      expect(out.next).toBe(at + 25 * MIN);
      expect(agent.calls.length).toBe(1);
    } finally {
      cleanup(db);
    }
  });

  it("only the thread's server fires; it answers a client's cancel that reached a peer", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const events = yield* Events;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        // A thread and a due follow-up of a peer's.
        const peerThread = "01a1d0cc-0000-7000-a000-0000000000aa";
        yield* events.absorb({
          ...ev(peerThread, ThreadStartedEvent.type, {
            parentId: "main", title: "Peer", name: "peer-job", goal: "x", tools: [], model: "default",
            budget: { maxSteps: 5, timeoutMs: 1000 },
          } satisfies ThreadStartedData),
          origin: "peer-b",
        });
        yield* events.absorb({
          ...scheduled("01a1d0cc-0000-7000-a000-0000000000ab", { threadId: peerThread, at: Date.now() - MIN }),
          origin: "peer-b",
        });
        const mine = yield* threads.scheduleFollowup({
          threadId, message: "m", at: Date.now() + 60 * MIN, everyMs: 5 * MIN, quiet: true, by: "main",
        });
        // The ✕ was posted to the peer, which replicated it here.
        yield* events.absorb({
          ...ev("01a1d0cc-0000-7000-a000-0000000000ac", ThreadFollowupCancelRequestedEvent.type, {
            followupId: mine.id,
          }, Date.now(), { source: "client" }),
          origin: "peer-b",
        });
        yield* until(() => threads.getFollowup(mine.id)!.state === "cancelled");
        yield* threads.fireDueFollowups(Date.now() + 120 * MIN);
        return {
          peerKnown: threads.getFollowup("01a1d0cc-0000-7000-a000-0000000000ab"),
          fired: ofType(yield* log.all(), ThreadFollowupFiredEvent.type).length,
          by: threads.getFollowup(mine.id)!.cancelledBy,
        };
      }),
      agent.layer,
    );
    expect(out.peerKnown).toBeNull();
    expect(out.fired).toBe(0);
    expect(out.by).toBe("user");
  });

  it("schedules HH:MM in the user's time zone", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        yield* spawned;
        const r = (yield* tool(threads, "schedule_followup").execute({
          thread: "build-watch",
          message: "check",
          at: "23:20",
        })) as { id: string; first: string; timeZone: string };
        return { r, f: threads.getFollowup(r.id)! };
      }),
      agent.layer,
      TZ,
    );
    expect(out.r.timeZone).toBe(TZ);
    expect(out.r.first.endsWith("23:20")).toBe(true);
    // 23:20 in Tokyo is 14:20 UTC.
    expect(new Date(out.f.at).getUTCHours()).toBe(14);
    expect(new Date(out.f.at).getUTCMinutes()).toBe(20);
  });

  // ── Started for later; a thread's own follow-ups ────────────────────────

  /** Spawn #build-watch for later: it waits, no run. */
  const spawnedLater = Effect.gen(function* () {
    const threads = yield* Threads;
    const { threadId } = yield* threads.spawn({
      name: "build-watch",
      title: "Watch the build",
      goal: "Look at the build pane",
      context: "pane 3 on the desktop",
      run: "later",
    });
    return threadId;
  });

  it("run: later creates a waiting thread; its first fire runs it as run 0 and reports", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const threadId = yield* spawnedLater;
        yield* Effect.sleep("20 millis");
        const before = { state: threads.get(threadId)!.state, calls: agent.calls.length };
        const listed = (yield* tool(threads, "list_threads").execute({})) as {
          threads: Array<{ name: string; state: string; nextFollowup?: string }>;
        };
        const f = yield* threads.scheduleFollowup({
          threadId, message: "is it green?", at: Date.now() + 60 * MIN, quiet: false, by: "main",
        });
        const status = (yield* tool(threads, "thread_status").execute({})) as Array<{
          name: string; state: string; nextFollowup?: string;
        }>;
        yield* threads.fireDueFollowups(f.at);
        const view = yield* threads.wait(threadId);
        return { before, listed, status, view, f, all: yield* log.all() };
      }),
      agent.layer,
    );
    expect(out.before).toEqual({ state: "waiting", calls: 0 });
    expect(out.listed.threads[0]).toMatchObject({ name: "build-watch", state: "waiting" });
    expect(out.status).toEqual([
      expect.objectContaining({ name: "build-watch", state: "waiting", nextFollowup: expect.any(String) }),
    ]);
    const started = ofType(out.all, ThreadStartedEvent.type)[0]!;
    expect((started.data as ThreadStartedData).deferred).toBe(true);
    const resumes = ofType(out.all, ThreadResumedEvent.type).map((e) => e.data);
    expect(resumes).toEqual([expect.objectContaining({ run: 0, reportsToMain: true })]);
    expect(out.view).toMatchObject({ state: "completed", run: 0, mainRuns: [0], answer: "answer 0" });
    expect(agent.calls.length).toBe(1);
    // One user turn: the brief, then what woke it; on the thread's own model.
    const call = agent.calls[0]!;
    expect(call.history ?? []).toEqual([]);
    expect(call.goal).toContain("Look at the build pane");
    expect(call.goal).toContain("pane 3 on the desktop");
    expect(call.goal).toContain(`[Follow-up ${out.f.id} fired (fire 1, a one-off)`);
    expect(call.goal).toContain("is it green?");
    expect(call.system).toContain("you have not run yet");
  });

  it("a quiet first fire runs a waiting thread without reporting to main", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const threadId = yield* spawnedLater;
        const at = Date.now() + 60 * MIN;
        yield* threads.scheduleFollowup({
          threadId, message: "stuck?", at, everyMs: 5 * MIN, quiet: true, by: "main",
        });
        yield* threads.fireDueFollowups(at);
        return yield* threads.wait(threadId);
      }),
      agent.layer,
    );
    expect(out).toMatchObject({ state: "completed", run: 0, mainRuns: [] });
  });

  it("a message wakes a waiting thread: a hand-off reports, a sheet message doesn't", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const a = yield* spawnedLater;
        const { threadId: b } = yield* threads.spawn({
          name: "sheet-one", title: "Sheet", goal: "Later", run: "later",
        });
        yield* threads.send(a, "look now", { from: "main" });
        yield* threads.send(b, "look now");
        return { a: yield* threads.wait(a), b: yield* threads.wait(b) };
      }),
      agent.layer,
    );
    expect(out.a).toMatchObject({ state: "completed", run: 0, mainRuns: [0] });
    expect(out.b).toMatchObject({ state: "completed", run: 0, mainRuns: [] });
    expect(agent.calls.length).toBe(2);
  });

  it("a spawn for later takes no slot", async () => {
    const agent = scriptedAgent(undefined, true);
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        for (const n of [1, 2, 3, 4, 5]) {
          yield* threads.spawn({ name: `busy-${n}`, title: "Busy", goal: "x" });
        }
        const later = yield* Effect.result(
          threads.spawn({ name: "later-one", title: "Later", goal: "x", run: "later" }),
        );
        const now = yield* Effect.result(threads.spawn({ name: "now-one", title: "Now", goal: "x" }));
        return { later: later._tag, now: now._tag };
      }),
      agent.layer,
    );
    expect(out).toEqual({ later: "Success", now: "Failure" });
  });

  it("boot leaves a waiting thread waiting, not interrupted", async () => {
    const db = tmp();
    try {
      const threadId = await withThreads(db, spawnedLater, scriptedAgent().layer);
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          return {
            state: threads.get(threadId)!.state,
            interrupted: threads.interruptedAtBoot.length,
            events: ofType(yield* log.all(), "ThreadInterruptedEvent").length,
          };
        }),
        scriptedAgent().layer,
      );
      expect(out).toEqual({ state: "waiting", interrupted: 0, events: 0 });
    } finally {
      cleanup(db);
    }
  });

  it("cancelling a waiting thread ends it and cancels its follow-ups", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const events = yield* Events;
        const a = yield* spawnedLater;
        const { threadId: b } = yield* threads.spawn({
          name: "other", title: "Other", goal: "x", run: "later",
        });
        const at = Date.now() + 60 * MIN;
        const fa = yield* threads.scheduleFollowup({ threadId: a, message: "m", at, quiet: false, by: "main" });
        const fb = yield* threads.scheduleFollowup({ threadId: b, message: "m", at, quiet: false, by: "main" });
        const tool_ = (yield* tool(threads, "cancel_thread").execute({ name: "build-watch" })) as {
          stopped: boolean;
        };
        // The client's ✕ (no button on a waiting card, but the event is
        // allowed), stored and published as POST /api/events does.
        const log = yield* EventLog;
        const request = ev(
          "01a1d0cc-0000-7000-a000-0000000000cc",
          "ThreadCancelRequestedEvent",
          { threadId: b },
          Date.now(),
          { source: "client" },
        );
        const stored = yield* log.append(request, null);
        yield* events.publish({ ...request, origin: stored.origin, seq: stored.seq });
        yield* until(() => threads.get(b)!.state === "cancelled");
        yield* until(() => threads.getFollowup(fb.id)!.state === "cancelled");
        yield* threads.fireDueFollowups(at);
        return {
          stopped: tool_.stopped,
          a: threads.get(a)!.state,
          fa: threads.getFollowup(fa.id)!,
          fb: threads.getFollowup(fb.id)!,
        };
      }),
      agent.layer,
    );
    expect(out.stopped).toBe(true);
    expect(out.a).toBe("cancelled");
    expect(out.fa).toMatchObject({ state: "cancelled", cancelledBy: "main", fired: 0 });
    expect(out.fb).toMatchObject({ state: "cancelled", cancelledBy: "user", fired: 0 });
    expect(agent.calls.length).toBe(0);
  });

  it("a thread run schedules, lists and cancels only its own follow-ups, at most 3 active", async () => {
    const results: Record<string, unknown> = {};
    const agent = scriptedAgent((opts, n) =>
      n !== 2
        ? Effect.void
        : Effect.gen(function* () {
            const sched = (args: Record<string, unknown>) =>
              callTool(opts, "schedule_followup", { message: "look again", ...args });
            results.first = yield* sched({ in: "5m" });
            yield* sched({ every: "10m" });
            results.tooFast = (yield* Effect.flip(sched({ every: "10s" }))).message;
            yield* sched({ at: "23:59" });
            results.fourth = (yield* Effect.flip(sched({ in: "20m" }))).message;
            results.listed = yield* callTool(opts, "list_followups", {});
            results.notMine = (yield* Effect.flip(
              callTool(opts, "cancel_followup", { id: results.otherId as string }),
            )).message;
            results.one = yield* callTool(opts, "cancel_followup", {
              id: (results.first as { id: string }).id,
            });
            results.all = yield* callTool(opts, "cancel_followup", {});
          }),
    );
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const threadId = yield* spawned;
        const { threadId: other } = yield* threads.spawn({ name: "other", title: "Other", goal: "x" });
        yield* threads.wait(other);
        const theirs = yield* threads.scheduleFollowup({
          threadId: other, message: "m", at: Date.now() + 60 * MIN, quiet: false, by: "main",
        });
        results.otherId = theirs.id;
        // Run 1 of #build-watch (the agent's third call), from the user's sheet.
        yield* threads.send(threadId, "keep an eye on it");
        yield* until(() => agent.calls.length === 3);
        yield* idle(threads, threadId);
        return {
          mine: threads.followups(threadId),
          theirs: threads.getFollowup(theirs.id)!,
          system: agent.calls[2]!.system,
        };
      }),
      agent.layer,
    );
    expect(out.mine.map((f) => [f.by, f.state, f.cancelledBy])).toEqual([
      ["thread", "cancelled", "thread"],
      ["thread", "cancelled", "thread"],
      ["thread", "cancelled", "thread"],
    ]);
    expect(results.first).toMatchObject({ thread: "#build-watch", message: "look again", quiet: false });
    expect(results.fourth).toContain("at most 3");
    expect(results.tooFast).toContain("at least 1 min");
    expect((results.listed as { followups: unknown[] }).followups).toHaveLength(3);
    expect(results.notMine).toContain("no follow-up");
    expect((results.one as { cancelled: string[] }).cancelled).toHaveLength(1);
    expect((results.all as { cancelled: string[] }).cancelled).toHaveLength(2);
    expect(out.theirs.state).toBe("active");
    expect(out.system).toContain("You can schedule your own later checks");
  });

  it("a #name hand-off run schedules its own check, and its answer goes to main", async () => {
    let scheduled: { id: string; next: string } | undefined;
    const agent = scriptedAgent((opts, n) =>
      n === 1
        ? callTool(opts, "schedule_followup", { message: "check the pane again", in: "5m" }).pipe(
            Effect.map((r) => {
              scheduled = r as { id: string; next: string };
            }),
          )
        : Effect.void,
    );
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        // What a "#build-watch check again in 5 min" chat message does.
        yield* threads.send(threadId, "check again in 5 min", { from: "main" });
        yield* until(() => agent.calls.length === 2);
        const view = yield* threads.wait(threadId);
        const f = threads.getFollowup(scheduled!.id)!;
        // When it fires, the one-off is loud: that run reports too.
        yield* threads.fireDueFollowups(f.at);
        yield* until(() => agent.calls.length === 3);
        const after = yield* threads.wait(threadId);
        return { view, f, after, all: yield* log.all() };
      }),
      agent.layer,
    );
    expect(out.view.mainRuns).toEqual([0, 1]);
    expect(out.f).toMatchObject({ by: "thread", quiet: false, message: "check the pane again" });
    expect(scheduled!.next).toMatch(/\d\d:\d\d$/);
    expect(out.after.mainRuns).toEqual([0, 1, 2]);
  });
  it("a loud run that calls notify_user posts once: its end gets no main turn", async () => {
    const agent = scriptedAgent((opts, n) =>
      n === 1 ? callTool(opts, "notify_user", { text: "the build is green" }) : Effect.void,
    );
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const threadId = yield* spawned;
        const at = Date.now() + 60 * MIN;
        yield* threads.scheduleFollowup({ threadId, message: "green?", at, quiet: false, by: "main" });
        yield* threads.fireDueFollowups(at);
        yield* until(() => agent.calls.length === 2);
        const notified = yield* threads.wait(threadId);
        // A second loud fire whose run does not notify: it reports as before.
        const at2 = at + 10 * MIN;
        yield* threads.scheduleFollowup({ threadId, message: "still green?", at: at2, quiet: false, by: "main" });
        yield* threads.fireDueFollowups(at2);
        yield* until(() => agent.calls.length === 3);
        const plain = yield* threads.wait(threadId);
        return { notified, plain, all: yield* log.all() };
      }),
      agent.layer,
    );
    const ends = ofType(out.all, ThreadCompletedEvent.type).map(
      (e) => e.data as { run: number; notified?: boolean },
    );
    expect(ends).toEqual([
      expect.not.objectContaining({ notified: true }),
      expect.objectContaining({ run: 1, notified: true }),
      expect.not.objectContaining({ notified: true }),
    ]);
    // Both runs report to main by their resume, but the notified one's end
    // gets no turn; the other's does.
    expect(out.plain.mainRuns).toEqual([0, 1, 2]);
    expect(endReportsToMain(out.plain, ends[1]!)).toBe(false);
    expect(endReportsToMain(out.plain, ends[2]!)).toBe(true);
    // The post is there once, and the run was told notify_user is for quiet runs.
    expect(ofType(out.all, MessageCreatedEvent.type)).toHaveLength(1);
    expect(agent.calls[1]!.system).toContain("Your answer reaches the user anyway");
    expect(agent.calls[1]!.system).not.toContain("This run is quiet");
  });

  it("every run's system prompt starts with the local time, in TZ", async () => {
    const agent = scriptedAgent();
    const out = await run(
      Effect.gen(function* () {
        const threads = yield* Threads;
        const threadId = yield* spawned;
        yield* threads.send(threadId, "and now?", { from: "main" });
        yield* until(() => agent.calls.length === 2);
        yield* threads.wait(threadId);
        return agent.calls.map((c) => c.system ?? "");
      }),
      agent.layer,
      TZ,
    );
    for (const system of out) {
      expect(system).toMatch(
        /^Now: [A-Z][a-z]+day \d{4}-\d\d-\d\d \d\d:\d\d \(Asia\/Tokyo\)\./,
      );
    }
    expect(out[1]).not.toContain("bracket");
  });
});
