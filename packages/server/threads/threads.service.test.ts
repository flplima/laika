import { Deferred, Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadInterruptedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  type ThreadStartedData,
} from "@laika/shared/events";
import { Agent } from "../core/agent.service";
import { LanguageModel } from "../core/language-model.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { SkillRegistry } from "../plugins/plugins.registry";
import { TestConfigLayer } from "../tests/test-runtime";
import { foldThreads, Threads } from "./threads.service";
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
});
