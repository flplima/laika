/**
 * The five oddities the app machine inherited from the MVU `update`
 * (PR #28), each pinned by the behaviour that replaced it:
 *
 * 1. a stray "connected" never puts a message in flight without posting it;
 * 2. resetting the database recomputes the composer mode;
 * 3. drafts are classified once per pause, and only the latest answer for
 *    the draft on screen lands (attachments: only the latest fetch);
 * 4. replay and live markers move the catch-up phase only while connected;
 * 5. a post's acknowledgement clears the outbox only for that message.
 *
 * The "latest wins" cases run on a slow fake server: each call waits until
 * the test answers it, in whatever order the test picks.
 */
import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { Effect } from "effect";

import { Message } from "../../../view/chat.model";
import type { Scenario } from "../../scenarios";
import type { ClassifyResult } from "../../services/chat-data.schema";
import { computeComposerMode } from "../app.actions";
import {
  REMINDER_CANDIDATE,
  WEATHER_CANDIDATE,
  goneLive,
  liveAssistant,
  frame,
  msg,
  replayStarted,
  startDriver,
  type Driver,
  type Step,
} from "./app.golden.harness";

const NOW = Date.UTC(2026, 6, 2, 12, 0, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

const EMPTY: Scenario = { id: "oddities", title: "", description: "" };

const type = (text: string): Step[] =>
  [...text].map((_, i) =>
    msg(Message.ChangedDraft({ value: text.slice(0, i + 1) })),
  );

const run = async (driver: Driver, steps: ReadonlyArray<Step>) => {
  for (const step of steps) await driver.apply(step);
};

/** Apply nothing, and let the actor settle. */
const settle: Step = { kind: "faults", faults: {} };

/** A slow fake call: each waits until the test settles it. */
const slow = <A>() => {
  const calls: {
    readonly arg: string;
    readonly answer: (effect: Effect.Effect<A, Error>) => void;
  }[] = [];
  return {
    calls,
    call: (arg: string): Effect.Effect<A, Error> =>
      Effect.callback<A, Error>((resume) => {
        calls.push({ arg, answer: resume });
      }),
  };
};

const classified = (text: string): ClassifyResult => ({
  available: true,
  threshold: 0.5,
  text,
  candidates: /remind/i.test(text)
    ? [REMINDER_CANDIDATE, WEATHER_CANDIDATE]
    : [WEATHER_CANDIDATE],
});

// ── 1. A second "connected" ─────────────────────────────────────────────

test("1: a stray connect while offline leaves the queued message queued; the real connect posts it", async () => {
  const driver = await startDriver(EMPTY);
  try {
    await run(driver, [
      { kind: "faults", faults: { offline: true } },
      { kind: "tick", ms: 10000 },
      ...type("are you there?"),
      msg(Message.SubmittedDraft()),
    ]);
    assert.equal(driver.model().connection._tag, "Disconnected");
    assert.equal(driver.model().outbox._tag, "QueuedOffline");

    await driver.apply(msg(Message.ConnectedServerStream()));
    const outbox = driver.model().outbox;
    // In flight means posted: never one without the other.
    assert.equal(outbox._tag, "QueuedOffline");
    assert.equal(driver.fakes.posts.length, 0);

    await run(driver, [
      { kind: "faults", faults: { offline: false } },
      { kind: "tick", ms: 3000 },
      { kind: "open" },
    ]);
    assert.equal(driver.fakes.posts.length, 1);
    assert.equal(driver.model().outbox._tag, "Idle");
  } finally {
    await driver.dispose();
  }
});

// ── 2. Resetting the database ───────────────────────────────────────────

test("2: resetting the database mid-replay recomputes the composer mode", async () => {
  const driver = await startDriver(EMPTY);
  try {
    await run(driver, [
      { kind: "open" },
      replayStarted(0),
      goneLive,
      frame(liveAssistant("Snooze or dismiss?", { actions: ["snooze", "dismiss"] })),
      replayStarted(20),
    ]);
    assert.equal(driver.model().composerMode._tag, "ComposingText");
    assert.notEqual(driver.model().replay, null);

    const resetting = driver.preview(Message.RequestedResetDatabase());
    assert.equal(resetting.replay, null);
    assert.deepEqual(
      resetting.composerMode,
      computeComposerMode(
        resetting.messages,
        resetting.pendingMessages,
        resetting.serverInitializedAt,
        resetting.replay,
      ),
    );
    assert.equal(resetting.composerMode._tag, "AnsweringQuestion");
  } finally {
    await driver.dispose();
  }
});

// ── 3. Draft classification ─────────────────────────────────────────────

const classifyDriver = async () => {
  const classify = slow<ClassifyResult>();
  const driver = await startDriver(EMPTY, {
    server: () => ({
      classifyDraft: (text) =>
        classify.call(text).pipe(Effect.orElseSucceed(() => classified(""))),
    }),
  });
  await run(driver, [{ kind: "open" }, replayStarted(0), goneLive]);
  return { driver, classify };
};

test("3: typing is classified once, after the pause", async () => {
  const { driver, classify } = await classifyDriver();
  try {
    await run(driver, type("remind me to call mom"));
    assert.equal(classify.calls.length, 0, "no request while typing");
    assert.equal(driver.model().draftIntent._tag, "Classifying");

    await driver.apply({ kind: "tick", ms: 1000 });
    assert.deepEqual(
      classify.calls.map((c) => c.arg),
      ["remind me to call mom"],
    );
    classify.calls[0]!.answer(Effect.succeed(classified("remind me to call mom")));
    await driver.apply(settle);
    assert.equal(driver.model().draftIntent._tag, "AutoMatched");
  } finally {
    await driver.dispose();
  }
});

test("3: an older classify answer never overwrites a newer one", async () => {
  const { driver, classify } = await classifyDriver();
  try {
    await run(driver, [...type("remind me"), { kind: "tick", ms: 1000 }]);
    await run(driver, [
      msg(Message.ChangedDraft({ value: "will it rain" })),
      { kind: "tick", ms: 1000 },
    ]);
    assert.deepEqual(
      classify.calls.map((c) => c.arg),
      ["remind me", "will it rain"],
    );
    // The newer answer first, then the older one, late.
    classify.calls[1]!.answer(Effect.succeed(classified("will it rain")));
    await driver.apply(settle);
    classify.calls[0]!.answer(Effect.succeed(classified("remind me")));
    await driver.apply(settle);

    const model = driver.model();
    assert.equal(model.classifyResult.text, "will it rain");
    assert.equal(model.draftIntent._tag, "NoMatch");
  } finally {
    await driver.dispose();
  }
});

test("3: a late answer for a sent draft does not bring the chip back", async () => {
  const { driver, classify } = await classifyDriver();
  try {
    await run(driver, [...type("remind me at 9"), { kind: "tick", ms: 1000 }]);
    assert.equal(classify.calls.length, 1);
    await driver.apply(msg(Message.SubmittedDraft()));
    assert.equal(driver.model().draft, "");
    assert.equal(driver.model().draftIntent._tag, "Untyped");

    classify.calls[0]!.answer(Effect.succeed(classified("remind me at 9")));
    await driver.apply(settle);
    const model = driver.model();
    assert.equal(model.draftIntent._tag, "Untyped");
    assert.deepEqual(model.classifyResult.candidates, []);
  } finally {
    await driver.dispose();
  }
});

test("3: a draft sent before the pause is never classified", async () => {
  const { driver, classify } = await classifyDriver();
  try {
    await run(driver, [
      ...type("remind me at 9"),
      msg(Message.SubmittedDraft()),
      { kind: "tick", ms: 1000 },
    ]);
    assert.equal(classify.calls.length, 0);
    assert.equal(driver.model().draftIntent._tag, "Untyped");
  } finally {
    await driver.dispose();
  }
});

test("3: an older attachment fetch never overwrites a newer one", async () => {
  const fetch = slow<string>();
  const driver = await startDriver(EMPTY, {
    server: () => ({ fetchDocument: (url) => fetch.call(url) }),
  });
  try {
    const open = (url: string) =>
      msg(Message.OpenedAttachmentSheet({ url, title: url }));
    // Two sheets: the first one's answer lands last.
    await run(driver, [open("/api/assets/a.md"), open("/api/assets/b.md")]);
    fetch.calls[1]!.answer(Effect.succeed("B"));
    await driver.apply(settle);
    fetch.calls[0]!.answer(Effect.succeed("A"));
    await driver.apply(settle);
    assert.equal(driver.model().activeSheet?.content, "B");

    // The same sheet reopened: the first fetch failing late changes nothing.
    await run(driver, [
      msg(Message.ClosedAttachmentSheet()),
      open("/api/assets/c.md"),
      msg(Message.ClosedAttachmentSheet()),
      open("/api/assets/c.md"),
    ]);
    fetch.calls[3]!.answer(Effect.succeed("C"));
    await driver.apply(settle);
    fetch.calls[2]!.answer(Effect.fail(new Error("HTTP 500")));
    await driver.apply(settle);
    assert.equal(driver.model().activeSheet?.status, "loaded");
    assert.equal(driver.model().activeSheet?.content, "C");
  } finally {
    await driver.dispose();
  }
});

// ── 4. Replay and live markers while disconnected ───────────────────────

test("4: replay and live markers change nothing while disconnected", async () => {
  const driver = await startDriver(EMPTY);
  try {
    await run(driver, [
      { kind: "faults", faults: { offline: true } },
      { kind: "tick", ms: 10000 },
    ]);
    assert.equal(driver.model().connection._tag, "Disconnected");
    const before = driver.model();

    await driver.apply(msg(Message.StartedServerReplay({ total: 20 })));
    assert.deepEqual(driver.model().connectionPhase, { _tag: "Inactive" });
    assert.equal(driver.model().replay, null);

    await driver.apply(
      msg(Message.InitializedClientFromServer({ serverTimestamp: NOW })),
    );
    assert.deepEqual(driver.model().connectionPhase, { _tag: "Inactive" });
    assert.equal(driver.model().serverInitializedAt, before.serverInitializedAt);
  } finally {
    await driver.dispose();
  }
});

// ── 5. A post's acknowledgement ─────────────────────────────────────────

test("5: an acknowledgement for another message leaves the one in flight", async () => {
  const post = slow<void>();
  const driver = await startDriver(EMPTY, {
    server: () => ({
      postMessage: (message) => post.call(message.messageId),
    }),
  });
  try {
    await run(driver, [
      { kind: "open" },
      replayStarted(0),
      goneLive,
      ...type("hello"),
      msg(Message.SubmittedDraft()),
    ]);
    const outbox = driver.model().outbox;
    assert.equal(outbox._tag, "InFlight");

    await driver.apply(
      msg(Message.SucceededPostMessage({ messageId: "someone-else" })),
    );
    assert.equal(driver.model().outbox._tag, "InFlight");

    post.calls[0]!.answer(Effect.void);
    await driver.apply(settle);
    assert.equal(driver.model().outbox._tag, "Idle");
  } finally {
    await driver.dispose();
  }
});
