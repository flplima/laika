import { test } from "node:test";
import assert from "node:assert/strict";

import { Schema } from "effect";

import { ThreadCardSchema } from "./services/chat-data.schema";
import {
  addPendingThreadMessage,
  applyThreadEvent,
  interleaveThreadCards,
  lastPendingThreadMessage,
  markCancelling,
  MAX_CONVERSATION_ENTRIES,
  MAX_CONVERSATIONS,
  MAX_TOOL_TEXT_CHARS,
  nameThreadCards,
  pruneThreadCards,
  threadCardLine,
  threadCardMeta,
  threadSheetEntries,
  type ThreadCard,
  type ThreadEntry,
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
    "🧵 #compare-nas-options Compare NAS options · 1 step · find_skills",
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
  assert.equal(cards[0]!.conversation!.entries.length, 2);
});

const briefed = wire("t1", "ThreadStartedEvent", {
  title: "Compare NAS options",
  goal: "Compare NAS options",
  context: "Budget 500",
});
const step0 = wire("s0", "ThreadStepEvent", {
  threadId: "t1",
  index: 0,
  assistantText: "Looking **now**",
  toolCalls: [
    { name: "load_skill", args: { name: "nas" }, result: "ok" },
    { name: "run_script", args: {}, error: "exit 1" },
  ],
});
const done0 = wire("c0", "ThreadCompletedEvent", {
  threadId: "t1",
  answer: "The DS224+.",
  stopReason: "completed",
});
const sent = (id: string, content: string) =>
  wire(id, "ThreadMessageSentEvent", { threadId: "t1", content });
const resumed = (id: string, run: number, messageIds: string[]) =>
  wire(id, "ThreadResumedEvent", { threadId: "t1", run, messageIds });
const done = (id: string, run: number, answer: string) =>
  wire(id, "ThreadCompletedEvent", {
    threadId: "t1",
    answer,
    stopReason: "completed",
    run,
  });
const sheet = (cards: ReadonlyArray<ThreadCard>) =>
  threadSheetEntries(cards[0]!).map((e) =>
    e.kind === "message"
      ? `${e.status}:${e.text}`
      : e.kind === "step"
        ? `step:${e.toolCalls.map((c) => c.name).join(",")}`
        : `${e.kind}:${"text" in e ? e.text : ""}`,
  );

test("the sheet reads the brief, the steps and the answer", () => {
  const cards = fold([briefed, step0, done0]);
  assert.deepEqual(sheet(cards), [
    "brief:Compare NAS options\n\nContext: Budget 500",
    "step:load_skill,run_script",
    "answer:The DS224+.",
  ]);
  const [call, failed] = (
    cards[0]!.conversation!.entries[0] as Extract<ThreadEntry, { kind: "step" }>
  ).toolCalls;
  assert.deepEqual(call, {
    name: "load_skill",
    args: '{"name":"nas"}',
    result: "ok",
    error: null,
  });
  assert.equal(failed!.error, "exit 1");
});

test("tool args and results are clipped", () => {
  const long = "x".repeat(MAX_TOOL_TEXT_CHARS * 3);
  const cards = fold([
    briefed,
    wire("s0", "ThreadStepEvent", {
      threadId: "t1",
      index: 0,
      toolCalls: [{ name: "read", args: { long }, result: long }],
    }),
  ]);
  const call = (
    cards[0]!.conversation!.entries[0] as Extract<ThreadEntry, { kind: "step" }>
  ).toolCalls[0]!;
  assert.equal(call.args.length, MAX_TOOL_TEXT_CHARS + 1);
  assert.equal(call.result!.length, MAX_TOOL_TEXT_CHARS + 1);
});

test("a follow-up to an ended thread resumes it: running again, then done", () => {
  const ended = fold([briefed, step0, done0]);
  const resumedCards = [sent("m1", "and prices?"), resumed("r1", 1, ["m1"])]
    .reduce(applyThreadEvent, ended);
  assert.equal(resumedCards[0]!.state, "running");
  assert.equal(resumedCards[0]!.run, 1);
  const cards = [
    wire("s1", "ThreadStepEvent", { threadId: "t1", index: 1, toolCalls: [] }),
    done("c1", 1, "About 300."),
  ].reduce(applyThreadEvent, resumedCards);
  assert.equal(cards[0]!.state, "completed");
  assert.equal(threadCardMeta(cards[0]!), "✓ done · 2 steps · 1 reply");
  assert.deepEqual(sheet(cards).slice(2), [
    "answer:The DS224+.",
    "taken:and prices?",
    "step:",
    "answer:About 300.",
  ]);
});

test("a message sent while running waits, queued, and lands where its run starts", () => {
  const queued = fold([briefed, sent("m1", "and prices?"), step0]);
  assert.equal(queued[0]!.state, "running");
  assert.deepEqual(sheet(queued).slice(1), [
    "step:load_skill,run_script",
    "queued:and prices?",
  ]);
  const cards = [done0, resumed("r1", 1, ["m1"])].reduce(
    applyThreadEvent,
    queued,
  );
  assert.deepEqual(sheet(cards).slice(1), [
    "step:load_skill,run_script",
    "answer:The DS224+.",
    "taken:and prices?",
  ]);
});

test("several queued messages are placed in the order the resume took them", () => {
  const cards = fold([
    briefed,
    sent("m2", "second"),
    sent("m1", "first"),
    done0,
    resumed("r1", 1, ["m1", "m2"]),
  ]);
  assert.deepEqual(sheet(cards).slice(2), ["taken:first", "taken:second"]);
});

test("a message just sent is pending until the server sends it back", () => {
  const pending = addPendingThreadMessage(
    fold([briefed, done0]),
    "t1",
    "m1",
    "and prices?",
  );
  assert.deepEqual(sheet(pending).at(-1), "pending:and prices?");
  assert.deepEqual(lastPendingThreadMessage(pending, "t1"), {
    id: "m1",
    content: "and prices?",
  });
  const echoed = applyThreadEvent(pending, sent("m1", "and prices?"));
  assert.deepEqual(sheet(echoed).at(-1), "queued:and prices?");
  assert.equal(echoed[0]!.replies, 1);
  assert.equal(lastPendingThreadMessage(echoed, "t1"), null);
});

test("a replay of the whole log changes nothing", () => {
  const log = [
    briefed,
    step0,
    done0,
    sent("m1", "and prices?"),
    resumed("r1", 1, ["m1"]),
    wire("s1", "ThreadStepEvent", { threadId: "t1", index: 1, toolCalls: [] }),
    done("c1", 1, "About 300."),
  ];
  const once = fold(log);
  const twice = log.reduce(applyThreadEvent, once);
  assert.deepEqual(twice, once);
  assert.equal(twice[0]!.state, "completed");
  // The end of run 0, sent again during run 2, doesn't end run 2.
  const running = [sent("m2", "more"), resumed("r2", 2, ["m2"]), done0].reduce(
    applyThreadEvent,
    once,
  );
  assert.equal(running[0]!.state, "running");
});

test("a resume that arrives before its message still places it", () => {
  const cards = fold([
    briefed,
    done0,
    resumed("r1", 1, ["m1"]),
    sent("m1", "and prices?"),
  ]);
  assert.deepEqual(sheet(cards).at(-1), "taken:and prices?");
});

test("blank messages and unknown threads are ignored", () => {
  const cards = fold([briefed, sent("m1", "   ")]);
  assert.equal(cards[0]!.replies, 0);
  assert.deepEqual(
    applyThreadEvent(cards, {
      ...sent("m2", "hi"),
      data: { threadId: "nope", content: "hi" },
    }),
    cards,
  );
});

test("a failed run, a stop and an interruption show in the sheet", () => {
  assert.deepEqual(
    sheet(
      fold([briefed, wire("f", "ThreadFailedEvent", { threadId: "t1", error: "429" })]),
    ).at(-1),
    "answer:✗ failed: 429",
  );
  assert.deepEqual(
    sheet(fold([briefed, wire("x", "ThreadCancelledEvent", { threadId: "t1" })])).at(-1),
    "ended:stopped",
  );
});

test("a card stored before the sheet existed still decodes, and still folds", () => {
  const stored = JSON.stringify([
    {
      id: "t1",
      title: "Old one",
      state: "completed",
      steps: 3,
      progress: null,
      stepLines: ["1. find_skills ✓"],
      startedAt: 1,
    },
  ]);
  const decoded = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Array(ThreadCardSchema)),
  )(stored);
  assert.equal(decoded[0]!.conversation, undefined);
  const card0 = decoded[0]! as ThreadCard;
  assert.deepEqual(threadSheetEntries(card0), []);
  const cards = [sent("m1", "again?"), resumed("r1", 1, ["m1"])].reduce(
    applyThreadEvent,
    [card0] as ReadonlyArray<ThreadCard>,
  );
  assert.equal(cards[0]!.state, "running");
  assert.deepEqual(sheet(cards), ["taken:again?"]);
});

test("the conversation is capped per card, and only the newest cards keep one", () => {
  const steps = Array.from({ length: MAX_CONVERSATION_ENTRIES + 10 }, (_, i) =>
    wire(`s${i}`, "ThreadStepEvent", { threadId: "t1", index: i, toolCalls: [] }),
  );
  const capped = fold([briefed, ...steps]);
  assert.equal(capped[0]!.conversation!.entries.length, MAX_CONVERSATION_ENTRIES);
  assert.equal(capped[0]!.steps, MAX_CONVERSATION_ENTRIES + 10);
  const many = fold(
    Array.from({ length: MAX_CONVERSATIONS + 5 }, (_, i) => ({
      ...wire(`c${i}`, "ThreadStartedEvent", { title: `c${i}`, goal: "g" }),
      timestamp: i,
    })),
  );
  const pruned = pruneThreadCards(many);
  assert.equal(pruned.length, MAX_CONVERSATIONS + 5);
  assert.equal(pruned.filter((c) => c.conversation).length, MAX_CONVERSATIONS);
  assert.equal(pruned[0]!.conversation, undefined);
  assert.ok(pruned.at(-1)!.conversation);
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

// ── Names, descriptions and hand-offs ─────────────────────────────────────

const start = (id: string, data: Record<string, unknown>): ThreadWireEvent =>
  wire(id, "ThreadStartedEvent", data);

test("a card takes its start's name and description", () => {
  const [card] = fold([
    start("a", {
      title: "Compare NAS options",
      name: "nas",
      description: "Which NAS to buy",
    }),
  ]);
  assert.equal(card!.name, "nas");
  assert.equal(card!.derivedName, undefined);
  assert.equal(card!.description, "Which NAS to buy");
});

test("legacy threads are named from their titles, in log order, as the server does", () => {
  const cards = fold([
    start("a", { title: "Trip plan" }),
    start("b", { title: "Trip plan" }),
    start("c", {}),
    start("d", { title: "Trip plan", name: "trip-plan-3" }),
    start("e", { title: "Trip plan" }),
  ]);
  assert.deepEqual(
    cards.map((c) => c.name),
    ["trip-plan", "trip-plan-2", "thread", "trip-plan-3", "trip-plan-4"],
  );
});

test("a made-up name gives way to a thread that was given it, and pruning renames nothing", () => {
  const cards = fold([
    start("a", { title: "Trip plan" }),
    start("b", { title: "Other", name: "trip-plan" }),
  ]);
  assert.deepEqual(
    cards.map((c) => c.name),
    ["trip-plan-2", "trip-plan"],
  );
  const two = fold([
    start("a", { title: "Trip" }),
    start("b", { title: "Trip" }),
  ]);
  const kept = nameThreadCards(two.slice(1));
  assert.equal(kept[0]!.name, "trip-2");
});

test("cards stored before names decode, and get named", () => {
  const stored = {
    id: "a",
    title: "Trip plan",
    state: "completed",
    steps: 1,
    progress: null,
    startedAt: 1,
  };
  const card = Schema.decodeUnknownSync(ThreadCardSchema)(stored);
  assert.equal(card.name, undefined);
  const named = nameThreadCards([card as ThreadCard]);
  assert.equal(named[0]!.name, "trip-plan");
  assert.deepEqual(
    Schema.decodeUnknownSync(ThreadCardSchema)(named[0]),
    named[0],
  );
});

test("a described event updates the description; an older one doesn't", () => {
  const described = (id: string, timestamp: number, description: string) => ({
    ...wire(id, "ThreadDescribedEvent", { threadId: "t1", description }),
    timestamp,
  });
  const cards = fold([
    started,
    described("d2", 20, "Backups too"),
    described("d1", 10, "Only the NAS"),
    described("d3", 30, "  "),
  ]);
  assert.equal(cards[0]!.description, "Backups too");
  assert.equal(applyThreadEvent(cards, described("d2", 20, "Backups too")), cards);
});

test("Laika's hand-off is marked, and is not counted as a reply", () => {
  const [card] = fold([
    started,
    wire("m1", "ThreadMessageSentEvent", {
      threadId: "t1",
      content: "check backups",
      from: "main",
    }),
    wire("m2", "ThreadMessageSentEvent", {
      threadId: "t1",
      content: "and noise?",
      from: "user",
    }),
  ]);
  assert.equal(card!.replies, 1);
  assert.deepEqual(
    threadSheetEntries(card!).flatMap((e) =>
      e.kind === "message" ? [[e.text, e.from]] : [],
    ),
    [
      ["check backups", "main"],
      ["and noise?", undefined],
    ],
  );
  assert.deepEqual(
    Schema.decodeUnknownSync(ThreadCardSchema)(card),
    card,
  );
});
