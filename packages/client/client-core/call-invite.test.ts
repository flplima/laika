/**
 * A call invitation: where it stands, which tap answers it, and the host
 * seam that starts the call on that tap and on nothing else.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CallInvite } from "@laika/shared/call";

import type { AppHost } from "./app-machine";
import type { TaggedMessage } from "./app/app.events";
import type { CallHost } from "./call-machine";
import { linkCallInvites } from "./call-machine";
import {
  callInviteOf,
  callInviteStatus,
  invitationAnsweredBy,
} from "./call-invite";
import { openPromptDeadlines } from "./message-prompt";
import { DEFAULT_CALL_INVITE_TIMEOUT_MS } from "@laika/shared/message.prompt";
import {
  actions,
  computeComposerMode,
  initialContext,
} from "./app/app.actions";

const INVITE: CallInvite = {
  mode: "demo__review",
  title: "Weekly review",
  answer: "Answer",
  snooze: "In 10 min",
  decline: "Not now",
};

const message = (
  id: string,
  meta: Record<string, unknown>,
  role = "assistant",
) => ({
  id,
  role,
  type: "text",
  content: "Time for the weekly review?",
  createdAt: new Date(0).toISOString(),
  metadata: JSON.stringify(meta),
});

const open = (id = "m1") =>
  message(id, {
    actions: [INVITE.answer, INVITE.snooze, INVITE.decline],
    answered: false,
    selected: null,
    callInvite: INVITE,
  });

const settled = (selected: string | null) =>
  message("m1", {
    actions: [INVITE.answer, INVITE.snooze, INVITE.decline],
    answered: true,
    selected,
    callInvite: INVITE,
  });

test("an invitation says where it stands", () => {
  assert.equal(callInviteOf(open())?.outcome, "open");
  assert.equal(callInviteOf(settled("Answer"))?.outcome, "answered");
  assert.equal(callInviteOf(settled("In 10 min"))?.outcome, "snoozed");
  assert.equal(callInviteOf(settled("Not now"))?.outcome, "declined");
  assert.equal(callInviteOf(settled(null))?.outcome, "expired");
  assert.equal(callInviteStatus(callInviteOf(open())!), null);
  assert.equal(callInviteStatus(callInviteOf(settled(null))!), "Missed: no answer");
  assert.equal(callInviteStatus(callInviteOf(settled("Not now"))!), "✕ Not now");
});

test("only an assistant message with a well-formed invite is one", () => {
  assert.equal(callInviteOf(message("m", { actions: ["a"] })), null);
  assert.equal(callInviteOf(message("m", { callInvite: { mode: 3 } })), null);
  assert.equal(
    callInviteOf(message("m", { callInvite: INVITE }, "user")),
    null,
  );
  assert.equal(callInviteOf({ role: "assistant", metadata: "{" }), null);
  const noSnooze = callInviteOf(
    message("m", { callInvite: { ...INVITE, snooze: null } }),
  );
  assert.equal(noSnooze?.invite.snooze, null);
});

test("only a tap on the answer of an open invitation answers it", () => {
  const tap = (option: string, messageId = "m1"): TaggedMessage => ({
    _tag: "TappedQuestionOption",
    messageId,
    option,
  });
  assert.deepEqual(invitationAnsweredBy([open()], tap("Answer")), INVITE);
  assert.equal(invitationAnsweredBy([open()], tap("In 10 min")), null);
  assert.equal(invitationAnsweredBy([open()], tap("Not now")), null);
  assert.equal(invitationAnsweredBy([open()], tap("Answer", "other")), null);
  assert.equal(invitationAnsweredBy([settled("Answer")], tap("Answer")), null);
  assert.equal(
    invitationAnsweredBy([open()], { _tag: "SubmittedDraft" }),
    null,
  );
});

const fakeHosts = (messages: ReadonlyArray<ReturnType<typeof open>>) => {
  const appSent: TaggedMessage[] = [];
  const callSent: TaggedMessage[] = [];
  const app = {
    model: () => ({ messages }),
    send: (m: TaggedMessage) => appSent.push(m),
    subscribe: () => ({ unsubscribe() {} }),
    stop: () => {},
  } as unknown as AppHost;
  const call = {
    send: (m: TaggedMessage) => callSent.push(m),
  } as unknown as CallHost;
  return { linked: linkCallInvites(app, call), appSent, callSent };
};

test("the answer goes to the server as a reply and starts the call", () => {
  const { linked, appSent, callSent } = fakeHosts([open()]);
  const answer = {
    _tag: "TappedQuestionOption",
    messageId: "m1",
    option: "Answer",
  };
  linked.send(answer, { userInput: true });
  assert.deepEqual(appSent, [answer]);
  assert.deepEqual(callSent, [
    { _tag: "AnsweredCallInvite", modeId: "demo__review", title: "Weekly review" },
  ]);
});

test("snooze, decline and every other Msg start no call", () => {
  const { linked, appSent, callSent } = fakeHosts([open()]);
  for (const option of ["In 10 min", "Not now"]) {
    linked.send({ _tag: "TappedQuestionOption", messageId: "m1", option });
  }
  linked.send({ _tag: "ReceivedMessageFromServer", message: open("m2") });
  linked.send({ _tag: "DismissedQuestion", messageId: "m1" });
  assert.equal(appSent.length, 4);
  assert.deepEqual(callSent, []);
});

const at = (id: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({
  ...open(id),
  createdAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
  metadata: JSON.stringify({ ...JSON.parse(open(id).metadata), ...extra }),
});
const NOW = Date.UTC(2026, 6, 2, 12, 0, 0);

test("an open invitation's deadline: its time plus answerTimeoutMs, 60 min by default", () => {
  assert.deepEqual(openPromptDeadlines([at("a", 10), at("b", 10, { answerTimeoutMs: 120_000 })]), [
    { id: "a", deadline: NOW - 10 * 60_000 + DEFAULT_CALL_INVITE_TIMEOUT_MS },
    { id: "b", deadline: NOW - 10 * 60_000 + 120_000 },
  ]);
  assert.deepEqual(openPromptDeadlines([settled("Answer")]), []);
});

test("an open invitation from before this session owns the bar, the newest first; a missed one does not", () => {
  const messages = [at("old", 30), at("new", 5)];
  const mode = computeComposerMode(messages as never, [], NOW, null);
  assert.equal(mode._tag, "AnsweringQuestion");
  assert.equal((mode as { messageId: string }).messageId, "new");

  const expired = actions.expireInvites({
    context: { ...initialContext, messages, serverInitializedAt: NOW } as never,
    event: { type: "CALL_INVITES_DUE", data: { now: NOW + 40 * 60_000 } },
  } as never) as { messages: typeof messages; composerMode: { _tag: string; messageId?: string } };
  assert.equal(callInviteOf(expired.messages[0]!)?.outcome, "expired");
  assert.equal(callInviteOf(expired.messages[1]!)?.outcome, "open");
  assert.equal(expired.composerMode.messageId, "new");
});
