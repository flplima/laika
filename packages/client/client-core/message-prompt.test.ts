/**
 * A stored message's prompt, and the one rule for which prompt owns the
 * composer (`activePromptOf`), as `computeComposerMode` and the view read it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { questionPrompt, threadQuestionPrompt } from "@laika/shared/message.prompt";
import type { CallInvite } from "@laika/shared/call";

import { activePromptOf, messagePromptOf } from "./message-prompt";
import { computeComposerMode } from "./app/app.actions";
import { findActiveQuestion } from "../view/chat.ui";

const SESSION = Date.UTC(2026, 6, 2, 12, 0, 0);
const INVITE: CallInvite = {
  mode: "demo__review",
  title: "Weekly review",
  answer: "Answer",
  snooze: "In 10 min",
  decline: "Not now",
};

const at = (minutesFromSession: number) =>
  new Date(SESSION + minutesFromSession * 60_000).toISOString();

const question = (id: string, minutes: number, meta: Record<string, unknown> = {}) => ({
  id,
  role: "assistant",
  type: "text",
  content: `asks ${id}`,
  createdAt: at(minutes),
  metadata: JSON.stringify({
    actions: ["yes", "no"],
    answered: false,
    selected: null,
    ...meta,
  }),
});

const invitation = (id: string, minutes: number, meta: Record<string, unknown> = {}) =>
  question(id, minutes, {
    actions: [INVITE.answer, INVITE.snooze, INVITE.decline],
    callInvite: INVITE,
    ...meta,
  });

const activeId = (messages: ReadonlyArray<ReturnType<typeof question>>) =>
  activePromptOf(messages, SESSION)?.messageId ?? null;

test("a question asked in this session is active; its labels are the bar's", () => {
  const active = activePromptOf([question("q", 1)], SESSION);
  assert.equal(active?.messageId, "q");
  assert.equal(active?.text, "asks q");
  assert.deepEqual(active?.labels, ["yes", "no"]);
  assert.equal(active?.state.prompt.match, "loose");
});

test("an invitation is active, and its buttons carry their roles", () => {
  const active = activePromptOf([invitation("i", 1)], SESSION);
  assert.equal(active?.messageId, "i");
  assert.deepEqual(
    active?.state.prompt.buttons.map((b) => [b.id, b.role]),
    [
      ["answer", "answer"],
      ["snooze", "snooze"],
      ["decline", "decline"],
    ],
  );
});

test("both open: the newest wins, whichever kind it is", () => {
  assert.equal(activeId([invitation("i", 1), question("q", 2)]), "q");
  assert.equal(activeId([question("q", 1), invitation("i", 2)]), "i");
});

test("older than the session: a question is not active, an open invitation is", () => {
  assert.equal(activeId([question("q", -5)]), null);
  assert.equal(activeId([invitation("i", -30)]), "i");
  // The invitation from history still loses to a newer question.
  assert.equal(activeId([invitation("i", -30), question("q", 1)]), "q");
  // A question from history never hides the invitation behind it.
  assert.equal(activeId([invitation("i", -30), question("q", -5)]), "i");
});

test("answered prompts and messages that ask nothing are skipped; nothing before the first catch-up", () => {
  assert.equal(activeId([question("q", 1, { answered: true, selected: "yes" })]), null);
  assert.equal(activeId([invitation("i", 1, { answered: true, selected: null })]), null);
  assert.equal(
    activeId([{ ...question("u", 1), role: "user" }, { ...question("t", 1), metadata: "{}" }]),
    null,
  );
  assert.equal(activePromptOf([question("q", 1)], null), null);
});

test("computeComposerMode and the view read the same rule", () => {
  const cases = [
    [question("q", 1)],
    [invitation("i", -30)],
    [question("q", -5)],
    [invitation("i", 1), question("q", 2)],
    [invitation("i", -30), question("q", -5)],
  ];
  for (const messages of cases) {
    const mode = computeComposerMode(messages as never, [], SESSION, null);
    const view = findActiveQuestion(messages as never, SESSION);
    assert.equal(
      mode._tag === "AnsweringQuestion" ? mode.messageId : null,
      view?.messageId ?? null,
    );
    assert.equal(view?.messageId ?? null, activeId(messages));
  }
});

test("a message stored without `prompt` (an old server, an old log) gets it derived", () => {
  const state = messagePromptOf(invitation("i", 0, { answered: true, selected: "Not now", answerTimeoutMs: 120_000 }));
  assert.equal(state?.prompt.kind, "callInvite");
  assert.equal(state?.button?.role, "decline");
  assert.equal(state?.deadline, SESSION + 120_000);
  assert.equal(state?.callInvite?.title, "Weekly review");
});

test("an explicit prompt is read as sent; a malformed one falls back to the derived", () => {
  const prompt = { ...questionPrompt(["yes", "no"]), kind: "consent", match: "exact" };
  assert.equal(messagePromptOf(question("q", 0, { prompt }))?.prompt.kind, "consent");
  const broken = { ...prompt, buttons: [{ label: "yes" }] };
  assert.equal(messagePromptOf(question("q", 0, { prompt: broken }))?.prompt.kind, "question");
});

test("a prompt with a text field and no buttons is read, with its input", () => {
  const stored = (meta: Record<string, unknown>) => ({
    id: "q",
    role: "assistant",
    content: "#trip asks: when?",
    createdAt: at(1),
    metadata: JSON.stringify({ prompt: threadQuestionPrompt([]), ...meta }),
  });
  const open = messagePromptOf(stored({ answered: false, selected: null }))!;
  assert.deepEqual(open.prompt.buttons, []);
  assert.deepEqual(open.prompt.input, { placeholder: "Type an answer" });
  assert.equal(open.text, null);
  // A typed answer is kept beside `selected: null`.
  const typed = messagePromptOf(
    stored({ answered: true, selected: null, answeredText: "Friday" }),
  )!;
  assert.equal(typed.text, "Friday");
  assert.equal(typed.selected, null);
  // No buttons and no field asks nothing: it is no prompt.
  const { input: _none, ...noInput } = threadQuestionPrompt([]);
  assert.equal(
    messagePromptOf({ ...stored({}), metadata: JSON.stringify({ prompt: noInput }) }),
    null,
  );
});
