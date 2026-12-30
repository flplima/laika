import { describe, expect, it } from "vitest";
import type { MessageCreatedData } from "@laika/shared/events";
import { promptDeadline, questionPrompt } from "@laika/shared/message.prompt";
import { APPROVAL_CATEGORY, pushButtonsOf } from "@laika/shared/push.categories";
import { approvalPrompt, cardContent } from "../actions/actions.actions";
import { inviteMessage, normalizeInviteOptions } from "../calls/calls.invites";
import {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
  MAIN_THREAD_ID,
  pushPayloadFor,
} from "./push-subscriber";

const ASKED = 1_700_000_000_000;

const invitation = (options: Parameters<typeof normalizeInviteOptions>[1]) => {
  const normal = normalizeInviteOptions("Weekly review", options);
  if (!normal.ok) throw new Error(normal.error);
  return inviteMessage(
    { mode: "coach__review", title: "Weekly review", answer: normal.answer, decline: normal.decline },
    normal.state,
  );
};

const text = (content: string, extra: Partial<MessageCreatedData> = {}): MessageCreatedData => ({
  content,
  role: "assistant",
  type: "text",
  metadata: null,
  ...extra,
});

describe("the push for an assistant message", () => {
  it("an ordinary message: title, body, its id, its collapse id and the main thread", () => {
    expect(pushPayloadFor("m1", text("Done."), "node-a", ASKED)).toEqual({
      title: "Laika",
      body: "Done.",
      collapseId: "m1",
      threadId: MAIN_THREAD_ID,
      data: { messageId: "m1" },
    });
  });

  it("a message of an agent thread groups under that thread", () => {
    const payload = pushPayloadFor("m1", text("Done.", { metadata: { threadId: "t-7" } }), "n", ASKED);
    expect(payload.threadId).toBe("t-7");
  });

  it("an approval: its category, its buttons, the node, its deadline, one line", () => {
    const prompt = approvalPrompt();
    const content = cardContent("delete_task", { id: 42, title: "Buy\nmilk" });
    const payload = pushPayloadFor("m2", text(content, { prompt }), "node-a", ASKED);
    expect(payload.category).toBe(APPROVAL_CATEGORY);
    expect(payload.data).toEqual({ messageId: "m2", node: "node-a", buttons: pushButtonsOf(prompt) });
    expect(payload.data?.["buttons"]).toEqual([
      { actionId: "LAIKA_APPROVE", buttonId: "approve", label: "Approve", role: "approve" },
      { actionId: "LAIKA_DENY", buttonId: "deny", label: "Deny", role: "deny" },
    ]);
    expect(payload.body).toBe("Approve delete_task? id: 42 · title: Buy milk");
    expect(payload.timeSensitive).toBe(true);
    expect(payload.expiresAt).toBe(promptDeadline(prompt, ASKED));
  });

  it("a long approval is clipped", () => {
    const content = cardContent("write_file", { body: "x".repeat(300) });
    const payload = pushPayloadFor("m2", text(content, { prompt: approvalPrompt() }), "n", ASKED);
    expect(payload.body).toHaveLength(101);
    expect(payload.body.endsWith("…")).toBe(true);
  });

  it("an invitation with a snooze: its buttons AND the old callInvite labels", () => {
    const message = invitation({ answer: "Sim", snooze: "Depois", decline: "Agora não" });
    const payload = pushPayloadFor("m3", message, "node-a", ASKED);
    expect(payload.category).toBe(CALL_INVITE_CATEGORY);
    expect(payload.data).toEqual({
      messageId: "m3",
      node: "node-a",
      buttons: [
        { actionId: "LAIKA_INVITE_ANSWER", buttonId: "answer", label: "Sim", role: "answer" },
        { actionId: "LAIKA_INVITE_SNOOZE", buttonId: "snooze", label: "Depois", role: "snooze" },
        { actionId: "LAIKA_INVITE_DECLINE", buttonId: "decline", label: "Agora não", role: "decline" },
      ],
      callInvite: { answer: "Sim", snooze: "Depois", decline: "Agora não" },
    });
  });

  it("an invitation with no snooze left: the category without Later", () => {
    const payload = pushPayloadFor("m4", invitation({ maxSnoozes: 0 }), "node-b", ASKED);
    expect(payload.category).toBe(CALL_INVITE_NO_SNOOZE_CATEGORY);
    expect(payload.data?.["callInvite"]).toEqual({ answer: "Answer", snooze: null, decline: "Not now" });
    expect((payload.data?.["buttons"] as unknown[]).length).toBe(2);
  });

  it("a plain question: time-sensitive with its deadline, but no category or buttons", () => {
    const payload = pushPayloadFor("m5", text("Tea?", { actions: ["Yes", "No"] }), "n", ASKED);
    expect(payload.category).toBeUndefined();
    expect(payload.data).toEqual({ messageId: "m5" });
    expect(payload.timeSensitive).toBe(true);
    expect(payload.expiresAt).toBe(ASKED + 10 * 60_000);
  });

  it("a prompt whose category lacks one of its buttons goes plain", () => {
    const prompt = { ...questionPrompt(["Approve"]), pushCategory: APPROVAL_CATEGORY };
    const payload = pushPayloadFor("m6", text("Ok?", { prompt }), "n", ASKED);
    expect(pushButtonsOf(prompt)).toBeNull();
    expect(payload.category).toBeUndefined();
    expect(payload.data).toEqual({ messageId: "m6" });
  });

  it("a long text is clipped as before", () => {
    expect(pushPayloadFor("m7", text("x".repeat(150)), "n", ASKED).body).toBe(`${"x".repeat(100)}…`);
  });
});
