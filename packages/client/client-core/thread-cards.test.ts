import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyThreadEvent,
  interleaveThreadCards,
  markCancelling,
  pruneThreadCards,
  threadCardLine,
  threadCardMeta,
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
  assert.equal(cards.length, 1);
  assert.equal(
    threadCardLine(cards[0]!),
    "🧵 Compare NAS options · 1 step · find_skills",
  );
});

test("a thread that ended stays, saying how it ended", () => {
  for (const [type, meta] of [
    ["ThreadCompletedEvent", "✓ done · 0 steps"],
    ["ThreadFailedEvent", "✗ failed"],
    ["ThreadCancelledEvent", "stopped"],
    ["ThreadInterruptedEvent", "interrupted"],
  ] as const) {
    const cards = fold([started, wire("e", type, { threadId: "t1" })]);
    assert.equal(cards.length, 1, type);
    assert.equal(threadCardMeta(cards[0]!), meta, type);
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

test("cancelling shows at once, before the server confirms", () => {
  const cards = markCancelling(fold([started]), "t1");
  assert.equal(cards[0]!.state, "cancelling");
  assert.equal(threadCardMeta(cards[0]!), "stopping…");
});

test("a replayed start doesn't duplicate the card", () => {
  assert.equal(fold([started, started]).length, 1);
});

test("a step sent again counts once", () => {
  const step = (index: number) =>
    wire(`s${index}`, "ThreadStepEvent", {
      threadId: "t1",
      index,
      toolCalls: [],
    });
  const cards = fold([started, step(0), step(1), step(0), step(1)]);
  assert.equal(cards[0]!.steps, 2);
  assert.equal(cards[0]!.stepLines.length, 2);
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

const card = (id: string, startedAt: number): ThreadCard => ({
  ...fold([wire(id, "ThreadStartedEvent", { title: id })])[0]!,
  startedAt,
});
const at = (ms: number) => ({ createdAt: new Date(ms).toISOString() });
const shape = (
  messages: ReadonlyArray<{ createdAt: string }>,
  cards: ReadonlyArray<ThreadCard>,
  hasOlder = false,
) =>
  interleaveThreadCards(messages, cards, hasOlder).map((e) =>
    e.kind === "thread" ? e.card.id : Date.parse(e.message.createdAt),
  );

test("cards sit among the messages by their start time", () => {
  assert.deepEqual(
    shape(
      [at(10), at(20), at(30)],
      [card("late", 40), card("mid", 15), card("tie", 20), card("old", 5)],
    ),
    ["old", 10, "mid", 20, "tie", 30, "late"],
  );
});

test("a card older than the shown messages waits for them to load", () => {
  const cards = [card("old", 5), card("mid", 15)];
  assert.deepEqual(shape([at(10), at(20)], cards, true), [10, "mid", 20]);
  assert.deepEqual(shape([], cards), ["old", "mid"]);
});

test("pruning drops the oldest finished cards, never a running one", () => {
  const cards = fold([
    started,
    ...Array.from({ length: 202 }, (_, i) => [
      wire(`f${i}`, "ThreadStartedEvent", { title: `f${i}` }),
      wire(`e${i}`, "ThreadCompletedEvent", { threadId: `f${i}` }),
    ]).flat(),
  ]);
  const kept = pruneThreadCards(cards);
  assert.equal(kept.length, 201);
  assert.deepEqual(
    kept.slice(0, 2).map((c) => c.id),
    ["t1", "f2"],
  );
});
