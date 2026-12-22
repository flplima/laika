import { apnsBody } from "../core/apns";
import { inviteMessage, normalizeInviteOptions } from "../calls/calls.invites";
import {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
  pushPayloadFor,
} from "./push-subscriber";

const invitation = (options: Parameters<typeof normalizeInviteOptions>[1]) => {
  const normal = normalizeInviteOptions("Weekly review", options);
  if (!normal.ok) throw new Error(normal.error);
  return inviteMessage(
    { mode: "coach__review", title: "Weekly review", answer: normal.answer, decline: normal.decline },
    normal.state,
  );
};

describe("the push for an assistant message", () => {
  it("an ordinary message: title, body and its id, no category", () => {
    const payload = pushPayloadFor(
      "m1",
      { content: "Done.", role: "assistant", type: "text", metadata: null },
      "node-a",
    );
    expect(payload).toEqual({ title: "Laika", body: "Done.", data: { messageId: "m1" } });
    expect(apnsBody(payload)).toEqual({
      aps: { alert: { title: "Laika", body: "Done." }, sound: "default" },
      data: { messageId: "m1" },
    });
  });

  it("an invitation with a snooze: its category, its labels and the node that sent it", () => {
    const payload = pushPayloadFor(
      "m2",
      invitation({ answer: "Sim", snooze: "Depois", decline: "Agora não" }),
      "node-a",
    );
    expect(payload.category).toBe(CALL_INVITE_CATEGORY);
    expect(payload.data).toEqual({
      messageId: "m2",
      node: "node-a",
      callInvite: { answer: "Sim", snooze: "Depois", decline: "Agora não" },
    });
    // Still an ordinary alert: no critical sound, no VoIP.
    expect(apnsBody(payload)).toEqual({
      aps: {
        alert: { title: "Laika", body: "Weekly review: ready when you are." },
        sound: "default",
        category: CALL_INVITE_CATEGORY,
      },
      data: payload.data,
    });
  });

  it("an invitation with no snooze left: the category without Later", () => {
    const payload = pushPayloadFor("m3", invitation({ maxSnoozes: 0 }), "node-b");
    expect(payload.category).toBe(CALL_INVITE_NO_SNOOZE_CATEGORY);
    expect(payload.data).toEqual({
      messageId: "m3",
      node: "node-b",
      callInvite: { answer: "Answer", snooze: null, decline: "Not now" },
    });
  });

  it("a long text is clipped as before", () => {
    const payload = pushPayloadFor(
      "m4",
      { content: "x".repeat(150), role: "assistant", type: "text", metadata: null },
      "n",
    );
    expect(payload.body).toBe(`${"x".repeat(100)}…`);
  });
});
