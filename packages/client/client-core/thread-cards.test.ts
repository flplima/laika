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
  markFollowupCancelling,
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
import {
  clockTime,
  durationText,
  followupEndedLine,
  followupLine,
  nextFollowupAt,
  MAX_ENDED_FOLLOWUPS,
} from "./thread-followups";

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

// ── Follow-ups ──────────────────────────────────────────────────────────

const MIN = 60_000;
/** A local wall-clock time, so the lines read the same in any time zone. */
const clock = (h: number, m: number) => new Date(2026, 0, 5, h, m).getTime();

const stamped = (
  timestamp: number,
  event: ThreadWireEvent,
): ThreadWireEvent => ({ ...event, timestamp });

const scheduled = (id: string, data: Record<string, unknown> = {}) =>
  wire(id, "ThreadFollowupScheduledEvent", {
    threadId: "t1",
    message: "Check the build",
    at: clock(23, 5),
    quiet: true,
    by: "thread",
    ...data,
  });
const every5 = scheduled("f1", { everyMs: 5 * MIN, until: clock(23, 30) });
const fired = (
  id: string,
  n: number,
  scheduledAt: number,
  lateMs?: number,
) =>
  stamped(
    scheduledAt + (lateMs ?? 0),
    wire(id, "ThreadFollowupFiredEvent", {
      followupId: "f1",
      threadId: "t1",
      n,
      scheduledAt,
      ...(lateMs ? { lateMs } : {}),
    }),
  );
const checkSent = (id: string, firedId: string) =>
  wire(id, "ThreadMessageSentEvent", {
    threadId: "t1",
    content: "Check the build",
    from: "schedule",
    messageId: firedId,
  });
const cancelled = (id: string, by: string, followupId = "f1") =>
  wire(id, "ThreadFollowupCancelledEvent", {
    followupId,
    threadId: "t1",
    by,
  });

test("a scheduled follow-up shows on the card and in its row", () => {
  const cards = fold([started, done0, every5]);
  const f = cards[0]!.followups![0]!;
  assert.deepEqual(f, {
    id: "f1",
    message: "Check the build",
    at: clock(23, 5),
    everyMs: 5 * MIN,
    until: clock(23, 30),
    quiet: true,
    fired: 0,
  });
  assert.equal(nextFollowupAt(f), clock(23, 5));
  assert.equal(
    followupLine(f),
    "⏰ every 5 min until 23:30 · next 23:05",
  );
  assert.equal(
    threadCardMeta(cards[0]!),
    "✓ done · 0 steps · ⏰ every 5 min",
  );
});

test("a one-off shows its time, and stops showing once it fired", () => {
  const once = scheduled("f1", { at: clock(23, 20) });
  const before = fold([started, once]);
  assert.equal(followupLine(before[0]!.followups![0]!), "⏰ at 23:20");
  assert.match(threadCardMeta(before[0]!), /⏰ 23:20$/);
  const after = fold([started, once, fired("x1", 1, clock(23, 20))]);
  assert.doesNotMatch(threadCardMeta(after[0]!), /⏰/);
  assert.equal(followupEndedLine(after[0]!), null);
});

test("the badge names the follow-up due soonest, and counts the others", () => {
  const cards = fold([
    started,
    every5,
    scheduled("f2", { at: clock(23, 1) }),
  ]);
  assert.match(threadCardMeta(cards[0]!), /⏰ 23:01 \+1$/);
});

test("fires count up and move the next one, skipping what was slept through", () => {
  const cards = fold([
    started,
    every5,
    fired("x1", 1, clock(23, 5)),
    fired("x2", 2, clock(23, 10), 7 * MIN),
    // An older one, sent again, moves nothing back.
    fired("x1", 1, clock(23, 5)),
  ]);
  const f = cards[0]!.followups![0]!;
  assert.equal(f.fired, 2);
  assert.equal(nextFollowupAt(f), clock(23, 20));
  assert.equal(
    followupLine(f),
    "⏰ every 5 min until 23:30 · next 23:20 · 2 checks",
  );
  assert.equal(cards[0]!.fires!.length, 2);
});

test("nothing is next past `until` or after the last of `maxRuns`", () => {
  const last = fold([started, every5, fired("x6", 6, clock(23, 30))]);
  assert.equal(nextFollowupAt(last[0]!.followups![0]!), null);
  const runs = fold([
    started,
    scheduled("f1", { everyMs: 5 * MIN, maxRuns: 2 }),
    fired("x2", 2, clock(23, 10)),
  ]);
  const f = runs[0]!.followups![0]!;
  assert.equal(nextFollowupAt(f), null);
  assert.equal(followupLine(f), "⏰ every 5 min · 2 of 2 checks");
});

test("cancelling shows until the cancelled event, then one muted line", () => {
  const live = fold([started, every5]);
  const pressed = markFollowupCancelling(live, "f1");
  assert.match(followupLine(pressed[0]!.followups![0]!), /cancelling…$/);
  // Another client's ✕ arrives with the follow-up's id only.
  const requested = applyThreadEvent(
    live,
    wire("q", "ThreadFollowupCancelRequestedEvent", { followupId: "f1" }),
  );
  assert.equal(requested[0]!.followups![0]!.cancelling, true);
  for (const [by, line] of [
    ["user", "⏰ ended (cancelled by you)"],
    ["until", "⏰ ended (until)"],
    ["cap", "⏰ ended (cap)"],
  ] as const) {
    const cards = applyThreadEvent(pressed, cancelled("c", by));
    assert.equal(cards[0]!.followups![0]!.endedBy, by);
    assert.equal(followupEndedLine(cards[0]!), line);
    assert.doesNotMatch(threadCardMeta(cards[0]!), /⏰/);
  }
  assert.equal(followupEndedLine(live[0]!), null);
});

test("a follow-up's message is a check line, not a reply from the user", () => {
  const events = [
    started,
    every5,
    done0,
    fired("x3", 3, clock(23, 15), 12 * MIN),
    checkSent("m1", "x3"),
  ];
  const queued = fold(events);
  assert.equal(queued[0]!.replies, 0);
  assert.deepEqual(threadSheetEntries(queued[0]!).at(-1), {
    kind: "check",
    id: "m1",
    text: "⏰ check 3 · 23:15 · late 12 min",
    status: "queued",
  });
  const ran = fold([...events, resumed("r1", 1, ["m1"]), done("c1", 1, "ok")]);
  assert.deepEqual(
    threadSheetEntries(ran[0]!).map((e) => e.kind),
    ["answer", "check", "answer"],
  );
  // A message that arrives before its fire is headed once the fire does.
  const reordered = fold([started, every5, checkSent("m1", "x1")]);
  const late = applyThreadEvent(reordered, fired("x1", 1, clock(23, 5)));
  const check = threadSheetEntries(late[0]!).at(-1)!;
  assert.equal(check.kind === "check" && check.text, "⏰ check 1 · 23:05");
});

test("a replay of a thread with follow-ups changes nothing", () => {
  const events = [
    started,
    every5,
    scheduled("f2"),
    cancelled("c2", "main", "f2"),
    fired("x1", 1, clock(23, 5)),
    checkSent("m1", "x1"),
    resumed("r1", 1, ["m1"]),
    done("c1", 1, "ok"),
    cancelled("c1f", "until"),
  ];
  const once = fold(events);
  assert.deepEqual(events.reduce(applyThreadEvent, once), once);
});

test("a stored card keeps its follow-ups; a card from before them decodes", () => {
  const cards = fold([
    started,
    every5,
    fired("x1", 1, clock(23, 5), MIN),
    checkSent("m1", "x1"),
    scheduled("f2"),
    cancelled("c2", "cap", "f2"),
  ]);
  const codec = Schema.fromJsonString(Schema.Array(ThreadCardSchema));
  const stored = Schema.encodeSync(codec)(cards);
  assert.deepEqual(Schema.decodeUnknownSync(codec)(stored), cards);
  const old = Schema.decodeUnknownSync(codec)(
    JSON.stringify([
      {
        id: "t1",
        title: "Old one",
        state: "completed",
        steps: 0,
        progress: null,
        startedAt: 1,
      },
    ]),
  )[0] as ThreadCard;
  assert.equal(old.followups, undefined);
  assert.equal(
    applyThreadEvent([old], every5)[0]!.followups!.length,
    1,
  );
});

test("ended follow-ups are capped, and a card with an active one is never pruned", () => {
  const many = fold([
    started,
    ...Array.from({ length: MAX_ENDED_FOLLOWUPS + 5 }, (_, i) => [
      scheduled(`e${i}`),
      cancelled(`ec${i}`, "user", `e${i}`),
    ]).flat(),
    every5,
  ]);
  assert.equal(many[0]!.followups!.length, MAX_ENDED_FOLLOWUPS + 1);
  const finished = fold([started, done0, every5]);
  assert.equal(pruneThreadCards(finished, 0).length, 1);
  assert.equal(
    pruneThreadCards(applyThreadEvent(finished, cancelled("c", "user")), 0)
      .length,
    0,
  );
});

test("times read in the device's 24 h clock, intervals in the largest units", () => {
  assert.equal(clockTime(clock(0, 7)), "00:07");
  assert.equal(durationText(90_000), "1 min 30 s");
  assert.equal(durationText(90 * MIN), "1 h 30 min");
  assert.equal(durationText(1440 * MIN), "1 d");
});

// ── A thread started for later ────────────────────────────────────────────

const startedLater = wire("t1", "ThreadStartedEvent", {
  title: "Watch the build",
  name: "build-watch",
  deferred: true,
});

test("a thread started for later waits, saying when it is due", () => {
  const bare = fold([startedLater]);
  assert.equal(bare[0]!.state, "waiting");
  assert.equal(threadCardMeta(bare[0]!), "⏰ waiting");
  const due = fold([startedLater, scheduled("f1", { at: clock(23, 20) })]);
  assert.equal(threadCardMeta(due[0]!), "⏰ waiting · 23:20");
  assert.equal(
    threadCardLine(due[0]!),
    "🧵 #build-watch Watch the build · ⏰ waiting · 23:20",
  );
  // Never marked cancelling (no ✕), never pruned as finished.
  assert.equal(markCancelling(due, "t1")[0]!.state, "waiting");
  assert.equal(pruneThreadCards(bare, 0).length, 1);
  // A stored waiting card decodes.
  assert.equal(
    Schema.decodeUnknownSync(ThreadCardSchema)(JSON.parse(JSON.stringify(due[0])))
      .state,
    "waiting",
  );
});

test("its first run is run 0: the fire wakes it, then it ends as usual", () => {
  const events = [
    startedLater,
    scheduled("f1", { at: clock(23, 20), quiet: false }),
    fired("x1", 1, clock(23, 20)),
    checkSent("m1", "x1"),
    wire("r0", "ThreadResumedEvent", { threadId: "t1", run: 0, messageIds: ["m1"] }),
  ];
  const running = fold(events);
  assert.equal(running[0]!.state, "running");
  assert.equal(running[0]!.run, 0);
  const done = fold([
    ...events,
    wire("c0", "ThreadCompletedEvent", { threadId: "t1", answer: "green", run: 0 }),
  ]);
  assert.equal(done[0]!.state, "completed");
  // A replay of the run-0 resume doesn't reopen it.
  assert.equal(
    applyThreadEvent(done, events[events.length - 1]!)[0]!.state,
    "completed",
  );
});

test("a cancelled waiting thread says it never ran", () => {
  const cards = fold([
    startedLater,
    wire("x", "ThreadCancelledEvent", { threadId: "t1" }),
  ]);
  assert.equal(cards[0]!.state, "cancelled");
  assert.equal(threadCardMeta(cards[0]!), "stopped");
  assert.deepEqual(
    cards[0]!.conversation!.entries.map((e) => e.kind === "ended" && e.text),
    ["cancelled before it ran"],
  );
});

// ── A voice call's thread ──────────────────────────────────────────────────

test("a call's thread folds its kind and call, and stays out of the transcript", () => {
  const cards = fold([
    wire("c1", "ThreadStartedEvent", {
      title: "English talk",
      name: "english-talk",
      kind: "call",
      callId: "call-1",
    }),
    wire("t2", "ThreadStartedEvent", { title: "Other" }),
  ]);
  assert.deepEqual(
    cards.map((c) => [c.id, c.name, c.kind, c.callId]),
    [
      ["c1", "english-talk", "call", "call-1"],
      ["t2", "other", undefined, undefined],
    ],
  );
  const placed = [{ ...cards[0]!, startedAt: 5 }, { ...cards[1]!, startedAt: 15 }];
  assert.deepEqual(shape([at(10), at(20)], placed), [10, "t2", 20]);
});

test("a stored call card round-trips, and one from before calls still decodes", () => {
  const [call] = fold([
    wire("c1", "ThreadStartedEvent", { title: "Talk", kind: "call", callId: "call-1" }),
  ]);
  const codec = Schema.fromJsonString(Schema.Array(ThreadCardSchema));
  const back = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)([call!]));
  assert.equal(back[0]!.kind, "call");
  assert.equal(back[0]!.callId, "call-1");
  const old = Schema.decodeUnknownSync(ThreadCardSchema)({
    id: "t1",
    title: "Old",
    state: "completed",
    steps: 2,
    progress: null,
    startedAt: 1,
  });
  assert.equal(old.kind, undefined);
});

// ── A thread that waits for the user (`needs_input`) ─────────────────────

const askedUser = (id: string, run: number, extra: Record<string, unknown> = {}) =>
  wire(id, "ThreadInputRequestedEvent", {
    threadId: "t1",
    run,
    kind: "question",
    question: "Which dates?",
    options: ["This week", "Next week"],
    assumption: "this week",
    handoff: "",
    expiresAt: 5_000,
    messageId: "q1",
    ...extra,
  });

test("a run that asks the user leaves the card waiting for the answer", () => {
  const [card] = fold([started, askedUser("r1", 0)]);
  assert.equal(card!.state, "needs_input");
  assert.equal(threadCardMeta(card!), "❓ needs your answer");
  assert.deepEqual(card!.question, {
    requestId: "r1",
    messageId: "q1",
    ask: "question",
    text: "Which dates?",
    expiresAt: 5_000,
  });
  assert.deepEqual(threadSheetEntries(card!).at(-1), {
    kind: "question",
    id: "r1",
    run: 0,
    ask: "question",
    text: "Which dates?",
    options: ["This week", "Next week"],
  });
});

test("a question applies only to the running card's own run, once", () => {
  // Another run's question, an ended thread's, a repeat: nothing changes.
  const asked = fold([started, askedUser("r1", 0)]);
  assert.equal(applyThreadEvent(asked, askedUser("r1", 0)), asked);
  const old = fold([started]);
  assert.equal(applyThreadEvent(old, askedUser("r2", 3)), old);
  const ended = fold([started, wire("c", "ThreadCompletedEvent", { threadId: "t1" })]);
  assert.equal(applyThreadEvent(ended, askedUser("r3", 0)), ended);
});

test("the answer's resume runs it again, and the question is over", () => {
  const cards = fold([
    started,
    askedUser("r1", 0),
    wire("a1", "ThreadMessageSentEvent", {
      threadId: "t1",
      content: "Next week",
      answer: { requestId: "r1", how: "button" },
    }),
    wire("u1", "ThreadResumedEvent", { threadId: "t1", run: 1, messageIds: ["a1"], answers: "r1" }),
  ]);
  const card = cards[0]!;
  assert.equal(card.state, "running");
  assert.equal(card.run, 1);
  assert.equal("question" in card, false);
  assert.deepEqual(
    threadSheetEntries(card).map((e) => e.kind),
    ["question", "message"],
  );
});

test("✕ still cancels a waiting thread; a restart does not interrupt it", () => {
  const asked = fold([started, askedUser("r1", 0)]);
  assert.equal(
    applyThreadEvent(asked, wire("i", "ThreadInterruptedEvent", { threadId: "t1" })),
    asked,
  );
  const local = markCancelling(asked, "t1")[0]!;
  assert.equal(local.state, "cancelling");
  assert.equal(local.question, undefined);
  const [cancelled] = fold([
    started,
    askedUser("r1", 0),
    wire("x", "ThreadCancelledEvent", { threadId: "t1" }),
  ]);
  assert.equal(cancelled!.state, "cancelled");
  assert.equal(cancelled!.question, undefined);
  assert.deepEqual(
    threadSheetEntries(cancelled!).at(-1),
    { kind: "ended", id: "x", text: "stopped while waiting for an answer" },
  );
  const [requested] = fold([
    started,
    askedUser("r1", 0),
    wire("y", "ThreadCancelRequestedEvent", { threadId: "t1" }),
  ]);
  assert.equal(requested!.state, "cancelling");
});

test("a waiting thread is never pruned, and a stored one decodes as it was", () => {
  const cards = fold([
    started,
    askedUser("r1", 0),
    ...Array.from({ length: 3 }, (_, i) => [
      wire(`f${i}`, "ThreadStartedEvent", { title: `f${i}` }),
      wire(`e${i}`, "ThreadCompletedEvent", { threadId: `f${i}` }),
    ]).flat(),
  ]);
  assert.deepEqual(
    pruneThreadCards(cards, 1).map((c) => c.id),
    ["t1", "f2"],
  );
  const codec = Schema.fromJsonString(Schema.Array(ThreadCardSchema));
  assert.deepEqual(Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(cards)), cards);
});

// ── A thread that waits for a background job ──────────────────────────────
const awaited = (data: Record<string, unknown> = {}) =>
  wire("w1", "ThreadJobAwaitedEvent", {
    threadId: "t1",
    run: 0,
    jobId: "j1",
    handoff: "I wait for the render.",
    title: "Render the video",
    ...data,
  });
const progress = (id: string, line: unknown, jobId = "j1") =>
  wire(id, "ThreadJobProgressEvent", { threadId: "t1", jobId, line });

test("a thread waiting for a job stays running, says so, and shows its last line", () => {
  let cards = fold([started, awaited()]);
  assert.equal(cards[0]!.state, "running");
  assert.deepEqual(cards[0]!.job, { id: "j1", title: "Render the video", line: null });
  assert.equal(threadCardMeta(cards[0]!), "⏳ Render the video");
  cards = [progress("p1", "frame 120/300")].reduce(applyThreadEvent, cards);
  assert.equal(threadCardMeta(cards[0]!), "⏳ Render the video · frame 120/300");
  // One line, clipped: a long or multi-line one too.
  cards = [progress("p2", `a\nb   ${"x".repeat(300)}`)].reduce(applyThreadEvent, cards);
  assert.equal(cards[0]!.job!.line!.length, 201);
  assert.ok(!cards[0]!.job!.line!.includes("\n"));
  assert.ok(threadCardMeta(cards[0]!).length < 120);
  // ✕ is offered as for any running card, and it is never pruned.
  assert.equal(pruneThreadCards(cards, 0).length, 1);
  assert.equal(markCancelling(cards, "t1")[0]!.state, "cancelling");
  assert.equal(markCancelling(cards, "t1")[0]!.job, undefined);
});

test("the wait carries the job's line so far; another job's progress is not drawn", () => {
  let cards = fold([started, awaited({ line: "50%" })]);
  assert.equal(threadCardMeta(cards[0]!), "⏳ Render the video · 50%");
  cards = [progress("p1", "other job", "j2"), progress("p2", "   ")].reduce(
    applyThreadEvent,
    cards,
  );
  assert.equal(cards[0]!.job!.line, "50%");
  // Progress of a job nobody waits for changes nothing.
  const busy = fold([started, progress("p3", "10%")]);
  assert.equal(busy[0]!.job, undefined);
  assert.equal(threadCardMeta(busy[0]!), "0 steps");
});

test("the job ends and the thread resumes: the card is back to running as usual", () => {
  const cards = fold([
    started,
    wire("s1", "ThreadStepEvent", { threadId: "t1", index: 0, toolCalls: [{ name: "start_job", args: {} }] }),
    awaited(),
    progress("p1", "frame 300/300"),
    wire("m1", "ThreadMessageSentEvent", { threadId: "t1", content: "The job ended: ok", jobId: "j1" }),
    wire("r1", "ThreadResumedEvent", { threadId: "t1", run: 1, messageIds: ["m1"], answers: "w1" }),
    // A late progress line of the finished job draws nothing.
    progress("p2", "late"),
  ]);
  assert.equal(cards[0]!.job, undefined);
  assert.equal(threadCardMeta(cards[0]!), "1 step · start_job");
});

test("a cancel or an end drops the job; a repeat or another run's wait changes nothing", () => {
  const cancelled = fold([started, awaited(), wire("c", "ThreadCancelledEvent", { threadId: "t1" })]);
  assert.equal(cancelled[0]!.state, "cancelled");
  assert.equal(cancelled[0]!.job, undefined);
  const once = fold([started, awaited()]);
  assert.equal([awaited()].reduce(applyThreadEvent, once), once);
  const otherRun = fold([started, awaited({ run: 3 })]);
  assert.equal(otherRun[0]!.job, undefined);
  // An old server's wait, with no title: still a wait.
  const old = fold([started, awaited({ title: undefined })]);
  assert.equal(threadCardMeta(old[0]!), "⏳ background job");
  // A wait with no job id is not one.
  assert.equal(fold([started, awaited({ jobId: "" })])[0]!.job, undefined);
});

test("a reload rebuilds the same card; a job that finished long ago shows nothing", () => {
  const live = [started, awaited(), progress("p1", "frame 12")];
  const a = fold(live);
  const b = fold(live);
  assert.deepEqual(a, b);
  // Replayed twice over (another server's replay): the same card.
  assert.deepEqual(live.reduce(applyThreadEvent, a), a);
  const longAgo = fold([
    ...live,
    wire("m1", "ThreadMessageSentEvent", { threadId: "t1", content: "done", jobId: "j1" }),
    wire("r1", "ThreadResumedEvent", { threadId: "t1", run: 1, messageIds: ["m1"] }),
    wire("e1", "ThreadCompletedEvent", { threadId: "t1", run: 1, answer: "rendered", stopReason: "completed" }),
  ]);
  assert.equal(longAgo[0]!.job, undefined);
  assert.equal(threadCardMeta(longAgo[0]!), "✓ done · 0 steps");
});

test("a card with a job is stored and loaded; one stored before jobs still loads", () => {
  const codec = Schema.fromJsonString(Schema.Array(ThreadCardSchema));
  const cards = fold([started, awaited({ line: "1/3" })]);
  const back = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(cards));
  assert.deepEqual(back[0]!.job, { id: "j1", title: "Render the video", line: "1/3" });
  const before = fold([started]);
  assert.equal(Schema.decodeUnknownSync(codec)(JSON.stringify(before))[0]!.job, undefined);
});
