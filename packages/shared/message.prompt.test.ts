/**
 * The prompt presets a message's older wire fields derive, and the one check
 * every answer goes through (`acceptAnswer`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  acceptAnswer,
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
  DEFAULT_CALL_INVITE_TIMEOUT_MS,
  DEFAULT_QUESTION_TIMEOUT_MS,
  promptDeadline,
  promptOf,
  questionPrompt,
  DEFAULT_THREAD_QUESTION_TIMEOUT_MS,
  MAX_THREAD_QUESTION_TIMEOUT_MS,
  threadQuestionPrompt,
  type MessagePrompt,
} from "./message.prompt";

const invite = { mode: "p__t", title: "T", answer: "Answer", snooze: "Later", decline: "Not now" };

test("promptOf: no buttons, no prompt", () => {
  assert.equal(promptOf({}), null);
  assert.equal(promptOf({ actions: [] }), null);
});

test("promptOf: actions derive the loose preset, ids by position", () => {
  const p = promptOf({ actions: ["Yes", "No"] })!;
  assert.equal(p.kind, "question");
  assert.deepEqual(p.buttons, [
    { id: "0", label: "Yes" },
    { id: "1", label: "No" },
  ]);
  assert.equal(p.match, "loose");
  assert.equal(p.closedByOtherMessages, true);
  assert.equal(p.firstAnswerWins, false);
  assert.equal(p.lateAnswersIgnored, false);
  assert.equal(p.cancelledByHandlerFailure, true);
  assert.equal(p.capturesComposer, true);
  assert.equal(p.answerableAfterReload, false);
  assert.equal(p.timeoutMs, DEFAULT_QUESTION_TIMEOUT_MS);
  assert.equal(p.pushCategory, null);
  assert.equal(promptOf({ actions: ["Yes"], answerTimeoutMs: 5000 })!.timeoutMs, 5000);
  assert.equal(promptOf({ actions: ["Yes"], answerTimeoutMs: 0 })!.timeoutMs, DEFAULT_QUESTION_TIMEOUT_MS);
});

test("promptOf: callInvite derives the strict preset over actions, ids by role", () => {
  const p = promptOf({ actions: ["Answer", "Later", "Not now"], callInvite: invite, answerTimeoutMs: 30 * 60_000 })!;
  assert.equal(p.kind, "callInvite");
  assert.deepEqual(p.buttons, [
    { id: "answer", label: "Answer", role: "answer" },
    { id: "snooze", label: "Later", role: "snooze" },
    { id: "decline", label: "Not now", role: "decline" },
  ]);
  assert.equal(p.match, "exact");
  assert.equal(p.closedByOtherMessages, false);
  assert.equal(p.firstAnswerWins, true);
  assert.equal(p.lateAnswersIgnored, true);
  assert.equal(p.cancelledByHandlerFailure, false);
  assert.equal(p.capturesComposer, true);
  assert.equal(p.answerableAfterReload, true);
  assert.equal(p.timeoutMs, 30 * 60_000);
  assert.equal(p.pushCategory, CALL_INVITE_CATEGORY);
  const noSnooze = promptOf({ callInvite: { ...invite, snooze: null } })!;
  assert.deepEqual(noSnooze.buttons.map((b) => b.id), ["answer", "decline"]);
  assert.equal(noSnooze.pushCategory, CALL_INVITE_NO_SNOOZE_CATEGORY);
  assert.equal(noSnooze.timeoutMs, DEFAULT_CALL_INVITE_TIMEOUT_MS);
});

test("promptOf: an explicit prompt wins over both", () => {
  const explicit: MessagePrompt = { ...questionPrompt(["Approve", "Reject"]), kind: "approval", match: "exact" };
  assert.equal(promptOf({ prompt: explicit, actions: ["x"], callInvite: invite }), explicit);
});

test("promptDeadline: from the asking time", () => {
  assert.equal(promptDeadline(questionPrompt(["a"], 1000), 5), 1005);
});

const strict = promptOf({ callInvite: invite })!;
const loose = questionPrompt(["Yes", "No"]);
const open = { answered: false, deadline: 1000 };

test("acceptAnswer: an exact prompt takes its own labels and ids, and null", () => {
  assert.deepEqual(acceptAnswer(strict, open, { selected: "Later" }, 0), {
    accepted: true,
    button: { id: "snooze", label: "Later", role: "snooze" },
  });
  assert.equal(acceptAnswer(strict, open, { selected: null, buttonId: "answer" }, 0).accepted, true);
  assert.equal(acceptAnswer(strict, open, { selected: "Answer", buttonId: "answer" }, 0).accepted, true);
  assert.deepEqual(acceptAnswer(strict, open, { selected: null }, 0), { accepted: true, button: null });
});

test("acceptAnswer: an exact prompt rejects a button it does not have", () => {
  const unknown = { accepted: false, reason: "unknown_button" };
  assert.deepEqual(acceptAnswer(strict, open, { selected: "Maybe" }, 0), unknown);
  assert.deepEqual(acceptAnswer(strict, open, { selected: null, buttonId: "nope" }, 0), unknown);
  // The id and the label disagree.
  assert.deepEqual(acceptAnswer(strict, open, { selected: "Not now", buttonId: "answer" }, 0), unknown);
});

test("acceptAnswer: first answer wins, late answers are ignored, as the policy says", () => {
  assert.deepEqual(acceptAnswer(strict, { answered: true, deadline: 1000 }, { selected: "Answer" }, 0), {
    accepted: false,
    reason: "already_answered",
  });
  assert.deepEqual(acceptAnswer(strict, open, { selected: "Answer" }, 1000), { accepted: false, reason: "late" });
});

test("acceptAnswer: a loose prompt takes anything, any time", () => {
  assert.deepEqual(acceptAnswer(loose, open, { selected: "whatever" }, 0), { accepted: true, button: null });
  assert.deepEqual(acceptAnswer(loose, { answered: true, deadline: 0 }, { selected: "No" }, 5000), {
    accepted: true,
    button: { id: "1", label: "No" },
  });
});

test("threadQuestionPrompt: exact, first answer only, a card with a text field", () => {
  const p = threadQuestionPrompt(["Keep", "Drop"], 60_000);
  assert.equal(p.kind, "threadQuestion");
  assert.deepEqual(p.buttons, [
    { id: "0", label: "Keep" },
    { id: "1", label: "Drop" },
  ]);
  assert.equal(p.match, "exact");
  assert.equal(p.closedByOtherMessages, false);
  assert.equal(p.firstAnswerWins, true);
  assert.equal(p.lateAnswersIgnored, true);
  assert.equal(p.cancelledByHandlerFailure, false);
  assert.equal(p.capturesComposer, false);
  assert.equal(p.answerableAfterReload, true);
  assert.equal(p.timeoutMs, 60_000);
  assert.equal(p.pushCategory, null);
  assert.deepEqual(p.input, { placeholder: "Type an answer" });
  assert.equal(threadQuestionPrompt([]).timeoutMs, DEFAULT_THREAD_QUESTION_TIMEOUT_MS);
  assert.equal(threadQuestionPrompt([], 48 * 3_600_000).timeoutMs, MAX_THREAD_QUESTION_TIMEOUT_MS);
});

test("promptOf: an explicit prompt with no buttons asks something only with input", () => {
  const free = threadQuestionPrompt([]);
  assert.equal(promptOf({ prompt: free }), free);
  const { input: _input, ...bare } = free;
  assert.equal(promptOf({ prompt: bare }), null);
});

test("acceptAnswer: a typed answer goes to a prompt with input only", () => {
  const withInput = threadQuestionPrompt(["Keep", "Drop"]);
  const onlyInput = threadQuestionPrompt([]);
  const state = { answered: false, deadline: 1000 };
  assert.deepEqual(acceptAnswer(withInput, state, { selected: null, text: "  maybe  " }, 0), {
    accepted: true,
    button: null,
    text: "maybe",
  });
  assert.deepEqual(acceptAnswer(onlyInput, state, { selected: null, text: "yes" }, 0), {
    accepted: true,
    button: null,
    text: "yes",
  });
  // Buttons still answer it; a button and text is a button.
  assert.deepEqual(acceptAnswer(withInput, state, { selected: "Drop", buttonId: "1", text: "x" }, 0), {
    accepted: true,
    button: { id: "1", label: "Drop" },
  });
  // A prompt without input refuses a typed answer.
  assert.deepEqual(acceptAnswer(strict, open, { selected: null, text: "hi" }, 0), {
    accepted: false,
    reason: "no_input",
  });
  // Blank text is no typed answer: a dismissal.
  assert.deepEqual(acceptAnswer(onlyInput, state, { selected: null, text: "   " }, 0), {
    accepted: true,
    button: null,
  });
  // Its own rules still apply.
  assert.deepEqual(acceptAnswer(withInput, { answered: true, deadline: 1000 }, { selected: null, text: "a" }, 0), {
    accepted: false,
    reason: "already_answered",
  });
  assert.deepEqual(acceptAnswer(withInput, state, { selected: null, text: "a" }, 1000), {
    accepted: false,
    reason: "late",
  });
  // Any other button name is still unknown, with no buttons too.
  assert.deepEqual(acceptAnswer(onlyInput, state, { selected: "Yes" }, 0), {
    accepted: false,
    reason: "unknown_button",
  });
});
