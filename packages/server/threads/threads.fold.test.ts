import { describe, expect, it } from "vitest";
import {
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInputRequestedEvent,
  ThreadInterruptedEvent,
  ThreadJobAwaitedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  type ThreadStartedData,
} from "@laika/shared/events";
import type { ServerEvent } from "../events/events.service";
import {
  applyThreadEvent,
  canRun,
  foldThreads,
  tokensUsed,
  isIdle,
  isTerminal,
  TERMINAL_STATES,
  THREAD_STATES,
  type ThreadView,
} from "./threads.fold";

let clock = 0;

const ev = (
  id: string,
  type: string,
  data: unknown,
  source: ServerEvent["source"] = "server",
): ServerEvent => ({
  id,
  type,
  causationId: null,
  timestamp: ++clock,
  source,
  data,
});

const started = (id: string, data: Partial<ThreadStartedData> = {}): ServerEvent =>
  ev(id, ThreadStartedEvent.type, {
    parentId: "main",
    title: "Compare NAS options",
    goal: "Compare three NAS options",
    tools: [],
    model: "default",
    budget: { maxSteps: 5, timeoutMs: 1000 },
    ...data,
  } satisfies ThreadStartedData);

describe("thread states", () => {
  it("lists the terminal states explicitly", () => {
    expect([...TERMINAL_STATES]).toEqual(["completed", "failed", "cancelled", "interrupted"]);
  });

  it("calls terminal exactly what is neither running, waiting nor needs_input", () => {
    for (const state of THREAD_STATES) {
      expect(isTerminal(state), state).toBe(
        state !== "running" && state !== "waiting" && state !== "needs_input",
      );
    }
  });

  it("calls idle every state but running", () => {
    for (const state of THREAD_STATES) {
      expect(isIdle(state), state).toBe(state !== "running");
    }
  });
});

describe("the thread fold", () => {
  it("creates a running thread on its start, reporting to main", () => {
    const t = foldThreads([started("t1", { name: "nas" })]).get("t1");
    expect(t).toMatchObject({
      id: "t1",
      name: "nas",
      description: "Compare NAS options",
      state: "running",
      run: 0,
      steps: 0,
      queued: [],
      mainRuns: [0],
    });
    expect(t?.endedAt).toBeUndefined();
  });

  it("creates a thread started for later as waiting, with no run reporting", () => {
    const t = foldThreads([started("t1", { deferred: true })]).get("t1");
    expect(t).toMatchObject({ state: "waiting", run: 0, mainRuns: [] });
  });

  it("counts steps and keeps the last progress", () => {
    const t = foldThreads([
      started("t1"),
      ev("s1", ThreadStepEvent.type, {
        threadId: "t1",
        index: 0,
        toolCalls: [{ name: "search", args: {}, error: "boom" }],
      }),
      ev("s2", ThreadStepEvent.type, { threadId: "t1", index: 1, toolCalls: [] }),
    ]).get("t1");
    expect(t).toMatchObject({ state: "running", steps: 2, lastProgress: "search!" });
  });

  it("finishes: completed with the answer", () => {
    const t = foldThreads([
      started("t1"),
      ev("c1", ThreadCompletedEvent.type, {
        threadId: "t1",
        answer: "Synology",
        stopReason: "completed",
        run: 0,
      }),
    ]).get("t1");
    expect(t).toMatchObject({ state: "completed", answer: "Synology", stopReason: "completed" });
    expect(t?.endedAt).toBeDefined();
  });

  it("fails with the error", () => {
    const t = foldThreads([
      started("t1"),
      ev("f1", ThreadFailedEvent.type, { threadId: "t1", error: "timeout", run: 0 }),
    ]).get("t1");
    expect(t).toMatchObject({ state: "failed", error: "timeout" });
  });

  it("cancels, and a late end can't relabel it", () => {
    const t = foldThreads([
      started("t1"),
      ev("x1", ThreadCancelledEvent.type, { threadId: "t1" }),
      ev("c1", ThreadCompletedEvent.type, {
        threadId: "t1",
        answer: "late",
        stopReason: "completed",
      }),
    ]).get("t1");
    expect(t?.state).toBe("cancelled");
    expect(t?.answer).toBeUndefined();
  });

  it("marks a run cut off by a restart interrupted", () => {
    const threads = foldThreads([started("t1")]);
    applyThreadEvent(threads, ev("i1", ThreadInterruptedEvent.type, { threadId: "t1" }));
    expect(threads.get("t1")?.state).toBe("interrupted");
    expect(isTerminal(threads.get("t1")!.state)).toBe(true);
  });

  it("ignores the end of another run", () => {
    const t = foldThreads([
      started("t1"),
      ev("f1", ThreadFailedEvent.type, { threadId: "t1", error: "old", run: 3 }),
    ]).get("t1");
    expect(t?.state).toBe("running");
  });

  it("queues a message, and a resume drains what it took", () => {
    const threads = foldThreads([
      started("t1"),
      ev("c1", ThreadCompletedEvent.type, {
        threadId: "t1",
        answer: "done",
        stopReason: "completed",
      }),
      ev("m1", ThreadMessageSentEvent.type, { threadId: "t1", content: " more? " }, "client"),
      ev("m2", ThreadMessageSentEvent.type, { threadId: "t1", content: "from main", from: "main" }),
      ev("m3", ThreadMessageSentEvent.type, { threadId: "t1", content: "   " }),
    ]);
    const queued: ThreadView["queued"] = [
      { id: "m1", content: "more?", from: "user" },
      { id: "m2", content: "from main", from: "main" },
    ];
    expect(threads.get("t1")?.queued).toEqual(queued);

    applyThreadEvent(
      threads,
      ev("r1", ThreadResumedEvent.type, {
        threadId: "t1",
        run: 1,
        messageIds: ["m1"],
        reportsToMain: true,
      }),
    );
    const t = threads.get("t1");
    expect(t).toMatchObject({ state: "running", run: 1, mainRuns: [0, 1] });
    expect(t?.queued.map((m) => m.id)).toEqual(["m2"]);
    // What the last run ended with is dropped.
    expect(t?.answer).toBeUndefined();
    expect(t?.endedAt).toBeUndefined();
  });

  it("refuses a resume while a run is going", () => {
    const threads = foldThreads([started("t1")]);
    applyThreadEvent(
      threads,
      ev("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: [] }),
    );
    expect(threads.get("t1")?.run).toBe(0);
  });
});

const asked = (id: string, threadId: string, data: Record<string, unknown> = {}): ServerEvent =>
  ev(id, ThreadInputRequestedEvent.type, {
    threadId,
    run: 0,
    kind: "question",
    question: "Which NAS?",
    options: ["Synology", "QNAP"],
    assumption: "Synology",
    handoff: "Both fit; Synology is cheaper.",
    expiresAt: 10_000,
    messageId: "q1",
    ...data,
  });

describe("needs_input", () => {
  it("a run that asks leaves the thread waiting for the answer, not ended", () => {
    const t = foldThreads([started("t1"), asked("a1", "t1")]).get("t1")!;
    expect(t).toMatchObject({
      state: "needs_input",
      run: 0,
      input: {
        id: "a1",
        run: 0,
        kind: "question",
        question: "Which NAS?",
        options: ["Synology", "QNAP"],
        assumption: "Synology",
        messageId: "q1",
        expiresAt: 10_000,
      },
    });
    expect(isTerminal(t.state)).toBe(false);
    expect(isIdle(t.state)).toBe(true);
    expect(t.input?.answeredBy).toBeUndefined();
  });

  it("only a running run of the same number can ask", () => {
    expect(foldThreads([started("t1"), asked("a1", "t1", { run: 2 })]).get("t1")?.state).toBe(
      "running",
    );
    const done = foldThreads([
      started("t1"),
      ev("c1", ThreadCompletedEvent.type, { threadId: "t1", answer: "", stopReason: "completed" }),
      asked("a1", "t1"),
    ]).get("t1");
    expect(done?.state).toBe("completed");
  });

  it("a follow-up's fire does not answer it; the first other message does", () => {
    const threads = foldThreads([
      started("t1"),
      asked("a1", "t1"),
      ev("f1", ThreadMessageSentEvent.type, {
        threadId: "t1",
        content: "check",
        from: "schedule",
        followupId: "fu",
      }),
    ]);
    expect(threads.get("t1")?.input?.answeredBy).toBeUndefined();
    expect(canRun(threads.get("t1")!)).toBe(false);
    applyThreadEvent(
      threads,
      ev("m1", ThreadMessageSentEvent.type, { threadId: "t1", content: "QNAP" }, "client"),
    );
    applyThreadEvent(
      threads,
      ev("m2", ThreadMessageSentEvent.type, { threadId: "t1", content: "no, Synology" }, "client"),
    );
    const t = threads.get("t1")!;
    expect(t.input?.answeredBy).toBe("m1");
    expect(t.queued.find((m) => m.id === "m1")?.answers).toBe("a1");
    expect(t.queued.find((m) => m.id === "m2")?.answers).toBeUndefined();
    expect(canRun(t)).toBe(true);
  });

  it("an answer to another question does not answer this one", () => {
    const t = foldThreads([
      started("t1"),
      asked("a1", "t1"),
      ev("m1", ThreadMessageSentEvent.type, {
        threadId: "t1",
        content: "old",
        answer: { requestId: "a0", how: "button" },
      }),
    ]).get("t1")!;
    expect(t.input?.answeredBy).toBeUndefined();
  });

  it("the resume that takes the answer runs it again and drops the question", () => {
    const threads = foldThreads([
      started("t1"),
      asked("a1", "t1"),
      ev("m1", ThreadMessageSentEvent.type, {
        threadId: "t1",
        content: "QNAP",
        answer: { requestId: "a1", how: "button" },
      }),
      ev("r1", ThreadResumedEvent.type, {
        threadId: "t1",
        run: 1,
        messageIds: ["m1"],
        reportsToMain: true,
        answers: "a1",
      }),
    ]);
    const t = threads.get("t1")!;
    expect(t).toMatchObject({ state: "running", run: 1, mainRuns: [0, 1], queued: [] });
    expect(t.input).toBeUndefined();
  });

  it("a cancel while it waits ends it, and drops the question", () => {
    const t = foldThreads([
      started("t1"),
      asked("a1", "t1"),
      ev("x1", ThreadCancelledEvent.type, { threadId: "t1" }),
    ]).get("t1")!;
    expect(t.state).toBe("cancelled");
    expect(t.input).toBeUndefined();
  });

  it("an approval waits the same way, on its card", () => {
    const t = foldThreads([
      started("t1"),
      asked("a1", "t1", {
        kind: "approval",
        question: "Approve Delete file?",
        options: [],
        assumption: "",
        messageId: "card",
        actionId: "act",
      }),
    ]).get("t1")!;
    expect(t).toMatchObject({
      state: "needs_input",
      input: { kind: "approval", actionId: "act", messageId: "card" },
    });
  });
});

describe("long runs in the fold", () => {
  it("a continued resume takes the queue and renumbers the run, which goes on", () => {
    const t = foldThreads([
      started("t"),
      ev("m1", ThreadMessageSentEvent.type, { threadId: "t", content: "also this" }, "client"),
      ev("r1", ThreadResumedEvent.type, { threadId: "t", run: 1, messageIds: ["m1"], continued: true }),
    ]).get("t")!;
    expect(t).toMatchObject({ state: "running", run: 1, queued: [], mainRuns: [0] });
    // A continued resume on a thread that is not running is ignored.
    const ended = foldThreads([
      started("u"),
      ev("c", ThreadCompletedEvent.type, { threadId: "u", answer: "x", stopReason: "completed", run: 0 }),
      ev("m", ThreadMessageSentEvent.type, { threadId: "u", content: "more" }, "client"),
      ev("r", ThreadResumedEvent.type, { threadId: "u", run: 1, messageIds: ["m"], continued: true }),
    ]).get("u")!;
    expect(ended).toMatchObject({ state: "completed", run: 0 });
    expect(ended.queued).toHaveLength(1);
  });

  it("a job that ended before its run logged the wait answers the wait at once", () => {
    const t = foldThreads([
      started("t"),
      ev("res", ThreadMessageSentEvent.type, { threadId: "t", content: "job done", jobId: "j1" }),
      ev("w", ThreadJobAwaitedEvent.type, { threadId: "t", run: 0, jobId: "j1", handoff: "note" }),
    ]).get("t")!;
    expect(t.state).toBe("needs_input");
    expect(t.input).toMatchObject({ kind: "job", jobId: "j1", answeredBy: "res" });
    expect(canRun(t)).toBe(true);
  });

  it("another job's end, or a client's claim to be one, does not answer a wait", () => {
    const t = foldThreads([
      started("t"),
      ev("w", ThreadJobAwaitedEvent.type, { threadId: "t", run: 0, jobId: "j1", handoff: "" }),
      ev("other", ThreadMessageSentEvent.type, { threadId: "t", content: "j2 done", jobId: "j2" }),
    ]).get("t")!;
    expect(t.input?.answeredBy).toBeUndefined();
    expect(canRun(t)).toBe(false);
    // A client cannot post a job's end: it is the user's message, which answers.
    const u = foldThreads([
      started("u"),
      ev("w", ThreadJobAwaitedEvent.type, { threadId: "u", run: 0, jobId: "j1", handoff: "" }),
      ev("fake", ThreadMessageSentEvent.type, { threadId: "u", content: "x", jobId: "j1" }, "client"),
    ]).get("u")!;
    expect(u.queued[0]!.jobId).toBeUndefined();
    expect(u.input?.answeredBy).toBe("fake");
  });

  it("counts work from a run's start to its end, waiting not counted", () => {
    clock = 1000;
    const t = foldThreads([
      started("t"), // 1001
      ev("w", ThreadJobAwaitedEvent.type, { threadId: "t", run: 0, jobId: "j", handoff: "" }), // 1002
      ev("m", ThreadMessageSentEvent.type, { threadId: "t", content: "done", jobId: "j" }), // 1003
      ev("r", ThreadResumedEvent.type, { threadId: "t", run: 1, messageIds: ["m"], answers: "w" }), // 1004
      ev("c", ThreadCompletedEvent.type, { threadId: "t", answer: "ok", stopReason: "completed", run: 1 }), // 1005
    ]).get("t")!;
    expect(t.workMs).toBe(2);
    expect(t.runStartedAt).toBeUndefined();
  });

  it("a Continue to the work-limit question is a grant; Stop is not", () => {
    const limited = (answer: string) =>
      foldThreads([
        started("t"),
        ev("q", ThreadInputRequestedEvent.type, {
          threadId: "t",
          run: 0,
          kind: "question",
          question: "I have used my 4 hours; continue?",
          options: ["Continue", "Stop"],
          assumption: "Stop",
          handoff: "",
          expiresAt: 10_000_000,
          messageId: "card",
          limit: "work",
        }),
        ev("a", ThreadMessageSentEvent.type, {
          threadId: "t",
          content: answer,
          answer: { requestId: "q", how: "button" },
        }),
        ev("r", ThreadResumedEvent.type, { threadId: "t", run: 1, messageIds: ["a"], answers: "q" }),
      ]).get("t")!;
    expect(limited("Continue")).toMatchObject({ workGrants: 1, limitAnswer: "continue" });
    expect(limited("Stop")).toMatchObject({ workGrants: 0, limitAnswer: "stop" });
  });

  it("sums the tokens on the events that end runs; older events count as zero", () => {
    const t = foldThreads([
      started("t"),
      // A run that ended to wait for a job.
      ev("w", ThreadJobAwaitedEvent.type, {
        threadId: "t",
        run: 0,
        jobId: "j",
        handoff: "",
        tokens: { input: 100, output: 10 },
      }),
      ev("m", ThreadMessageSentEvent.type, { threadId: "t", content: "done", jobId: "j" }),
      ev("r", ThreadResumedEvent.type, { threadId: "t", run: 1, messageIds: ["m"], answers: "w" }),
      // One that asked.
      ev("q", ThreadInputRequestedEvent.type, {
        threadId: "t",
        run: 1,
        kind: "question",
        question: "Which?",
        options: [],
        assumption: "",
        handoff: "",
        expiresAt: 10_000_000,
        messageId: "card",
        tokens: { input: 200, output: 20 },
      }),
      ev("a", ThreadMessageSentEvent.type, { threadId: "t", content: "A", answer: { requestId: "q", how: "text" } }),
      ev("r2", ThreadResumedEvent.type, { threadId: "t", run: 2, messageIds: ["a"], answers: "q" }),
      // One that failed, after spending some.
      ev("f", ThreadFailedEvent.type, { threadId: "t", error: "boom", run: 2, tokens: { input: 5, output: 0 } }),
      ev("m2", ThreadMessageSentEvent.type, { threadId: "t", content: "again" }),
      ev("r3", ThreadResumedEvent.type, { threadId: "t", run: 3, messageIds: ["m2"] }),
      ev("c", ThreadCompletedEvent.type, {
        threadId: "t",
        answer: "ok",
        stopReason: "completed",
        run: 3,
        tokens: { input: 1000, output: 100 },
      }),
      // A late end of an old run counts nothing.
      ev("c2", ThreadCompletedEvent.type, {
        threadId: "t",
        answer: "late",
        stopReason: "completed",
        run: 1,
        tokens: { input: 9999, output: 9999 },
      }),
    ]).get("t")!;
    expect(t.tokens).toEqual({ input: 1305, output: 130 });
    expect(tokensUsed(t)).toBe(1435);

    // A log from before tokens: every end without them, the total zero.
    const old = foldThreads([
      started("o"),
      ev("c", ThreadCompletedEvent.type, { threadId: "o", answer: "ok", stopReason: "completed" }),
    ]).get("o")!;
    expect(old.tokens).toEqual({ input: 0, output: 0 });
    expect(old.tokenGrants).toBe(0);
    // Junk counts as zero too.
    const junk = foldThreads([
      started("j"),
      ev("c", ThreadCompletedEvent.type, {
        threadId: "j",
        answer: "ok",
        stopReason: "completed",
        tokens: { input: "12", output: -4 },
      }),
    ]).get("j")!;
    expect(junk.tokens).toEqual({ input: 0, output: 0 });
  });

  it("a Continue to the token-limit question grants tokens, not work time", () => {
    const limited = (answer: string) =>
      foldThreads([
        started("t"),
        ev("q", ThreadInputRequestedEvent.type, {
          threadId: "t",
          run: 0,
          kind: "question",
          question: "I have used my token budget (2,000,000 tokens); continue?",
          options: ["Continue", "Stop"],
          assumption: "Stop",
          handoff: "",
          expiresAt: 10_000_000,
          messageId: "card",
          limit: "tokens",
          tokens: { input: 1_900_000, output: 100_000 },
        }),
        ev("a", ThreadMessageSentEvent.type, {
          threadId: "t",
          content: answer,
          answer: { requestId: "q", how: "button" },
        }),
        ev("r", ThreadResumedEvent.type, { threadId: "t", run: 1, messageIds: ["a"], answers: "q" }),
      ]).get("t")!;
    expect(limited("Continue")).toMatchObject({
      tokenGrants: 1,
      workGrants: 0,
      limitAnswer: "continue",
      limitHit: "tokens",
    });
    expect(limited("Stop")).toMatchObject({ tokenGrants: 0, limitAnswer: "stop", limitHit: "tokens" });
    expect(tokensUsed(limited("Stop"))).toBe(2_000_000);
  });
});
