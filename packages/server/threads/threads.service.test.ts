import { Deferred, Effect, Layer } from "effect";
import { Assets } from "../core/assets.service";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CallEndedEvent,
  ThreadCancelledEvent,
  ThreadCancelRequestedEvent,
  ThreadCompletedEvent,
  ThreadDescribedEvent,
  ThreadFailedEvent,
  ThreadInterruptedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  MessageCreatedEvent,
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
  callTranscriptText,
  endReportsToMain,
  foldThreads,
  withCallTranscript,
  reportsToMain,
  threadConversation,
  Threads,
  TOOL_ACTIVITY_LABEL,
} from "./threads.service";
import { ThreadsHandle } from "./threads.handle";
import { routeHashtags } from "./threads.hashtags";
import {
  listThreads,
  makeThreadRunTools,
  makeThreadTools,
  THREAD_RUN_TOOL_NAMES,
} from "./threads.tools";
import { writtenToolCall } from "../core/agent.written-call";
import type { AgentTool } from "../core/agent.tool";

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

  it("reports a resume back to main only when the main conversation started it", () => {
    const threads = foldThreads([
      started("t1"),
      ev("c1", ThreadCompletedEvent.type, { threadId: "t1", answer: "a", stopReason: "completed" }),
      ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: [] }),
      ev("c2", ThreadCompletedEvent.type, { threadId: "t1", answer: "b", stopReason: "completed", run: 1 }),
      ev("r2", ThreadResumedEvent.type, {
        threadId: "t1",
        run: 2,
        messageIds: [],
        reportsToMain: true,
      }),
    ]);
    const view = threads.get("t1");
    expect(reportsToMain(view, 0)).toBe(true);
    expect(reportsToMain(view, 1)).toBe(false);
    expect(reportsToMain(view, 2)).toBe(true);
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

describe("foldThreads, a thread started for later", () => {
  const msg = (id: string, from?: string) =>
    ev(id, ThreadMessageSentEvent.type, {
      threadId: "t1",
      content: "look now",
      ...(from ? { from } : {}),
    });

  it("waits, then its first run is run 0, reporting only if what woke it does", () => {
    expect(foldThreads([started("t1", { deferred: true })]).get("t1")).toMatchObject({
      state: "waiting",
      run: 0,
      mainRuns: [],
    });
    const woken = foldThreads([
      started("t1", { deferred: true }),
      msg("m1", "main"),
      ev("r0", ThreadResumedEvent.type, { threadId: "t1", run: 0, messageIds: ["m1"], reportsToMain: true }),
    ]).get("t1")!;
    expect(woken).toMatchObject({ state: "running", run: 0, queued: [], mainRuns: [0] });
    expect(reportsToMain(woken, 0)).toBe(true);
    const sheet = foldThreads([
      started("t1", { deferred: true }),
      msg("m1"),
      ev("r0", ThreadResumedEvent.type, { threadId: "t1", run: 0, messageIds: ["m1"] }),
    ]).get("t1")!;
    expect(reportsToMain(sheet, 0)).toBe(false);
    // A resume numbered 1 can't be a waiting thread's first run.
    expect(
      foldThreads([
        started("t1", { deferred: true }),
        ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: [] }),
      ]).get("t1")!.state,
    ).toBe("waiting");
  });

  it("a cancel ends a waiting thread", () => {
    expect(
      foldThreads([
        started("t1", { deferred: true }),
        ev("x", ThreadCancelledEvent.type, { threadId: "t1" }),
      ]).get("t1")!.state,
    ).toBe("cancelled");
  });

  it("its conversation: the brief and what woke it are one user turn", () => {
    const turns = threadConversation(
      [
        started("t1", { deferred: true, goal: "Look at the pane" }),
        ev("r0", ThreadResumedEvent.type, { threadId: "t1", run: 0, messageIds: ["m1"] }),
        ev("c0", ThreadCompletedEvent.type, { threadId: "t1", answer: "all green", stopReason: "completed", run: 0 }),
        ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m2"] }),
      ],
      new Map([
        ["m1", "check now"],
        ["m2", "and again"],
      ]),
    );
    expect(turns).toEqual([
      { role: "user", content: "Look at the pane\n\ncheck now" },
      { role: "assistant", content: "all green" },
      { role: "user", content: "and again" },
    ]);
  });
});

describe("foldThreads, names", () => {
  it("keeps a started name and description", () => {
    const view = foldThreads([
      started("t1", { name: "nas-compare", description: "Which NAS to buy" }),
    ]).get("t1");
    expect(view).toMatchObject({ name: "nas-compare", description: "Which NAS to buy" });
  });

  it("names legacy threads from their titles, unique in log order", () => {
    const threads = foldThreads([
      started("t1", { title: "Trip plan" }),
      started("t2", { title: "Trip Plan!" }),
      started("t3", { title: "Other", name: "trip-plan-3" }),
      started("t4", { title: "Trip plan" }),
    ]);
    expect([...threads.values()].map((t) => t.name)).toEqual([
      "trip-plan",
      "trip-plan-2",
      "trip-plan-3",
      "trip-plan-4",
    ]);
    // Legacy description: the title.
    expect(threads.get("t1")?.description).toBe("Trip plan");
  });

  it("replaces the description on a ThreadDescribedEvent, ignoring a blank one", () => {
    const threads = foldThreads([
      started("t1", { name: "trip", description: "Flights" }),
      ev("d1", ThreadDescribedEvent.type, { threadId: "t1", description: " Flights and hotels " }),
      ev("d2", ThreadDescribedEvent.type, { threadId: "t1", description: "  " }),
    ]);
    expect(threads.get("t1")?.description).toBe("Flights and hotels");
  });

  it("counts a client's from: main as the user", () => {
    const threads = foldThreads([
      started("t1"),
      { ...ev("m1", ThreadMessageSentEvent.type, { threadId: "t1", content: "a", from: "main" }), source: "client" },
      ev("m2", ThreadMessageSentEvent.type, { threadId: "t1", content: "b", from: "main" }),
    ]);
    expect(threads.get("t1")?.queued.map((m) => m.from)).toEqual(["user", "main"]);
  });
});

describe("listThreads", () => {
  const view = (id: string, name: string, description: string, at: number) =>
    ({
      ...foldThreads([started(id, { name, description })]).get(id)!,
      lastActivityAt: at,
    });
  const all = [
    view("a", "trip-plan", "Flights and hotels for the trip", 10),
    view("b", "nas-compare", "Which NAS to buy", 30),
    view("c", "trip-budget", "Budget for the trip in July", 20),
  ];

  it("lists newest activity first, capped", () => {
    expect(listThreads(all).map((t) => t.name)).toEqual(["nas-compare", "trip-budget", "trip-plan"]);
    expect(listThreads(all, undefined, 2).length).toBe(2);
  });

  it("filters by the query's words, most matched first", () => {
    expect(listThreads(all, "trip").map((t) => t.name)).toEqual(["trip-budget", "trip-plan"]);
    expect(listThreads(all, "hotels for the trip").map((t) => t.name)).toEqual([
      "trip-plan",
      "trip-budget",
    ]);
    expect(listThreads(all, "kayak")).toEqual([]);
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
      { role: "assistant", content: "Looking it up\n\nSynology wins" },
      { role: "user", content: "and prices?" },
      { role: "assistant", content: "[this run failed: provider down]" },
      {
        role: "user",
        content: [
          TOOL_ACTIVITY_LABEL,
          "Run 1:",
          "- `search` (q: nas) returned: 3 hits",
          "- `read` failed: gone",
          "",
          "The new message:",
          "try again",
          "",
          "in BRL",
        ].join("\n"),
      },
    ]);
    // Nothing in the replay looks like a call a model could copy.
    const text = turns.map((t) => t.content).join("\n");
    expect(text).not.toContain("[called");
    expect(writtenToolCall(text, ["search", "read"])).toBe(false);
  });

  it("replays a step that wrote a call as text as a note that nothing ran", () => {
    const turns = threadConversation(
      [
        started("t1", { goal: "Watch the pane", tools: ["tmuxy__read_pane"] }),
        ev("s0", ThreadStepEvent.type, {
          threadId: "t1",
          index: 0,
          toolCalls: [
            { name: "tmuxy__read_pane", args: { machine: "box-1", pane: "%3" }, result: "ok" },
          ],
        }),
        ev("s1", ThreadStepEvent.type, {
          threadId: "t1",
          index: 1,
          assistantText: "[called schedule_followup{in:5m}]\n\nI'll check again soon.",
          toolCalls: [],
        }),
        ev("c1", ThreadCompletedEvent.type, {
          threadId: "t1",
          answer: "Pane is fine.",
          stopReason: "completed",
        }),
        ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m1"] }),
      ],
      new Map([["m1", "again?"]]),
    );
    expect(turns[1]).toEqual({
      role: "assistant",
      content:
        "(Here I wrote a tool call as text instead of making it; nothing ran.)\n\nPane is fine.",
    });
    expect(turns[2]!.content).toContain(
      '- `tmuxy__read_pane` (machine: box-1, pane: %3) returned: ok',
    );
    expect(turns[2]!.content.endsWith("The new message:\nagain?")).toBe(true);
  });

  it("a run with only tool calls still gets an assistant turn", () => {
    const turns = threadConversation(
      [
        started("t1", { goal: "g" }),
        ev("s0", ThreadStepEvent.type, {
          threadId: "t1",
          index: 0,
          toolCalls: [{ name: "search", args: {}, result: "x" }],
        }),
        ev("c1", ThreadCompletedEvent.type, { threadId: "t1", answer: "", stopReason: "completed" }),
        ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m1"] }),
      ],
      new Map([["m1", "more"]]),
    );
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[2]!.content).toContain("- `search` returned: x");
  });
});

describe("thread run tools", () => {
  it("THREAD_RUN_TOOL_NAMES names every run tool", () => {
    const names = makeThreadRunTools({
      ask: () => Effect.void,
      schedule: () => Effect.void,
      list: () => Effect.void,
      cancel: () => Effect.succeed({ cancelled: [] }),
      notify: () => Effect.void,
      stop: () => Effect.succeed({ followupId: "f", stopped: true }),
      startJob: () => Effect.void,
      waitJob: () => Effect.void,
      offerNextSteps: () => Effect.void,
    }).map((t) => t.name);
    expect([...names].sort()).toEqual([...THREAD_RUN_TOOL_NAMES].sort());
  });
});

/** Just what Threads reads from the registry: no skills. */
const NoSkills = Layer.succeed(SkillRegistry)({
  docs: [],
  rankDocs: () => Effect.succeed([]),
  searchDocs: () => () => Promise.resolve([]),
  pluginTools: [],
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
  body: Effect.Effect<A, E, Threads | Events | EventLog | Assets>,
  agent: Layer.Layer<Agent, never, never> | typeof Agent.Default = Agent.Default,
  config: Record<string, string> = {},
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
        ...config,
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

  const tool = (threads: typeof Threads.Service, name: string, messageId?: string) =>
    makeThreadTools(threads, messageId ? { messageId } : {}).find(
      (t) => t.name === name,
    ) as AgentTool<Record<string, unknown>>;

  it("names a spawn: as given, slugified, from the title; refuses a taken name", async () => {
    const db = tmp();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const a = yield* threads.spawn({
            title: "Trip plan",
            goal: "Plan the trip",
            name: "trip-plan",
            description: "Flights and hotels for the trip",
          });
          const b = yield* threads.spawn({ title: "x", goal: "y", name: "  NAS Compare! " });
          const c = yield* threads.spawn({ title: "Trip plan", goal: "z" });
          const taken = yield* Effect.flip(
            threads.spawn({ title: "again", goal: "w", name: "#Trip-Plan" }),
          );
          const toolErr = yield* Effect.flip(
            tool(threads, "spawn_thread").execute({
              name: "trip-plan",
              description: "d",
              title: "t",
              goal: "g",
            }) as Effect.Effect<unknown, { message: string }>,
          );
          return {
            a: threads.get(a.threadId),
            b: threads.get(b.threadId)?.name,
            c: threads.get(c.threadId),
            taken,
            toolErr: toolErr.message,
            count: threads.list().length,
          };
        }),
        StuckAgent,
      );
      expect(out.a).toMatchObject({
        name: "trip-plan",
        description: "Flights and hotels for the trip",
      });
      expect(out.b).toBe("nas-compare");
      expect(out.c).toMatchObject({ name: "trip-plan-2", description: "Trip plan" });
      expect(out.taken).toMatchObject({ code: "name_taken" });
      expect(out.taken.message).toContain("#trip-plan");
      expect(out.toolErr).toContain("send_to_thread");
      expect(out.count).toBe(3);
    } finally {
      cleanup(db);
    }
  });

  it("send_to_thread re-uses an ended thread and its run reports to main; a sheet message's doesn't", async () => {
    const db = tmp();
    const agent = recordingAgent();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          const { threadId } = yield* threads.spawn({
            title: "Trip",
            goal: "Plan the trip",
            name: "trip-plan",
            description: "Flights",
          });
          yield* threads.wait(threadId);
          // The user, in the sheet.
          yield* threads.send(threadId, "and trains?");
          const sheet = yield* threads.wait(threadId);
          // Laika, from the main conversation.
          const result = yield* tool(threads, "send_to_thread", "chat-1").execute({
            name: "#trip-plan",
            message: "Add hotels too",
            description: "Flights, trains and hotels",
          });
          const main = yield* threads.wait(threadId);
          const listed = yield* tool(threads, "list_threads").execute({ query: "hotels" });
          const all = yield* log.all();
          return { sheet, main, result, listed, all, threadId };
        }),
        agent.layer,
      );
      expect(reportsToMain(out.sheet, 1)).toBe(false);
      expect(reportsToMain(out.main, 2)).toBe(true);
      expect(out.main).toMatchObject({ run: 2, description: "Flights, trains and hotels" });
      expect(out.result).toMatchObject({ name: "trip-plan", status: "sent" });
      expect(out.listed).toMatchObject({
        threads: [{ name: "trip-plan", description: "Flights, trains and hotels", state: "completed" }],
      });
      const messages = out.all.filter((e) => e.type === ThreadMessageSentEvent.type);
      expect(messages.map((e) => e.data)).toEqual([
        { threadId: out.threadId, content: "and trains?" },
        { threadId: out.threadId, content: "Add hotels too", from: "main", messageId: "chat-1" },
      ]);
      const resumes = out.all.filter((e) => e.type === ThreadResumedEvent.type);
      expect(resumes.map((e) => (e.data as { reportsToMain?: boolean }).reportsToMain)).toEqual([
        undefined,
        true,
      ]);
      const described = out.all.findIndex((e) => e.type === ThreadDescribedEvent.type);
      expect(described).toBeLessThan(out.all.indexOf(messages[1]!));
      // The re-used run's model saw the whole conversation, and the hand-off
      // as a user turn that says where it comes from.
      expect(agent.calls[2]!.history).toEqual([
        { role: "user", content: "Plan the trip" },
        { role: "assistant", content: "answer 0" },
        { role: "user", content: "and trains?" },
        { role: "assistant", content: "answer 1" },
      ]);
      expect(agent.calls[2]!.goal).toContain("Add hotels too");
      expect(agent.calls[2]!.goal).toContain("main conversation");
      expect(agent.calls[2]!.system).toContain("conversation hands you more");
    } finally {
      cleanup(db);
    }
  });

  it("thread_status and cancel_thread take a name", async () => {
    const db = tmp();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          yield* threads.spawn({ title: "x", goal: "y", name: "long-job" });
          const status = yield* tool(threads, "thread_status").execute({ name: "long-job" });
          const cancel = yield* tool(threads, "cancel_thread").execute({ name: "#long-job" });
          const missing = yield* Effect.flip(
            tool(threads, "thread_status").execute({ name: "nope" }) as Effect.Effect<
              unknown,
              { message: string }
            >,
          );
          return { status, cancel, missing: missing.message };
        }),
        StuckAgent,
      );
      expect(out.status).toMatchObject({ name: "long-job", state: "running" });
      expect(out.cancel).toMatchObject({ name: "long-job", stopped: true });
      expect(out.missing).toContain("list_threads");
    } finally {
      cleanup(db);
    }
  });

  it("routes a chat message's #names to those threads, reporting back; an unknown one is not sent", async () => {
    const db = tmp();
    const agent = recordingAgent();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const events = yield* Events;
          const log = yield* EventLog;
          const a = yield* threads.spawn({ title: "Trip", goal: "Plan", name: "trip-plan" });
          const b = yield* threads.spawn({ title: "NAS", goal: "Compare", name: "nas" });
          yield* threads.wait(a.threadId);
          yield* threads.wait(b.threadId);
          const none = yield* routeHashtags(threads, events, {
            id: "chat-0",
            content: "start #something-new please",
          });
          const sent = yield* routeHashtags(threads, events, {
            id: "chat-1",
            content: "summarize #Trip-Plan and #nas, and #trip-plan again; #unknown",
          });
          const aView = yield* threads.wait(a.threadId);
          const bView = yield* threads.wait(b.threadId);
          const all = yield* log.all();
          return { none, sent, aView, bView, all };
        }),
        agent.layer,
      );
      expect(out.none).toEqual([]);
      expect(out.sent).toEqual(["trip-plan", "nas"]);
      expect(reportsToMain(out.aView, 1)).toBe(true);
      expect(reportsToMain(out.bView, 1)).toBe(true);
      const messages = out.all
        .filter((e) => e.type === ThreadMessageSentEvent.type)
        .map((e) => e.data);
      expect(messages).toEqual([
        expect.objectContaining({ from: "main", messageId: "chat-1", content: expect.stringContaining("summarize") }),
        expect.objectContaining({ from: "main", messageId: "chat-1" }),
      ]);
      const acks = out.all
        .filter((e) => e.type === MessageCreatedEvent.type)
        .map((e) => (e.data as { content: string }).content);
      expect(acks).toEqual(["→ #trip-plan, #nas"]);
    } finally {
      cleanup(db);
    }
  });

  it("gives a legacy thread its name at boot, and refuses that name to a spawn", async () => {
    const db = tmp();
    try {
      const t = "01a1d0cc-0000-7000-a000-000000000001";
      await withThreads(
        db,
        Effect.gen(function* () {
          const log = yield* EventLog;
          yield* log.append(started(t, { title: "Compare NAS options" }), null);
          yield* log.append(
            ev("01a1d0cc-0000-7000-a000-000000000002", ThreadCompletedEvent.type, {
              threadId: t,
              answer: "done",
              stopReason: "completed",
            }),
            null,
          );
        }),
        StuckAgent,
      );
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const err = yield* Effect.flip(
            threads.spawn({ title: "x", goal: "y", name: "compare-nas-options" }),
          );
          return { view: threads.byName("#compare-nas-options"), err };
        }),
        StuckAgent,
      );
      expect(out.view).toMatchObject({ id: t, description: "Compare NAS options" });
      expect(out.err.code).toBe("name_taken");
    } finally {
      cleanup(db);
    }
  });
});

describe("a voice call's thread", () => {
  const tmp = () =>
    path.join(os.tmpdir(), `laika-call-threads-${Date.now()}-${Math.random()}.sqlite`);
  const cleanup = (p: string) => {
    for (const f of [p, `${p}-wal`, `${p}-shm`]) fs.rmSync(f, { force: true });
  };
  const ofThread = (all: ReadonlyArray<ServerEvent>, threadId: string) =>
    all
      .filter((e) => (e.data as { threadId?: string })?.threadId === threadId)
      .map((e) => e.type);

  it("runs no agent, takes no slot, and ends with the call's one line", async () => {
    const db = tmp();
    const agent = recordingAgent();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          const a = yield* threads.startCall({ callId: "c1", mode: "p__talk", title: "English talk" });
          const b = yield* threads.startCall({ callId: "c2", mode: "p__talk", title: "English talk" });
          // THREADS_MAX is 1: the live calls take none of it.
          const spawned = yield* threads.spawn({ title: "Other", goal: "Do it" });
          yield* threads.wait(spawned.threadId);
          const live = threads.get(a.threadId)!;
          yield* threads.endCall(a.threadId, { ok: true, answer: "Call ended after 12:04 · 2 bookmarks" });
          yield* threads.endCall(b.threadId, { ok: false, error: "The voice model hung up." });
          const all = yield* log.all();
          return {
            live,
            names: [threads.get(a.threadId)!.name, threads.get(b.threadId)!.name],
            ended: threads.get(a.threadId)!,
            failed: threads.get(b.threadId)!,
            start: all.find((e) => e.id === a.threadId)!.data,
            completed: all.find(
              (e) => e.type === ThreadCompletedEvent.type && (e.data as any).threadId === a.threadId,
            )!.data,
          };
        }),
        agent.layer,
        { THREADS_MAX: "1" },
      );
      expect(agent.calls.map((c) => c.goal)).toEqual(["Do it"]);
      expect(out.live).toMatchObject({ kind: "call", callId: "c1", state: "running", mainRuns: [] });
      expect(out.names).toEqual(["english-talk", "english-talk-2"]);
      expect(out.start).toMatchObject({
        kind: "call",
        callId: "c1",
        parentId: "call:p__talk",
        title: "English talk",
        model: "default",
      });
      expect(out.ended).toMatchObject({ state: "completed", answer: "Call ended after 12:04 · 2 bookmarks" });
      expect(out.completed).toMatchObject({ run: 0, notified: true });
      expect(endReportsToMain(out.ended, out.completed as any)).toBe(false);
      expect(out.failed).toMatchObject({ state: "failed", error: "The voice model hung up." });
    } finally {
      cleanup(db);
    }
  });

  it("leaves a cancel to the call: no second terminal event", async () => {
    const db = tmp();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const log = yield* EventLog;
          const { threadId } = yield* threads.startCall({ callId: "c1", mode: "p__t", title: "T" });
          const asked = yield* threads.cancel(threadId);
          const after = threads.get(threadId)!.state;
          // What Calls does when it hears the request: the call ends.
          yield* threads.endCall(threadId, { ok: true, answer: "Call ended after 0:10" });
          return { asked, after, types: ofThread(yield* log.all(), threadId) };
        }),
      );
      expect(out.asked).toBe(true);
      expect(out.after).toBe("running");
      expect(out.types).toEqual([ThreadCancelRequestedEvent.type, ThreadCompletedEvent.type]);
    } finally {
      cleanup(db);
    }
  });

  it("is interrupted at boot when the server stopped during the call", async () => {
    const db = tmp();
    try {
      await withThreads(
        db,
        Effect.gen(function* () {
          yield* (yield* Threads).startCall({ callId: "c1", mode: "p__t", title: "T" });
        }),
      );
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          return {
            interrupted: threads.interruptedAtBoot.map((t) => [t.kind, t.state]),
            states: threads.list().map((t) => t.state),
            toMain: threads.interruptedAtBoot.filter((t) => reportsToMain(t, t.run)).length,
          };
        }),
      );
      expect(out.interrupted).toEqual([["call", "running"]]);
      expect(out.states).toEqual(["interrupted"]);
      expect(out.toMain).toBe(0);
    } finally {
      cleanup(db);
    }
  });

  const afterCall = async (withAsset: boolean) => {
    const db = tmp();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laika-call-assets-"));
    const agent = recordingAgent();
    try {
      const out = await withThreads(
        db,
        Effect.gen(function* () {
          const threads = yield* Threads;
          const events = yield* Events;
          const assets = yield* Assets;
          const log = yield* EventLog;
          const { threadId } = yield* threads.startCall({ callId: "c1", mode: "p__t", title: "Talk" });
          yield* threads.send(threadId, "what did I say about the trip?");
          const queued = threads.get(threadId)!.queued.length;
          const ranWhileLive = agent.calls.length;
          const stored = withAsset
            ? yield* assets.store(
                Buffer.from(
                  JSON.stringify({
                    transcript: [
                      { speaker: "assistant", text: "Hi!", atSec: 0 },
                      { speaker: "user", text: "The trip is in May.", atSec: 3 },
                    ],
                  }),
                ),
                { mimeType: "application/json", filename: "call-c1.json" },
              )
            : null;
          yield* events.emit({
            type: CallEndedEvent.type,
            data: {
              callId: "c1",
              mode: "p__t",
              title: "Talk",
              reason: "user",
              durationSec: 12,
              bookmarks: [],
              threadId,
              ...(stored ? { transcriptAssetId: stored.url.split("/").pop()! } : {}),
            },
          });
          yield* threads.endCall(threadId, { ok: true, answer: "Call ended after 0:12" });
          yield* until(() => agent.calls.length === 1);
          const view = yield* threads.wait(threadId);
          return { queued, ranWhileLive, view, log: JSON.stringify(yield* log.all()) };
        }),
        agent.layer,
        { ASSETS_DIR: dir },
      );
      return { ...out, call: agent.calls[0]! };
    } finally {
      cleanup(db);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("queues a message while live, then runs it with the call's transcript", async () => {
    const out = await afterCall(true);
    expect(out.queued).toBe(1);
    expect(out.ranWhileLive).toBe(0);
    expect(out.view).toMatchObject({ state: "completed", run: 1 });
    expect(out.call.goal).toBe("what did I say about the trip?");
    expect(out.call.history).toEqual([
      {
        role: "user",
        content: expect.stringContaining("[0:03] User: The trip is in May."),
      },
      { role: "assistant", content: "Call ended after 0:12" },
    ]);
    // The transcript is read for the run, never written to the log.
    expect(out.log).not.toContain("The trip is in May.");
  });

  it("runs on the one-line result alone when the transcript is gone", async () => {
    const out = await afterCall(false);
    expect(out.call.history).toEqual([
      { role: "user", content: 'A voice call in the "Talk" mode.' },
      { role: "assistant", content: "Call ended after 0:12" },
    ]);
  });

  it("formats a transcript, and puts it in the call's own turn", () => {
    expect(callTranscriptText({ transcript: [] })).toBeNull();
    expect(callTranscriptText(null)).toBeNull();
    const text = callTranscriptText({
      transcript: [
        { speaker: "assistant", text: "Hello", atSec: 0 },
        { speaker: "user", text: " Hi ", atSec: 65 },
      ],
    });
    expect(text).toBe("[0:00] You: Hello\n[1:05] User: Hi");
    const turns = [
      { role: "user" as const, content: "goal" },
      { role: "assistant" as const, content: "done" },
    ];
    expect(withCallTranscript(turns, null)).toBe(turns);
    expect(withCallTranscript(turns, "t")[0]!.content).toMatch(/^goal\n\n.*transcript.*\nt$/s);
  });
});
