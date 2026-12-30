/**
 * Golden tests: the XState app actor reproduces, step by step, the `Model`
 * sequence the MVU `update` produced.
 *
 * Every case drives the actor with steps on fake services
 * (`app.golden.harness.ts`) and, after EVERY step, hashes its `Model` plus
 * what it did to its fakes (posts, opened streams, stored rows, cursor),
 * generated ids named by first appearance (`canonicalIds`). The hashes, the
 * step list and the final `Model` must equal `app.golden.json`, which was
 * recorded from the production MVU runtime while the two runtimes were
 * proven equal by the parity test this file replaces.
 *
 * Covered: every scenario in `../scenarios.ts` (with its own interactions),
 * the flows of the old MVU tests, the web and mobile `scenarios`,
 * `chat-flow` and `catch-up` tests, and a fast-check property over random
 * sequences of steps (fixed seed, every run's hashes pinned).
 *
 * The MVU runtime is gone; to re-record after an intended behaviour
 * change (from the actor, so review the diff):
 *   GOLDEN_UPDATE=1 npx vitest run packages/client/client-core/app/__tests__/app.golden.test.ts
 */
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";

/**
 * Ids strictly in the order they are minted. The clock is frozen here, so
 * most ids share one millisecond, and the real `uuidv7` orders those by a
 * 12-bit counter that starts at random and wraps: about one run in a few
 * hundred, a message minted later sorted first and the Model changed. The
 * recordings are of the unwrapped order, which this keeps.
 */
vi.mock("@laika/shared/uuid-v7", async (importOriginal) => {
  const real = await importOriginal<typeof import("@laika/shared/uuid-v7")>();
  let lastMs = 0;
  let seq = 0;
  return {
    ...real,
    uuidv7: (): string => {
      const now = Date.now();
      if (now > lastMs) {
        lastMs = now;
        seq = 0;
      } else {
        seq++;
      }
      const ms = lastMs.toString(16).padStart(12, "0");
      const s = seq.toString(16).padStart(18, "0");
      return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7${s.slice(0, 3)}-8${s.slice(3, 6)}-${s.slice(6, 18)}`;
    },
  };
});

import { questionPrompt } from "@laika/shared/message.prompt";
import { Message } from "../../../view/chat.model";
import {
  SCENARIOS,
  replayFrames,
  SCENARIOS_BY_ID,
  scenarioId,
  scenarioTimestamp,
  wireMessage,
  type Scenario,
  type WireEvent,
} from "../../scenarios";
import type { ChatModel } from "../../services/chat-data.schema";
import type { Model } from "../../../view/chat.model";
import { appMachineSpec } from "../app.machine";
import { initialContext } from "../app.actions";
import { MESSAGE_EVENT_TYPES } from "../app.events";
import {
  REMINDER_CANDIDATE,
  WEATHER_CANDIDATE,
  backlog,
  canonicalIds,
  describeStep,
  frame,
  goneLive,
  liveAssistant,
  msg,
  replayStarted,
  startDriver,
  type Faults,
  type Step,
} from "./app.golden.harness";

// The selector's type is the view's Model, field for field.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const chatModelIsModel: Same<ChatModel, Model> = true;
void chatModelIsModel;

/** A fixed clock, after every scenario fixture (they are 2026-07-01). */
const NOW = Date.UTC(2026, 6, 2, 12, 0, 0);
const FAKED = ["setTimeout", "clearTimeout", "Date"] as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: FAKED, now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

// ── The fixture ──────────────────────────────────────────────────────────

const GOLDEN_PATH = fileURLToPath(
  new URL("./app.golden.json", import.meta.url),
);
const UPDATE = process.env.GOLDEN_UPDATE === "1";

/** One recorded run: the steps, the state after boot and after each step. */
interface Recording {
  readonly steps: ReadonlyArray<string>;
  readonly hashes: ReadonlyArray<string>;
}
interface CaseRecording extends Recording {
  /** The last `Model`, ids canonicalised, for a readable diff. */
  readonly final: unknown;
}
interface Golden {
  cases: Record<string, CaseRecording>;
  property: {
    seed: number;
    runs: number;
    recordings: Recording[];
  };
}

const golden: Golden = UPDATE
  ? { cases: {}, property: { seed: 0, runs: 0, recordings: [] } }
  : (JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Golden);

const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

let comparisons = 0;
/** Every `connection` / `connectionPhase` the steps reached, for the property's own check. */
const reached = new Set<string>();
afterAll(() => {
  if (UPDATE) {
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(golden, null, 1)}\n`);
    console.log(`golden: recorded to ${GOLDEN_PATH}`);
  } else {
    console.log(`golden: ${comparisons} step comparisons`);
  }
});

/** Boot the runtime, apply every step, and hash the state after each. */
const record = async (scenario: Scenario, steps: ReadonlyArray<Step>) => {
  const driver = await startDriver(scenario);
  try {
    const hashes = [hash(driver.snapshot())];
    for (const step of steps) {
      await driver.apply(step);
      hashes.push(hash(driver.snapshot()));
      const model = driver.model();
      reached.add(`${model.connection._tag}/${model.connectionPhase._tag}`);
    }
    const snapshot = driver.snapshot() as { readonly model: unknown };
    // Ids in steps (live messages minted now), named by first appearance.
    const stepNames = new Map<string, string>();
    return {
      recording: {
        // Ids in steps (live messages minted now) named like the state's.
        steps: steps.map((step) =>
          describeStep(canonicalIds(step, stepNames) as Step),
        ),
        hashes,
      },
      final: JSON.parse(JSON.stringify(snapshot.model)) as unknown,
      model: driver.model(),
    };
  } finally {
    await driver.dispose();
  }
};

/** Assert `actual` reproduces `expected`, naming the first step that differs. */
const assertReproduces = (
  actual: Recording,
  expected: Recording | undefined,
  label: string,
) => {
  assert.ok(
    expected,
    `${label}: no golden recording (run with GOLDEN_UPDATE=1)`,
  );
  assert.deepEqual(actual.steps, expected.steps, `${label}: the steps changed`);
  assert.equal(actual.hashes.length, expected.hashes.length);
  for (const [i, h] of actual.hashes.entries()) {
    comparisons++;
    assert.equal(
      h,
      expected.hashes[i],
      `${label}: differs from the golden run after ${
        i === 0 ? "boot" : `step ${i}: ${actual.steps[i - 1]}`
      }`,
    );
  }
};

/** Run a case and check it against (or record it into) the fixture. */
const run = async (
  name: string,
  scenario: Scenario,
  steps: ReadonlyArray<Step>,
) => {
  const { recording, final, model } = await record(scenario, steps);
  if (UPDATE) {
    golden.cases[name] = { ...recording, final };
  } else {
    const expected = golden.cases[name];
    assertReproduces(recording, expected, name);
    assert.deepEqual(
      final,
      expected!.final,
      `${name}: the final Model differs`,
    );
  }
  return model;
};

/** The server side of a cold start: open, replay, live, then the pushes. */
const connect = (
  scenario: Scenario,
  pushes: ReadonlyArray<WireEvent>,
  replayed: ReadonlyArray<WireEvent> = replayFrames(scenario),
): Step[] => [
  { kind: "open" },
  replayStarted((scenario.replayBacklog ?? 0) + replayed.length),
  ...backlog(scenario.replayBacklog ?? 0),
  ...replayed.map(frame),
  goneLive,
  ...pushes.map(frame),
];

const type = (text: string): Step[] =>
  [...text].map((_, i) =>
    msg(Message.ChangedDraft({ value: text.slice(0, i + 1) })),
  );

const send = (text: string): Step[] => [
  ...type(text),
  msg(Message.SubmittedDraft()),
];

const reconnect: Step[] = [
  { kind: "tick", ms: 3000 },
  { kind: "open" },
  replayStarted(0),
  goneLive,
];

const EMPTY: Scenario = { id: "parity-empty", title: "", description: "" };

// ── The structure behind the golden runs ─────────────────────────────────

test("every view Message has an event the machine handles, and the context has every Model field", () => {
  const handled = new Set<string>();
  const walk = (node: {
    on?: Record<string, unknown>;
    states?: Record<string, unknown>;
  }) => {
    for (const e of Object.keys(node.on ?? {})) handled.add(e);
    for (const child of Object.values(node.states ?? {})) walk(child as never);
  };
  walk(appMachineSpec as never);
  const tags = Object.keys(Message).filter((k) => /^[A-Z]/.test(k));
  const known = Object.keys(MESSAGE_EVENT_TYPES);
  for (const tag of tags) {
    assert.ok(known.includes(tag), `no event for view message ${tag}`);
  }
  // A Message the machine ignores in every state needs no handler (the old MVU's
  // update returns the model unchanged for it too).
  const ignored = new Set([
    "FailedLoadMessages",
    "TickedReconnect",
    "ForegroundedApp",
    "SucceededPostCancellation",
    "SucceededPostThreadCancel",
    "SucceededPostThreadMessage",
    "SucceededPostFollowupCancel",
    "CompletedResetDatabase",
  ]);
  for (const [tag, type] of Object.entries(MESSAGE_EVENT_TYPES)) {
    if (!ignored.has(tag)) {
      assert.ok(handled.has(type), `${type} (${tag}) has no transition`);
    }
  }
  // CompletedResetDatabase and the two reconnect triggers are handled by
  // the states they act in.
  for (const type of [
    "DATABASE_RESET_COMPLETED",
    "RECONNECT",
    "APP_FOREGROUNDED",
    "MESSAGES_LOAD_FAILED",
  ]) {
    assert.ok(handled.has(type), `${type} has no transition`);
  }
  assert.deepEqual(
    [...(appMachineSpec.contextKeys ?? [])].sort(),
    Object.keys(initialContext)
      .concat([
        "visibleCount",
        "loadingOlderMessages",
        "exhaustedOlderMessages",
        "activeSheet",
        "threads",
        "threadSheet",
        "serverNode",
        "composerFocused",
        "sidebarOpen",
        "sidebarPanels",
        "approvals",
        "approvalsSheet",
        "voiceAvailable",
        "voiceRecording",
        "voiceMessages",
        "voiceNotice",
        "streaming",
        "reveal",
      ])
      .sort(),
  );
});

// ── Every scenario, with what a user does in it ─────────────────────────

/** What to do in each scenario once it is connected. */
const interactions = (
  scenario: Scenario,
  pushes: ReadonlyArray<WireEvent>,
): Step[] => {
  switch (scenario.id) {
    case "conversation":
    case "grouped-bubbles":
      return [
        msg(Message.RequestedLoadOlderMessages()),
        ...send("and the day after?"),
        { kind: "replies" },
      ];
    case "thread-running": {
      const threadId = scenarioId(10);
      return [
        // The card opens its sheet; a tool call opens and closes; the sheet
        // grows, writes to the thread (pending, then back from the server)
        // and closes.
        msg(Message.OpenedThreadSheet({ threadId })),
        msg(Message.ToggledThreadToolCall({ key: `${scenarioId(11)}:0` })),
        msg(Message.ToggledThreadToolCall({ key: `${scenarioId(11)}:0` })),
        msg(Message.ResizedThreadSheet({ detent: "full" })),
        msg(Message.ChangedThreadDraft({ value: "   " })),
        msg(Message.SubmittedThreadDraft()),
        msg(Message.ChangedThreadDraft({ value: "also check prices" })),
        msg(Message.SubmittedThreadDraft()),
        { kind: "replies" },
        msg(Message.ClosedThreadSheet()),
        msg(Message.ClickedCancelThread({ threadId })),
        msg(Message.ClickedCancelThread({ threadId })),
      ];
    }
    case "thread-follow-up": {
      const threadId = scenarioId(10);
      return [
        msg(Message.OpenedThreadSheet({ threadId })),
        msg(Message.ToggledThreadToolCall({ key: `${scenarioId(11)}:1` })),
        msg(Message.ChangedThreadDraft({ value: "and the price?" })),
        msg(Message.SubmittedThreadDraft()),
        msg(Message.ResizedThreadSheet({ detent: "full" })),
        msg(Message.ResizedThreadSheet({ detent: "half" })),
        { kind: "replies" },
        msg(Message.ClosedThreadSheet()),
      ];
    }
    case "thread-followups": {
      const followupId = scenarioId(11);
      return [
        msg(Message.OpenedThreadSheet({ threadId: scenarioId(10) })),
        msg(Message.ClickedCancelFollowup({ followupId })),
        msg(Message.ClosedThreadSheet()),
      ];
    }
    case "thread-hashtags":
      return [
        msg(Message.OpenedThreadSheet({ threadId: scenarioId(10) })),
        msg(Message.ClosedThreadSheet()),
      ];
    case "threads-parallel":
      return [
        msg(Message.OpenedThreadSheet({ threadId: scenarioId(10) })),
        msg(Message.ChangedThreadDraft({ value: "one more thing" })),
        msg(Message.SubmittedThreadDraft()),
        msg(Message.ClickedCancelThread({ threadId: scenarioId(11) })),
      ];
    case "pending-question": {
      const question = pushes[0]!.id;
      return [
        // Typing still works under the options bar; the tap answers it.
        ...type("hm"),
        msg(
          Message.TappedQuestionOption({
            messageId: question,
            option: "snooze",
          }),
        ),
        { kind: "replies" },
      ];
    }
    case "round-trip":
      return [...send("what is the weather in rio?"), { kind: "replies" }];
    case "attachments":
      return [
        msg(
          Message.OpenedAttachmentSheet({
            url: "/api/assets/review-tmuxy.md",
            title: "review-tmuxy.md",
          }),
        ),
        msg(Message.ClosedAttachmentSheet()),
        msg(
          Message.OpenedAttachmentSheet({
            url: "/api/assets/missing.md",
            title: "missing.md",
          }),
        ),
      ];
    case "stale-question":
    case "inherited-context-ambiguous":
      return [...send("tomorrow at 9"), { kind: "replies" }];
    default:
      return [...send("hello laika"), { kind: "replies" }];
  }
};

for (const scenario of SCENARIOS) {
  test(`scenario ${scenario.id}: the actor reproduces the golden run`, async () => {
    const pushes =
      typeof scenario.push === "function"
        ? scenario.push()
        : (scenario.push ?? []);
    const steps: Step[] = scenario.failStream
      ? [
          // The stream fails: offline-first history, retries on the timer.
          { kind: "tick", ms: 3000 },
          ...send("are you still there?"),
          { kind: "tick", ms: 3000 },
          msg(Message.ForegroundedApp()),
        ]
      : [
          ...connect(scenario, pushes),
          ...interactions(scenario, pushes),
          // Then the connection drops and comes back.
          { kind: "drop" },
          ...reconnect,
        ];
    await run(`scenario ${scenario.id}`, scenario, steps);
  });
}

// ── The flows of the MVU, web and mobile tests ──────────────────────────

test("flow: boots through ConnectingToServer to Connected and live", async () => {
  const model = await run(
    "flow: boots through ConnectingToServer to Connected and live",
    EMPTY,
    [{ kind: "open" }, replayStarted(0), goneLive],
  );
  assert.equal(model.connection._tag, "Connected");
  assert.equal(model.connectionPhase._tag, "Live");
});

test("flow: a message sent while disconnected is queued, then posted on connect", async () => {
  const model = await run(
    "flow: a message sent while disconnected is queued, then posted on connect",
    EMPTY,
    [
      { kind: "faults", faults: { offline: true } },
      { kind: "tick", ms: 10000 },
      ...send("are you there?"),
      { kind: "tick", ms: 3000 },
      { kind: "faults", faults: { offline: false } },
      { kind: "tick", ms: 3000 },
      { kind: "open" },
      { kind: "replies" },
      goneLive,
    ],
  );
  assert.equal(model.outbox._tag, "Idle");
  assert.equal(model.pendingMessages.length, 0);
});

test("flow: a failed POST goes back to the outbox instead of being dropped", async () => {
  const model = await run(
    "flow: a failed POST goes back to the outbox instead of being dropped",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      { kind: "faults", faults: { failPost: true } },
      ...send("retry me"),
      { kind: "faults", faults: { failPost: false } },
      ...reconnect,
      { kind: "replies" },
    ],
  );
  assert.equal(model.outbox._tag, "Idle");
});

test("flow: a secret request masks the reply, and the composer goes back to text", async () => {
  const request = liveAssistant("Paste the code from Google", {
    type: "secret_request",
    metadata: { expectSecret: true },
  });
  const model = await run(
    "flow: a secret request masks the reply, and the composer goes back to text",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      frame(request),
      ...send("4/0Aean-secret"),
      { kind: "replies" },
    ],
  );
  assert.equal(model.composerMode._tag, "ComposingText");
});

test("flow: questions asked this session keep their buttons across a reconnect", async () => {
  const question = liveAssistant("Stop it or snooze?", {
    actions: ["stop", "snooze"],
  });
  const model = await run(
    "flow: questions asked this session keep their buttons across a reconnect",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      frame(question),
      { kind: "drop" },
      { kind: "tick", ms: 1000 },
      ...reconnect,
    ],
  );
  assert.equal(model.composerMode._tag, "AnsweringQuestion");
});

test("flow: a long catch-up keeps a window and loads older pages on scroll (catch-up tests, chat.window)", async () => {
  const model = await run(
    "flow: a long catch-up keeps a window and loads older pages on scroll (catch-up tests, chat.window)",
    EMPTY,
    [
      { kind: "open" },
      replayStarted(600),
      ...backlog(600),
      goneLive,
      msg(Message.RequestedLoadOlderMessages()),
      msg(Message.RequestedLoadOlderMessages()),
      msg(Message.RequestedLoadOlderMessages()),
      msg(Message.RequestedLoadOlderMessages()),
    ],
  );
  assert.ok(model.messages.length < 600);
});

test("flow: scrolling up through stored history until it runs out", async () => {
  const seed: Scenario = {
    ...EMPTY,
    seed: Array.from({ length: 60 }, (_, i) => ({
      content: `stored ${i}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    })),
  };
  const model = await run(
    "flow: scrolling up through stored history until it runs out",
    seed,
    [
      msg(Message.RequestedLoadOlderMessages()),
      msg(Message.RequestedLoadOlderMessages()),
      msg(Message.RequestedLoadOlderMessages()),
      msg(Message.RequestedLoadOlderMessages()),
    ],
  );
  assert.equal(model.exhaustedOlderMessages, true);
});

test("flow: the intent chip classifies, the rail overrides, and the post carries the intent", async () => {
  await run(
    "flow: the intent chip classifies, the rail overrides, and the post carries the intent",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      ...type("remind me to call mom"),
      // Classified once typing pauses.
      { kind: "tick", ms: 1000 },
      msg(Message.ToggledIntentRail()),
      msg(Message.SelectedIntentCandidate({ candidate: WEATHER_CANDIDATE })),
      msg(Message.SelectedIntentCandidate({ candidate: WEATHER_CANDIDATE })),
      msg(Message.SelectedIntentCandidate({ candidate: WEATHER_CANDIDATE })),
      msg(Message.SelectedIntentCandidate({ candidate: REMINDER_CANDIDATE })),
      msg(Message.SubmittedDraft()),
      ...type("is it going to rain"),
      { kind: "tick", ms: 1000 },
      msg(Message.ChangedDraft({ value: "is" })),
      msg(Message.SubmittedDraft()),
      { kind: "replies" },
    ],
  );
});

test("flow: a question swaps the composer for its options; tap, dismiss, and the server's own answer", async () => {
  const q1 = liveAssistant("Stop it or snooze?", {
    actions: ["stop", "snooze"],
  });
  const q2 = liveAssistant("Which calendar?", { actions: ["work", "home"] });
  const q3 = liveAssistant("Shall I?", { actions: ["yes", "no"] });
  await run(
    "flow: a question swaps the composer for its options; tap, dismiss, and the server's own answer",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      frame(q1),
      msg(Message.TappedQuestionOption({ messageId: q1.id, option: "stop" })),
      { kind: "replies" },
      frame(q2),
      msg(Message.DismissedQuestion({ messageId: q2.id })),
      frame(q3),
      frame({
        id: scenarioId(50),
        type: "MessageActionSelectedEvent",
        causationId: null,
        timestamp: Date.now(),
        source: "server",
        data: { messageId: q3.id, selected: "yes" },
      }),
    ],
  );
});

test("flow: a question tapped while offline queues the answer and leaves the question open", async () => {
  const q = liveAssistant("Stop it or snooze?", {
    actions: ["stop", "snooze"],
  });
  const model = await run(
    "flow: a question tapped while offline queues the answer and leaves the question open",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      frame(q),
      { kind: "drop" },
      msg(Message.TappedQuestionOption({ messageId: q.id, option: "snooze" })),
      ...reconnect,
      { kind: "replies" },
    ],
  );
  assert.equal(model.outbox._tag, "Idle");
});

test("flow: a card answers a prompt that leaves the message field alone; offline it queues", async () => {
  const cardPrompt = (match: "exact" | "loose") => ({
    ...questionPrompt(["Approve", "Decline"]),
    kind: "approval",
    match,
    capturesComposer: false,
    buttons: [
      { id: "ok", label: "Approve" },
      { id: "no", label: "Decline", role: "decline" },
    ],
  });
  const asking = (content: string, match: "exact" | "loose") => {
    const m = liveAssistant(content, { actions: ["Approve", "Decline"] });
    return { ...m, data: { ...m.data, prompt: cardPrompt(match) } };
  };
  const exact = asking("Deploy web now?", "exact");
  const loose = asking("Rotate the logs?", "loose");
  const offline = asking("Restart the worker?", "loose");
  const model = await run(
    "flow: a card answers a prompt that leaves the message field alone; offline it queues",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      frame(exact),
      msg(Message.PressedCardButton({ cardId: exact.id, buttonId: "no" })),
      msg(Message.PressedCardButton({ cardId: exact.id, buttonId: "ok" })),
      frame(loose),
      msg(Message.PressedCardButton({ cardId: loose.id, buttonId: "maybe" })),
      msg(Message.PressedCardButton({ cardId: loose.id, buttonId: "ok" })),
      { kind: "replies" },
      msg(Message.SubmittedCardInput({ cardId: loose.id, text: "ignored" })),
      frame(offline),
      { kind: "drop" },
      msg(Message.PressedCardButton({ cardId: offline.id, buttonId: "ok" })),
      ...reconnect,
      { kind: "replies" },
    ],
  );
  assert.equal(model.composerMode._tag, "ComposingText");
  assert.equal(model.outbox._tag, "Idle");
});

test("flow: cold start rehydrates, resumes from the cursor and round-trips a message (chat-flow)", async () => {
  const model = await run(
    "flow: cold start rehydrates, resumes from the cursor and round-trips a message (chat-flow)",
    SCENARIOS_BY_ID["round-trip"]!,
    [
      { kind: "open" },
      replayStarted(0),
      goneLive,
      ...send("what is the weather in rio?"),
      { kind: "replies" },
      ...send("and tomorrow?"),
      { kind: "replies" },
    ],
  );
  assert.equal(model.thinking, null);
});

test("flow: duplicate server frames are folded, not added twice (scenarios)", async () => {
  const reply = liveAssistant("Only once.");
  await run(
    "flow: duplicate server frames are folded, not added twice (scenarios)",
    EMPTY,
    [{ kind: "open" }, goneLive, frame(reply), frame(reply), frame(reply)],
  );
});

test("flow: an empty or whitespace-only draft cannot be sent (scenarios)", async () => {
  const model = await run(
    "flow: an empty or whitespace-only draft cannot be sent (scenarios)",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      msg(Message.SubmittedDraft()),
      msg(Message.ChangedDraft({ value: "   " })),
      msg(Message.SubmittedDraft()),
    ],
  );
  assert.equal(model.pendingMessages.length, 0);
});

test("flow: a server that never opens times out, and the app retries (connect timeout)", async () => {
  await run(
    "flow: a server that never opens times out, and the app retries (connect timeout)",
    EMPTY,
    [
      { kind: "tick", ms: 9000 },
      { kind: "tick", ms: 1000 },
      { kind: "tick", ms: 3000 },
      { kind: "open" },
      goneLive,
    ],
  );
});

test("flow: foregrounding reconnects at once; foregrounding while connected does nothing", async () => {
  await run(
    "flow: foregrounding reconnects at once; foregrounding while connected does nothing",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      msg(Message.ForegroundedApp()),
      { kind: "drop" },
      msg(Message.ForegroundedApp()),
      { kind: "open" },
      goneLive,
    ],
  );
});

test("flow: resetting the database starts the chat over (and a failed reset disconnects)", async () => {
  await run(
    "flow: resetting the database starts the chat over (and a failed reset disconnects)",
    SCENARIOS_BY_ID["conversation"]!,
    [
      { kind: "open" },
      goneLive,
      ...type("half a draft"),
      msg(Message.RequestedResetDatabase()),
      { kind: "open" },
      goneLive,
      { kind: "faults", faults: { failReset: true } },
      msg(Message.RequestedResetDatabase()),
      { kind: "faults", faults: { failReset: false } },
      ...reconnect,
    ],
  );
});

test("flow: a failed load or save disconnects, and the app recovers", async () => {
  await run(
    "flow: a failed load or save disconnects, and the app recovers",
    SCENARIOS_BY_ID["conversation"]!,
    [
      { kind: "faults", faults: { failLoad: true } },
      { kind: "drop" },
      { kind: "tick", ms: 3000 },
      { kind: "faults", faults: { failLoad: false } },
      { kind: "tick", ms: 3000 },
      { kind: "open" },
      goneLive,
      { kind: "faults", faults: { failSave: true } },
      frame(liveAssistant("this save fails")),
      { kind: "faults", faults: { failSave: false } },
      ...reconnect,
    ],
  );
});

test("flow: thinking comes and goes (scenarios: thinking)", async () => {
  await run(
    "flow: thinking comes and goes (scenarios: thinking)",
    SCENARIOS_BY_ID["thinking"]!,
    [
      { kind: "open" },
      goneLive,
      frame({
        id: scenarioId(10),
        type: "ThinkingEvent",
        causationId: null,
        timestamp: Date.now(),
        source: "server",
        data: "Reading your calendar…" as never,
      }),
      { kind: "drop" },
    ],
  );
});

test("flow: the composer's focus is the model's, and a send keeps it", async () => {
  const model = await run(
    "flow: the composer's focus is the model's, and a send keeps it",
    EMPTY,
    [
      { kind: "open" },
      goneLive,
      msg(Message.FocusedComposer()),
      msg(Message.FocusedComposer()),
      ...send("hi"),
      { kind: "replies" },
      msg(Message.BlurredComposer()),
      msg(Message.BlurredComposer()),
      msg(Message.FocusedComposer()),
    ],
  );
  assert.equal(model.composerFocused, true);
  assert.equal(model.draft, "");
});

test("flow: the threads drawer opens and closes, and a row's sheet closes it (scenarios: threads-parallel)", async () => {
  const scenario = SCENARIOS_BY_ID["threads-parallel"]!;
  const model = await run(
    "flow: the threads drawer opens and closes, and a row's sheet closes it (scenarios: threads-parallel)",
    scenario,
    [
      ...connect(scenario, []),
      msg(Message.OpenedSidebar()),
      msg(Message.OpenedSidebar()),
      msg(Message.ClosedSidebar()),
      msg(Message.ClosedSidebar()),
      msg(Message.OpenedSidebar()),
      msg(Message.OpenedThreadSheet({ threadId: scenarioId(10) })),
      msg(Message.ClosedThreadSheet()),
    ],
  );
  assert.equal(model.sidebarOpen, false);
  assert.equal(model.threadSheet, null);
});

test("flow: opening the drawer fetches the plugin panels; a row with text sends it and closes the drawer", async () => {
  const scenario: Scenario = {
    ...EMPTY,
    id: "parity-sidebar-panels",
    sidebar: {
      panels: [
        {
          plugin: "builds",
          title: "Builds",
          rows: [
            {
              id: "web",
              title: "web",
              detail: "running · 2 min",
              dot: "running",
              send: "show the web build",
            },
            { id: "docs", title: "docs", detail: "queued", dot: "waiting" },
          ],
        },
      ],
    },
  };
  const model = await run(
    "flow: opening the drawer fetches the plugin panels; a row with text sends it and closes the drawer",
    scenario,
    [
      ...connect(scenario, []),
      msg(Message.PressedAdd()),
      msg(Message.OpenedSidebar()),
      msg(Message.TappedSidebarPanelRow({ text: "show the web build" })),
      msg(Message.OpenedSidebar()),
      msg(Message.ClosedSidebar()),
    ],
  );
  assert.equal(model.sidebarOpen, false);
  assert.deepEqual(
    model.sidebarPanels?.map((p) => p.title),
    ["Builds"],
  );
  assert.deepEqual(
    model.pendingMessages.map((m) => m.content),
    ["show the web build"],
  );
});

// ── Random sequences ─────────────────────────────────────────────────────

const PROPERTY_RUNS = 200;

/** A live assistant message with a fixed id, stamped at NOW (+ n ms). */
const fixedLive = (
  n: number,
  content: string,
  extra: Parameters<typeof wireMessage>[1] extends infer D
    ? Omit<D & object, "content" | "role">
    : never,
): WireEvent => ({
  ...wireMessage(200 + n, { content, role: "assistant", ...extra }),
  timestamp: NOW + n,
});

/** Fixed server events the property can send. */
const question = fixedLive(1, "Stop it or snooze?", {
  actions: ["stop", "snooze"],
});
const secretRequest = fixedLive(2, "Paste the code", {
  type: "secret_request",
  metadata: { expectSecret: true },
});
const threadStarted: WireEvent = {
  id: scenarioId(70),
  type: "ThreadStartedEvent",
  causationId: null,
  timestamp: scenarioTimestamp(70),
  source: "server",
  data: {
    parentId: "main",
    title: "Compare NAS options",
    goal: "Compare NAS options",
    tools: [],
    model: "default",
    budget: { maxSteps: 40, timeoutMs: 900000 },
  },
};

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  // The user
  fc
    .constantFrom(
      "",
      "h",
      "hello",
      "remind me at 9",
      "is it raining",
      "   ",
      "4/0Aean",
    )
    .map((value) => msg(Message.ChangedDraft({ value }))),
  fc.constant(msg(Message.SubmittedDraft())),
  fc.constant(msg(Message.ToggledIntentRail())),
  fc
    .constantFrom(REMINDER_CANDIDATE, WEATHER_CANDIDATE)
    .map((candidate) => msg(Message.SelectedIntentCandidate({ candidate }))),
  fc
    .constantFrom("stop", "snooze")
    .map((option) =>
      msg(Message.TappedQuestionOption({ messageId: question.id, option })),
    ),
  fc.constant(msg(Message.DismissedQuestion({ messageId: question.id }))),
  fc.constant(msg(Message.ClickedCancelThread({ threadId: threadStarted.id }))),
  fc.constant(msg(Message.OpenedThreadSheet({ threadId: threadStarted.id }))),
  fc.constant(msg(Message.ClosedThreadSheet())),
  fc.constant(msg(Message.ChangedThreadDraft({ value: "and this?" }))),
  fc.constant(msg(Message.SubmittedThreadDraft())),
  fc
    .constantFrom("/api/assets/doc.md", "/api/assets/missing.md")
    .map((url) => msg(Message.OpenedAttachmentSheet({ url, title: url }))),
  fc.constant(msg(Message.ClosedAttachmentSheet())),
  fc.constant(msg(Message.RequestedLoadOlderMessages())),
  fc.constant(msg(Message.RequestedResetDatabase())),
  fc.constant(msg(Message.ForegroundedApp())),
  // The server
  fc.constant<Step>({ kind: "open" }),
  fc.constantFrom(0, 3, 20).map(replayStarted),
  fc.constant(goneLive),
  fc.constant<Step>({ kind: "replies" }),
  fc.constant<Step>({ kind: "drop" }),
  fc.constantFrom(question, secretRequest, threadStarted).map(frame),
  fc.integer({ min: 1, max: 40 }).map((n) =>
    frame({
      id: scenarioId(100 + n),
      type: "MessageCreatedEvent",
      causationId: null,
      timestamp: Date.UTC(2026, 6, 1, 11, 0, n),
      source: "server",
      data: {
        content: `history ${n}`,
        role: n % 2 ? "user" : "assistant",
        type: "text",
      },
    }),
  ),
  fc.constantFrom("Thinking…", null).map((text) =>
    frame({
      id: scenarioId(90),
      type: "ThinkingEvent",
      causationId: null,
      timestamp: Date.now(),
      source: "server",
      data: text as never,
    }),
  ),
  fc.constant(
    frame({
      id: scenarioId(91),
      type: "MessageActionSelectedEvent",
      causationId: null,
      timestamp: Date.now(),
      source: "server",
      data: { messageId: question.id, selected: "stop" },
    }),
  ),
  // Time and faults
  fc.constantFrom(1000, 3000, 10000).map((ms): Step => ({ kind: "tick", ms })),
  fc
    .constantFrom<Partial<Faults>>(
      { offline: true },
      { offline: false },
      { failPost: true },
      { failPost: false },
      { failSave: true },
      { failSave: false },
      { failLoad: true },
      { failLoad: false },
      { failReset: true },
      { failReset: false },
    )
    .map((faults): Step => ({ kind: "faults", faults })),
);

const PROPERTY_SCENARIO: Scenario = {
  id: "parity-property",
  title: "",
  description: "",
  seed: Array.from({ length: 40 }, (_, i) => ({
    content: `stored ${i}`,
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
  })),
  documents: { "/api/assets/doc.md": "# A document" },
};

const PROPERTY_SEED = 20261116;

test(`property: ${PROPERTY_RUNS} random sequences reproduce the golden runs at every step`, async () => {
  let steps = 0;
  let index = 0;
  reached.clear();
  if (!UPDATE) {
    assert.equal(golden.property.seed, PROPERTY_SEED);
    assert.equal(golden.property.runs, PROPERTY_RUNS);
  }
  await fc.assert(
    fc.asyncProperty(
      fc.array(stepArb, { minLength: 5, maxLength: 60 }),
      async (seq) => {
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: FAKED, now: NOW });
        steps += seq.length;
        const i = index++;
        const { recording } = await record(PROPERTY_SCENARIO, seq);
        if (UPDATE) {
          golden.property.recordings[i] = recording;
        } else {
          assertReproduces(
            recording,
            golden.property.recordings[i],
            `property run ${i}`,
          );
        }
      },
    ),
    { numRuns: PROPERTY_RUNS, seed: PROPERTY_SEED, endOnFailure: true },
  );
  if (UPDATE) {
    golden.property.seed = PROPERTY_SEED;
    golden.property.runs = PROPERTY_RUNS;
  } else {
    assert.equal(index, golden.property.recordings.length);
  }
  console.log(`golden property: ${PROPERTY_RUNS} runs, ${steps} steps`);
  // The random walks get everywhere, not just stuck offline. (The local
  // database answers within a step, so ConnectingToLocalDatabase and
  // ResettingDatabase never outlast one.)
  for (const state of [
    "ConnectingToServer/Inactive",
    "Connected/CatchingUp",
    "Connected/Live",
    "Disconnected/Inactive",
  ]) {
    assert.ok(reached.has(state), `the property never reached ${state}`);
  }
}, 60_000);
