/**
 * A press on a prompt's button, by the prompt's rules: a button of an exact
 * prompt (an invitation) is answered by name, a `MessageActionSelectedEvent`
 * with its `buttonId`; a button of a loose prompt (a question) is posted as
 * its label, a message caused by the question.
 */
import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";

import { questionPrompt, threadQuestionPrompt } from "@laika/shared/message.prompt";
import { Message } from "../../../view/chat.model";
import { CALL_INVITE, type Scenario } from "../../scenarios";
import { goneLive, liveAssistant, frame, msg, startDriver } from "./app.golden.harness";

const NOW = Date.UTC(2026, 6, 2, 12, 0, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

const EMPTY: Scenario = { id: "prompt", title: "", description: "" };

type Posted = Record<string, unknown> & { readonly kind: string };

const boot = async () => {
  const driver = await startDriver(EMPTY);
  await driver.apply({ kind: "open" });
  await driver.apply(goneLive);
  return driver;
};

test("a press on an exact prompt's button posts the answer by name, and no message", async () => {
  const driver = await boot();
  try {
    const invite = liveAssistant("Shall we do the weekly review now?", {
      actions: [CALL_INVITE.answer, CALL_INVITE.snooze!, CALL_INVITE.decline],
      callInvite: CALL_INVITE,
    });
    await driver.apply(frame(invite));
    assert.equal(driver.model().composerMode._tag, "AnsweringQuestion");
    await driver.apply(
      msg(Message.TappedQuestionOption({ messageId: invite.id, option: CALL_INVITE.snooze! })),
    );
    assert.deepEqual(driver.fakes.posts as Posted[], [
      {
        kind: "selection",
        messageId: invite.id,
        selected: CALL_INVITE.snooze,
        buttonId: "snooze",
      },
    ]);
    assert.equal(driver.model().pendingMessages.length, 0);
    assert.equal(driver.model().composerMode._tag, "ComposingText");
  } finally {
    await driver.dispose();
  }
});

test("an explicit exact prompt's own button ids are what is posted", async () => {
  const driver = await boot();
  try {
    const prompt = {
      ...questionPrompt(["Yes", "No"]),
      kind: "consent",
      match: "exact" as const,
      buttons: [
        { id: "y", label: "Yes" },
        { id: "n", label: "No" },
      ],
    };
    const asked = liveAssistant("Share it?", {
      actions: ["Yes", "No"],
      metadata: {},
    });
    await driver.apply(frame({ ...asked, data: { ...asked.data, prompt } }));
    await driver.apply(msg(Message.TappedQuestionOption({ messageId: asked.id, option: "No" })));
    assert.deepEqual(driver.fakes.posts as Posted[], [
      { kind: "selection", messageId: asked.id, selected: "No", buttonId: "n" },
    ]);
  } finally {
    await driver.dispose();
  }
});

test("a press on a loose prompt's button posts its label, caused by the question", async () => {
  const driver = await boot();
  try {
    const q = liveAssistant("Stop or snooze?", { actions: ["stop", "snooze"] });
    await driver.apply(frame(q));
    await driver.apply(msg(Message.TappedQuestionOption({ messageId: q.id, option: "snooze" })));
    const posts = driver.fakes.posts as Posted[];
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.kind, "message");
    assert.equal(posts[0]!.content, "snooze");
    assert.equal(posts[0]!.causationId, q.id);
  } finally {
    await driver.dispose();
  }
});

// ── A card's button: the same answer as the options bar's ────────────────

/** A prompt that leaves the message field alone, so it is drawn as a card. */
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

const askCard = async (
  driver: Awaited<ReturnType<typeof boot>>,
  match: "exact" | "loose",
) => {
  const asked = liveAssistant("Deploy web now?", { actions: ["Approve", "Decline"] });
  await driver.apply(frame({ ...asked, data: { ...asked.data, prompt: cardPrompt(match) } }));
  // A card never takes the message field.
  assert.equal(driver.model().composerMode._tag, "ComposingText");
  return asked;
};

const metaOf = (driver: Awaited<ReturnType<typeof boot>>, id: string) =>
  JSON.parse(driver.model().messages.find((m) => m.id === id)!.metadata ?? "{}");

test("a card's button on an exact prompt posts the answer by name, with its button id", async () => {
  const driver = await boot();
  try {
    const asked = await askCard(driver, "exact");
    await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "no" })));
    assert.deepEqual(driver.fakes.posts as Posted[], [
      { kind: "selection", messageId: asked.id, selected: "Decline", buttonId: "no" },
    ]);
    assert.equal(driver.model().pendingMessages.length, 0);
    assert.equal(metaOf(driver, asked.id).answered, true);
    assert.equal(metaOf(driver, asked.id).selected, "Decline");
  } finally {
    await driver.dispose();
  }
});

test("a card's button on a loose prompt posts its label, caused by the message", async () => {
  const driver = await boot();
  try {
    const asked = await askCard(driver, "loose");
    await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "ok" })));
    const posts = driver.fakes.posts as Posted[];
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.kind, "message");
    assert.equal(posts[0]!.content, "Approve");
    assert.equal(posts[0]!.causationId, asked.id);
    assert.equal(metaOf(driver, asked.id).selected, "Approve");
  } finally {
    await driver.dispose();
  }
});

test("offline, a press on an exact card is ignored (never queued as its label)", async () => {
  const driver = await boot();
  try {
    const asked = await askCard(driver, "exact");
    await driver.apply({ kind: "drop" });
    assert.equal(driver.model().connection._tag, "Disconnected");
    await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "ok" })));
    assert.deepEqual(driver.fakes.posts, []);
    assert.equal(driver.model().pendingMessages.length, 0);
    assert.equal(metaOf(driver, asked.id).answered, false);
  } finally {
    await driver.dispose();
  }
});

test("a press for an unknown card or an unknown button is ignored", async () => {
  const driver = await boot();
  try {
    const asked = await askCard(driver, "exact");
    const before = driver.model();
    await driver.apply(msg(Message.PressedCardButton({ cardId: "nope", buttonId: "ok" })));
    await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "maybe" })));
    assert.deepEqual(driver.fakes.posts, []);
    assert.deepEqual(driver.model().messages, before.messages);
    assert.deepEqual(driver.model().outbox, before.outbox);
  } finally {
    await driver.dispose();
  }
});

test("a press on a card already answered is ignored", async () => {
  const driver = await boot();
  try {
    for (const match of ["exact", "loose"] as const) {
      const asked = await askCard(driver, match);
      await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "ok" })));
      const posted = (driver.fakes.posts as Posted[]).length;
      await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "no" })));
      assert.equal((driver.fakes.posts as Posted[]).length, posted, match);
      assert.equal(metaOf(driver, asked.id).selected, "Approve", match);
    }
  } finally {
    await driver.dispose();
  }
});

test("a card's input on a prompt that takes no text is ignored", async () => {
  const driver = await boot();
  try {
    const asked = await askCard(driver, "loose");
    const before = driver.model();
    await driver.apply(msg(Message.SubmittedCardInput({ cardId: asked.id, text: "later" })));
    assert.deepEqual(driver.fakes.posts, []);
    assert.deepEqual(driver.model(), before);
  } finally {
    await driver.dispose();
  }
});

// ── A card's text field: a typed answer, by name ─────────────────────────

/** A thread's question: a card with a text field (and maybe buttons). */
const askThreadQuestion = async (
  driver: Awaited<ReturnType<typeof boot>>,
  options: ReadonlyArray<string> = [],
) => {
  const asked = liveAssistant("#trip asks: Which dates?", {});
  await driver.apply(
    frame({
      ...asked,
      data: {
        ...asked.data,
        metadata: { threadId: "t1", card: { title: "#trip", icon: "🧵" } },
        prompt: threadQuestionPrompt(options),
      },
    }),
  );
  assert.equal(driver.model().composerMode._tag, "ComposingText");
  return asked;
};

test("online, a card's typed answer is posted by name with its text, and marks it answered", async () => {
  const driver = await boot();
  try {
    const asked = await askThreadQuestion(driver, ["This week"]);
    await driver.apply(
      msg(Message.SubmittedCardInput({ cardId: asked.id, text: "  May 3 to 7 " })),
    );
    assert.deepEqual(driver.fakes.posts as Posted[], [
      { kind: "selection", messageId: asked.id, selected: null, text: "May 3 to 7" },
    ]);
    assert.equal(driver.model().pendingMessages.length, 0);
    const meta = metaOf(driver, asked.id);
    assert.equal(meta.answered, true);
    assert.equal(meta.selected, null);
    assert.equal(meta.answeredText, "May 3 to 7");
    // The server's copy of the answer, back on the stream, keeps the text.
    await driver.apply({ kind: "replies" });
    assert.equal(metaOf(driver, asked.id).answeredText, "May 3 to 7");
  } finally {
    await driver.dispose();
  }
});

test("offline, a card's typed answer is ignored: never queued, still open", async () => {
  const driver = await boot();
  try {
    const asked = await askThreadQuestion(driver);
    await driver.apply({ kind: "drop" });
    assert.equal(driver.model().connection._tag, "Disconnected");
    const before = driver.model();
    await driver.apply(msg(Message.SubmittedCardInput({ cardId: asked.id, text: "soon" })));
    assert.deepEqual(driver.fakes.posts, []);
    assert.deepEqual(driver.model().messages, before.messages);
    assert.deepEqual(driver.model().outbox, before.outbox);
    assert.equal(metaOf(driver, asked.id).answered, false);
  } finally {
    await driver.dispose();
  }
});

test("an empty typed answer, or one for an unknown card, is ignored", async () => {
  const driver = await boot();
  try {
    const asked = await askThreadQuestion(driver);
    const before = driver.model();
    await driver.apply(msg(Message.SubmittedCardInput({ cardId: asked.id, text: "   " })));
    await driver.apply(msg(Message.SubmittedCardInput({ cardId: "nope", text: "hi" })));
    assert.deepEqual(driver.fakes.posts, []);
    assert.deepEqual(driver.model().messages, before.messages);
  } finally {
    await driver.dispose();
  }
});

test("a typed answer to a question already answered is ignored", async () => {
  const driver = await boot();
  try {
    const asked = await askThreadQuestion(driver, ["This week"]);
    await driver.apply(msg(Message.PressedCardButton({ cardId: asked.id, buttonId: "0" })));
    const posted = (driver.fakes.posts as Posted[]).length;
    await driver.apply(msg(Message.SubmittedCardInput({ cardId: asked.id, text: "no, later" })));
    assert.equal((driver.fakes.posts as Posted[]).length, posted);
    assert.equal(metaOf(driver, asked.id).selected, "This week");
    assert.equal(metaOf(driver, asked.id).answeredText, undefined);
  } finally {
    await driver.dispose();
  }
});

test("an answer typed elsewhere (the thread's sheet) closes the card with its text", async () => {
  const driver = await boot();
  try {
    const asked = await askThreadQuestion(driver);
    await driver.apply(
      frame({
        id: "srv-answer",
        type: "MessageActionSelectedEvent",
        causationId: asked.id,
        timestamp: Date.now(),
        source: "server",
        data: { messageId: asked.id, selected: null, text: "from the sheet" },
      } as never),
    );
    const meta = metaOf(driver, asked.id);
    assert.equal(meta.answered, true);
    assert.equal(meta.answeredText, "from the sheet");
  } finally {
    await driver.dispose();
  }
});
