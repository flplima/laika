import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyThreadEvent,
  markCancelling,
  threadCardLine,
  visibleThreadCards,
  type ThreadCard,
  type ThreadWireEvent,
} from "./thread-cards";

const wire = (
  eventId: string,
  eventType: string,
  data: unknown,
): ThreadWireEvent => ({ eventId, eventType, timestamp: 1, data });

const started = wire("t1", "ThreadStartedEvent", { title: "Compare NAS options" });

const fold = (events: ThreadWireEvent[]): ReadonlyArray<ThreadCard> =>
  events.reduce<ReadonlyArray<ThreadCard>>(applyThreadEvent, []);

test("a started thread shows, and its steps count up", () => {
  const cards = fold([
    started,
    wire("s1", "ThreadStepEvent", {
      threadId: "t1",
      index: 0,
      toolCalls: [{ name: "find_skills", args: {} }],
    }),
  ]);
  assert.equal(visibleThreadCards(cards).length, 1);
  assert.equal(
    threadCardLine(cards[0]!),
    "🧵 Compare NAS options · 1 step · find_skills",
  );
});

test("a thread that ended is hidden", () => {
  for (const type of [
    "ThreadCompletedEvent",
    "ThreadFailedEvent",
    "ThreadCancelledEvent",
    "ThreadInterruptedEvent",
  ]) {
    const cards = fold([started, wire("e", type, { threadId: "t1" })]);
    assert.equal(visibleThreadCards(cards).length, 0, type);
  }
});

test("an end is final: a late step doesn't reopen it", () => {
  const cards = fold([
    started,
    wire("c", "ThreadCompletedEvent", { threadId: "t1" }),
    wire("x", "ThreadCancelRequestedEvent", { threadId: "t1" }),
  ]);
  assert.equal(cards[0]!.state, "completed");
});

test("cancelling shows at once and stays visible until the server confirms", () => {
  const cards = markCancelling(fold([started]), "t1");
  assert.equal(cards[0]!.state, "cancelling");
  assert.equal(visibleThreadCards(cards).length, 1);
  assert.match(threadCardLine(cards[0]!), /stopping/);
});

test("a replayed start doesn't duplicate the card", () => {
  assert.equal(fold([started, started]).length, 1);
});

test("each step becomes a line for the expanded card", () => {
  const cards = fold([
    started,
    wire("s1", "ThreadStepEvent", {
      threadId: "t1",
      index: 0,
      toolCalls: [
        { name: "load_skill", args: {} },
        { name: "run_script", args: {}, error: "exit 1" },
      ],
    }),
    wire("s2", "ThreadStepEvent", {
      threadId: "t1",
      index: 1,
      assistantText: "Comparing   the two",
      toolCalls: [],
    }),
  ]);
  assert.deepEqual(cards[0]!.stepLines, [
    "1. load_skill ✓, run_script ✗",
    "2. Comparing the two",
  ]);
});
