import assert from "node:assert/strict";
import { test } from "node:test";

import { callInvitePrompt, questionPrompt } from "./message.prompt";
import {
  APPROVAL_CATEGORY,
  PUSH_CATEGORIES,
  pushButtonForAction,
  pushButtonsOf,
} from "./push.categories";

const approval = {
  ...questionPrompt(["Approve", "Deny"]),
  kind: "approval",
  match: "exact" as const,
  buttons: [
    { id: "approve", label: "Approve", role: "approve" },
    { id: "deny", label: "Deny", role: "deny" },
  ],
  pushCategory: APPROVAL_CATEGORY,
};

test("category ids and action ids are unique, and an action id means one thing", () => {
  const ids = PUSH_CATEGORIES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  const byAction = new Map<string, string>();
  for (const c of PUSH_CATEGORIES) {
    const own = c.actions.map((a) => a.actionId);
    assert.equal(new Set(own).size, own.length);
    for (const a of c.actions) {
      const seen = byAction.get(a.actionId);
      assert.ok(seen === undefined || seen === a.role, a.actionId);
      byAction.set(a.actionId, a.role);
    }
  }
});

test("an approval's notification has Approve and Deny, by button id", () => {
  assert.deepEqual(pushButtonsOf(approval), [
    { actionId: "LAIKA_APPROVE", buttonId: "approve", label: "Approve", role: "approve" },
    { actionId: "LAIKA_DENY", buttonId: "deny", label: "Deny", role: "deny" },
  ]);
});

test("with Always allow on the card, the notification still has exactly Approve and Deny", () => {
  const three = {
    ...approval,
    buttons: [...approval.buttons, { id: "always", label: "Always allow", role: "always" }],
  };
  assert.deepEqual(pushButtonsOf(three), pushButtonsOf(approval));
  assert.deepEqual(
    pushButtonsOf(three)?.map((b) => b.buttonId),
    ["approve", "deny"],
  );
});

test("an invitation's buttons carry its own labels", () => {
  const invite = {
    mode: "review",
    title: "Review",
    answer: "Let's go",
    snooze: "In 10 min",
    decline: "No",
  };
  assert.deepEqual(
    pushButtonsOf(callInvitePrompt(invite))?.map((b) => [b.actionId, b.buttonId, b.label]),
    [
      ["LAIKA_INVITE_ANSWER", "answer", "Let's go"],
      ["LAIKA_INVITE_SNOOZE", "snooze", "In 10 min"],
      ["LAIKA_INVITE_DECLINE", "decline", "No"],
    ],
  );
  assert.equal(pushButtonsOf(callInvitePrompt({ ...invite, snooze: null }))?.length, 2);
});

test("no category, an unknown one, or a missing button: no buttons", () => {
  assert.equal(pushButtonsOf(questionPrompt(["Yes", "No"])), null);
  assert.equal(pushButtonsOf({ ...approval, pushCategory: "NOPE" }), null);
  assert.equal(
    pushButtonsOf({ ...approval, buttons: [{ id: "approve", label: "Approve", role: "approve" }] }),
    null,
  );
});

test("a tapped action finds its button in the notification's data", () => {
  const buttons = pushButtonsOf(approval);
  assert.deepEqual(pushButtonForAction(buttons, "LAIKA_DENY"), {
    actionId: "LAIKA_DENY",
    buttonId: "deny",
    label: "Deny",
    role: "deny",
  });
  assert.equal(pushButtonForAction(buttons, "LAIKA_INVITE_ANSWER"), null);
  assert.equal(pushButtonForAction("x", "LAIKA_DENY"), null);
  assert.equal(pushButtonForAction([{ actionId: "LAIKA_DENY" }], "LAIKA_DENY"), null);
});
