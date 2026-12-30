import { describe, expect, it } from "vitest";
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
import type { ServerEvent } from "../events/events.service";
import {
  applyThreadEvent,
  foldThreads,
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

  it("calls terminal exactly what is neither running nor waiting", () => {
    for (const state of THREAD_STATES) {
      expect(isTerminal(state), state).toBe(state !== "running" && state !== "waiting");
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
