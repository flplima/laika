/**
 * A press on a prompt's button, by the prompt's rules: a button of an exact
 * prompt (an invitation) is answered by name, a `MessageActionSelectedEvent`
 * with its `buttonId`; a button of a loose prompt (a question) is posted as
 * its label, a message caused by the question.
 */
import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";

import { questionPrompt } from "@laika/shared/message.prompt";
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
