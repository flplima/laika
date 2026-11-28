import { Deferred, Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInterruptedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  type ThreadStartedData,
} from "@laika/shared/events";
import type { AgentRunOptions } from "../core/agent.service";
import { Agent } from "../core/agent.service";
import { LanguageModel } from "../core/language-model.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { SkillRegistry } from "../plugins/plugins.registry";
import { TestConfigLayer } from "../tests/test-runtime";
import {
  foldThreads,
  reportsToMain,
  threadConversation,
  Threads,
} from "./threads.service";
import { ThreadsHandle } from "./threads.handle";

const started = (
  id: string,
  data: Partial<ThreadStartedData> = {},
): ServerEvent => ({
  id,
  type: ThreadStartedEvent.type,
  causationId: null,
  timestamp: 1,
  source: "server",
  data: {
    parentId: "main",
    title: "Compare NAS options",
    goal: "Compare three NAS options",
    tools: [],
    model: "default",
    budget: { maxSteps: 5, timeoutMs: 1000 },
    ...data,
  } satisfies ThreadStartedData,
});

const ev = (id: string, type: string, data: unknown): ServerEvent => ({
  id,
  type,
  causationId: null,
  timestamp: 2,
  source: "server",
  data,
});

describe("foldThreads", () => {
  it("follows a thread from start to completion", () => {
    const threads = foldThreads([
      started("t1"),
      ev("s1", ThreadStepEvent.type, {
        threadId: "t1",
        index: 0,
        toolCalls: [{ name: "find_skills", args: {} }],
      }),
      ev("c1", ThreadCompletedEvent.type, {
        threadId: "t1",
        answer: "Synology wins",
        stopReason: "completed",
      }),
    ]);
    expect(threads.get("t1")).toMatchObject({
      state: "completed",
      steps: 1,
      lastProgress: "find_skills",
      answer: "Synology wins",
    });
  });

  it("keeps a terminal state final", () => {
    const threads = foldThreads([
      started("t1"),
      ev("c1", ThreadCompletedEvent.type, {
        threadId: "t1",
        answer: "done",
        stopReason: "completed",
      }),
      ev("x1", ThreadCancelledEvent.type, { threadId: "t1" }),
    ]);
    expect(threads.get("t1")?.state).toBe("completed");
  });

  it("leaves an unfinished thread running", () => {
    expect(foldThreads([started("t1")]).get("t1")?.state).toBe("running");
  });

  it("ignores events for unknown threads", () => {
    expect(
      foldThreads([ev("c1", ThreadCompletedEvent.type, { threadId: "nope" })])
        .size,
    ).toBe(0);
  });
});

describe("foldThreads, follow-ups", () => {
  const completed = (id: string, threadId: string, answer: string, run?: number) =>
    ev(id, ThreadCompletedEvent.type, {
      threadId,
      answer,
      stopReason: "completed",
      ...(run !== undefined ? { run } : {}),
    });

  it("queues a message, runs again on the resume, ends again", () => {
    const threads = foldThreads([
      started("t1"),
      completed("c1", "t1", "first"),
      ev("m1", ThreadMessageSentEvent.type, { threadId: "t1", content: " also prices " }),
    ]);
    expect(threads.get("t1")).toMatchObject({
      state: "completed",
      run: 0,
      queued: [{ id: "m1", content: "also prices" }],
    });
    const again = foldThreads([
      started("t1"),
      completed("c1", "t1", "first"),
      ev("m1", ThreadMessageSentEvent.type, { threadId: "t1", content: "also prices" }),
      ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m1"] }),
    ]);
    expect(again.get("t1")).toMatchObject({ state: "running", run: 1, queued: [] });
    expect(again.get("t1")?.answer).toBeUndefined();
    const ended = foldThreads([
      started("t1"),
      completed("c1", "t1", "first"),
      ev("m1", ThreadMessageSentEvent.type, { threadId: "t1", content: "also prices" }),
      ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m1"] }),
      completed("c2", "t1", "second", 1),
    ]);
    expect(ended.get("t1")).toMatchObject({ state: "completed", run: 1, answer: "second" });
  });

  it("ignores blank messages, unknown threads and an earlier run's end", () => {
    const threads = foldThreads([
      started("t1"),
      ev("m0", ThreadMessageSentEvent.type, { threadId: "t1", content: "   " }),
      ev("m1", ThreadMessageSentEvent.type, { threadId: "nope", content: "hi" }),
      completed("c1", "t1", "first"),
      ev("m2", ThreadMessageSentEvent.type, { threadId: "t1", content: "more" }),
      ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m2"] }),
      completed("cx", "t1", "stale", 0),
    ]);
    expect(threads.size).toBe(1);
    expect(threads.get("t1")).toMatchObject({ state: "running", run: 1, queued: [] });
  });

  it("reports only a main thread's first run to the main conversation", () => {
    const view = foldThreads([started("t1")]).get("t1");
    expect(reportsToMain(view, undefined)).toBe(true);
    expect(reportsToMain(view, 0)).toBe(true);
    expect(reportsToMain(view, 1)).toBe(false);
    const skills = foldThreads([started("t2", { parentId: "skill:x" })]).get("t2");
    expect(reportsToMain(skills, 0)).toBe(false);
    expect(reportsToMain(undefined, 0)).toBe(false);
  });
});

describe("threadConversation", () => {
  it("rebuilds every run in order: goal, steps, answer, follow-ups", () => {
    const turns = threadConversation(
      [
        started("t1", { goal: "Compare NAS options", context: "budget 500" }),
        ev("s0", ThreadStepEvent.type, {
          threadId: "t1",
          index: 0,
          assistantText: "Looking it up",
          toolCalls: [
            { name: "search", args: { q: "nas" }, result: "3 hits" },
            { name: "read", args: {}, error: "gone" },
          ],
        }),
        ev("s1", ThreadStepEvent.type, {
          threadId: "t1",
          index: 1,
          assistantText: "Synology wins",
          toolCalls: [],
        }),
        ev("c1", ThreadCompletedEvent.type, {
          threadId: "t1",
          answer: "Synology wins",
          stopReason: "completed",
        }),
        ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m1"] }),
        ev("f1", ThreadFailedEvent.type, { threadId: "t1", error: "provider down", run: 1 }),
        ev("r2", ThreadResumedEvent.type, {
          threadId: "t1",
          run: 2,
          messageIds: ["m2", "m3"],
        }),
      ],
      new Map([
        ["m1", "and prices?"],
        ["m2", "try again"],
        ["m3", "in BRL"],
      ]),
    );
    expect(turns).toEqual([
      { role: "user", content: "Compare NAS options\n\nContext from the conversation:\nbudget 500" },
      {
        role: "assistant",
        content: [
          "Looking it up",
          '[called search({"q":"nas"}) → 3 hits]',
          "[called read({}) → error: gone]",
          "Synology wins",
        ].join("\n\n"),
      },
      { role: "user", content: "and prices?" },
      { role: "assistant", content: "[this run failed: provider down]" },
      { role: "user", content: "try again\n\nin BRL" },
    ]);
  });
});

/** Just what Threads reads from the registry: no skills. */
const NoSkills = Layer.succeed(SkillRegistry)({
  docs: [],
  rankDocs: () => Effect.succeed([]),
  searchDocs: () => () => Promise.resolve([]),
} as unknown as typeof SkillRegistry.Service);

/** An agent that never finishes: a thread on it runs until cancelled. */
const StuckAgent = Layer.succeed(Agent)({
  run: () => Effect.never,
  description: "stuck",
} as unknown as typeof Agent.Service);

/**
 * An agent that records what each run saw and answers "answer N". With
 * `hold`, every run waits on its own gate until the test opens it, so a
 * message can arrive while a run is going.
 */
const recordingAgent = (hold = false) => {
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
        const step = { index: 0, assistantText: `answer ${n}`, final: `answer ${n}` };
        if (opts.onStep) yield* opts.onStep(step);
        return { answer: `answer ${n}`, steps: [step], stopReason: "completed" as const };
      }),
    description: "recording",
  } as unknown as typeof Agent.Service);
  return { calls, gates, layer };
};

/** Poll until `cond` holds: the runs go on in forked fibers. */
const until = (cond: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let i = 0; i < 400 && !cond(); i++) yield* Effect.sleep("5 millis");
    if (!cond()) return yield* Effect.die(new Error("timed out waiting"));
  });

const withThreads = <A, E>(
  dbPath: string,
  body: Effect.Effect<A, E, Threads | Events | EventLog>,
  agent: Layer.Layer<Agent, never, never> | typeof Agent.Default = Agent.Default,
): Promise<A> => {
  const Base = Layer.mergeAll(agent, NoSkills, ThreadsHandle.Default).pipe(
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
      }),
    ),
  );
  return Effect.runPromise(
    body.pipe(Effect.scoped, Effect.provide(TestLayer)) as Effect.Effect<A, E>,
  );
};

describe("Threads", () => {
  const tmp = () =>
    path.join(os.tmpdir(), `laika-threads-${Date.now()}-${Math.random()}.sqlite`);
  const cleanup = (p: string) => {
    for (const f of [p, `${p}-wal`, `${p}-shm`]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* noop */
      }
    }
  };

  it("runs a spawned thread to completion on the fake model", async () => {
    const db = tmp();
    try {
      const view = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const { threadId } = yield* threads.spawn({
            title: "Summarize",
            goal: "Summarize my week",
          });
          return yield* threads.wait(threadId);
        }),
      );
      expect(view).toMatchObject({
        state: "completed",
        answer: "the answer",
        stopReason: "completed",
        steps: 1,
      });
    } finally {
      cleanup(db);
    }
  });

  it("cancels a running thread", async () => {
    const db = tmp();
    try {
      const view = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const { threadId } = yield* threads.spawn({ title: "x", goal: "y" });
          expect(threads.get(threadId)?.state).toBe("running");
          expect(yield* threads.cancel(threadId)).toBe(true);
          return yield* threads.wait(threadId);
        }),
        StuckAgent,
      );
      expect(view.state).toBe("cancelled");
    } finally {
      cleanup(db);
    }
  });

  it("refuses a spawn past the concurrency cap", async () => {
    const db = tmp();
    try {
      const err = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          for (let i = 0; i < threads.maxThreads; i++) {
            yield* threads.spawn({ title: `t${i}`, goal: "y" });
          }
          return yield* Effect.flip(threads.spawn({ title: "one more", goal: "y" }));
        }),
        StuckAgent,
      );
      expect(err.message).toContain("already running");
    } finally {
      cleanup(db);
    }
  });

  it("fills the handle the plugin registry waits on", async () => {
    const db = tmp();
    try {
      const same = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const handle = yield* ThreadsHandle;
          return (yield* Deferred.await(handle.ready)) === threads;
        }) as Effect.Effect<boolean, never, Threads | Events | EventLog>,
      );
      expect(same).toBe(true);
    } finally {
      cleanup(db);
    }
  });

  it("refuses tools the main thread doesn't have", async () => {
    const db = tmp();
    try {
      const err = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          return yield* Effect.flip(
            threads.spawn({ title: "x", goal: "y", tools: ["bash"] }),
          );
        }),
      );
      expect(err.message).toContain("Not tools of the main thread: bash");
    } finally {
      cleanup(db);
    }
  });

  it("marks a thread the log shows running as interrupted at boot", async () => {
    const db = tmp();
    try {
      // First boot: log a start with no end, as a crash would leave it.
      await withThreads(
        db,
        Effect.gen(function* () {
          const log = yield* EventLog;
          yield* log.append(started("01a1d0cc-0000-7000-a000-000000000001"), null);
        }),
      );
      // Second boot: the fold finds it running.
      const { interrupted, logged } = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          const all = yield* log.all();
          return {
            interrupted: threads.interruptedAtBoot.map((t) => t.title),
            logged: all.filter((e) => e.type === ThreadInterruptedEvent.type)
              .length,
          };
        }),
      );
      expect(interrupted).toEqual(["Compare NAS options"]);
      expect(logged).toBe(1);
    } finally {
      cleanup(db);
    }
  });

  it("runs an ended thread again on a message, with its whole conversation", async () => {
    const db = tmp();
    const agent = recordingAgent();
    try {
      const { view, logged } = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          const { threadId } = yield* threads.spawn({
            title: "NAS",
            goal: "Compare NAS options",
          });
          yield* threads.wait(threadId);
          yield* threads.send(threadId, "and prices?");
          const view = yield* threads.wait(threadId);
          const all = yield* log.all();
          return {
            view,
            logged: all
              .filter((e) => (e.data as { threadId?: string })?.threadId === threadId)
              .map((e) => [e.type, e.data] as const),
          };
        }),
        agent.layer,
      );
      expect(view).toMatchObject({ state: "completed", run: 1, answer: "answer 1", steps: 2 });
      // The second run saw the first one's goal and answer, then the message.
      expect(agent.calls[1]!.history).toEqual([
        { role: "user", content: "Compare NAS options" },
        { role: "assistant", content: "answer 0" },
      ]);
      expect(agent.calls[1]!.goal).toBe("and prices?");
      // Steps go on counting; the terminal events say which run ended.
      const steps = logged.filter(([t]) => t === ThreadStepEvent.type);
      expect(steps.map(([, d]) => (d as { index: number }).index)).toEqual([0, 1]);
      const ends = logged.filter(([t]) => t === ThreadCompletedEvent.type);
      expect(ends.map(([, d]) => (d as { run: number }).run)).toEqual([0, 1]);
      const resumed = logged.find(([t]) => t === ThreadResumedEvent.type)?.[1];
      expect(resumed).toMatchObject({ run: 1, messageIds: [expect.any(String)] });
    } finally {
      cleanup(db);
    }
  });

  it("queues a message sent while a run is going, for when it ends", async () => {
    const db = tmp();
    const agent = recordingAgent(true);
    try {
      const view = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const { threadId } = yield* threads.spawn({ title: "NAS", goal: "Compare" });
          yield* threads.send(threadId, "also prices");
          yield* threads.send(threadId, "in BRL");
          // Still the first run: nothing interrupted it.
          expect(threads.get(threadId)).toMatchObject({ state: "running", run: 0 });
          expect(threads.get(threadId)?.queued.map((m) => m.content)).toEqual([
            "also prices",
            "in BRL",
          ]);
          yield* until(() => agent.calls.length === 1);
          yield* Deferred.succeed(agent.gates[0]!, undefined);
          // The first run's end starts the second at once, on both messages.
          yield* until(() => agent.calls.length === 2);
          expect(threads.get(threadId)).toMatchObject({ state: "running", run: 1, queued: [] });
          yield* Deferred.succeed(agent.gates[1]!, undefined);
          return yield* threads.wait(threadId);
        }),
        agent.layer,
      );
      expect(view).toMatchObject({ state: "completed", run: 1, answer: "answer 1" });
      expect(agent.calls.length).toBe(2);
      expect(agent.calls[1]!.goal).toBe("also prices\n\nin BRL");
      expect(agent.calls[1]!.history).toEqual([
        { role: "user", content: "Compare" },
        { role: "assistant", content: "answer 0" },
      ]);
    } finally {
      cleanup(db);
    }
  });

  it("ignores a client's message for an unknown thread or with no content", async () => {
    const db = tmp();
    const agent = recordingAgent();
    try {
      const { sendErr, blankErr, threadsLeft } = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const events = yield* Events;
          const { threadId } = yield* threads.spawn({ title: "NAS", goal: "Compare" });
          yield* threads.wait(threadId);
          // As a client would post them: straight onto the bus.
          yield* events.emit({
            type: ThreadMessageSentEvent.type,
            data: { threadId: "no-such-thread", content: "hi" },
          });
          yield* events.emit({
            type: ThreadMessageSentEvent.type,
            data: { threadId, content: "  " },
          });
          yield* Effect.sleep("20 millis");
          return {
            sendErr: (yield* Effect.flip(threads.send("no-such-thread", "hi"))).message,
            blankErr: (yield* Effect.flip(threads.send(threadId, " "))).message,
            threadsLeft: threads.list().map((t) => [t.state, t.run, t.queued.length]),
          };
        }),
        agent.layer,
      );
      expect(sendErr).toContain("No thread");
      expect(blankErr).toContain("empty");
      expect(threadsLeft).toEqual([["completed", 0, 0]]);
      expect(agent.calls.length).toBe(1);
    } finally {
      cleanup(db);
    }
  });

  it("holds a follow-up past the concurrency cap until a slot frees", async () => {
    const db = tmp();
    const agent = recordingAgent(true);
    try {
      await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const first = yield* threads.spawn({ title: "first", goal: "a" });
          yield* until(() => agent.calls.length === 1);
          yield* Deferred.succeed(agent.gates[0]!, undefined);
          yield* threads.wait(first.threadId);
          // Fill every slot with other threads, then write to the first.
          for (let i = 1; i <= threads.maxThreads; i++) {
            yield* threads.spawn({ title: `t${i}`, goal: "b" });
          }
          yield* threads.send(first.threadId, "more");
          expect(threads.get(first.threadId)).toMatchObject({ state: "completed", run: 0 });
          expect(threads.get(first.threadId)?.queued.length).toBe(1);
          // One ends: the follow-up takes its slot.
          yield* until(() => agent.calls.length === threads.maxThreads + 1);
          yield* Deferred.succeed(agent.gates[1]!, undefined);
          yield* until(() => agent.calls.length === threads.maxThreads + 2);
          expect(agent.calls[threads.maxThreads + 1]!.goal).toBe("more");
          expect(threads.get(first.threadId)).toMatchObject({ state: "running", run: 1 });
        }),
        agent.layer,
      );
    } finally {
      cleanup(db);
    }
  });

  it("answers at boot a message the log shows no run took", async () => {
    const db = tmp();
    const agent = recordingAgent();
    try {
      await withThreads(
        db,
        Effect.gen(function* () {
          const log = yield* EventLog;
          const t = "01a1d0cc-0000-7000-a000-000000000001";
          yield* log.append(started(t), null);
          yield* log.append(
            ev("01a1d0cc-0000-7000-a000-000000000002", ThreadCompletedEvent.type, {
              threadId: t,
              answer: "done",
              stopReason: "completed",
            }),
            null,
          );
          yield* log.append(
            ev("01a1d0cc-0000-7000-a000-000000000003", ThreadMessageSentEvent.type, {
              threadId: t,
              content: "one more thing",
            }),
            null,
          );
        }),
        StuckAgent,
      );
      const view = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          return yield* threads.wait("01a1d0cc-0000-7000-a000-000000000001");
        }),
        agent.layer,
      );
      expect(view).toMatchObject({ state: "completed", run: 1 });
      expect(agent.calls[0]!.goal).toBe("one more thing");
    } finally {
      cleanup(db);
    }
  });
});
