import { describe, expect, it } from "vitest";
import { approvalPrompt } from "../actions/actions.actions";
import { pushPayloadFor } from "../plugins/push-subscriber";
import { apnsBody, apnsHeaders } from "./apns";
import { webPushOptions } from "./push.service";

const ASKED = 1_700_000_000_000;
const TOPIC = "com.example.laika";

describe("an APNs request", () => {
  it("a plain message: an alert, its collapse id and thread, no expiration", () => {
    const payload = pushPayloadFor(
      "0190a1b2-c3d4-7000-8000-000000000001",
      { content: "Done.", role: "assistant", type: "text", metadata: null },
      "node-a",
      ASKED,
    );
    expect(apnsHeaders(TOPIC, payload)).toEqual({
      "apns-topic": TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-collapse-id": "0190a1b2-c3d4-7000-8000-000000000001",
    });
    expect(apnsBody(payload)).toEqual({
      aps: { alert: { title: "Laika", body: "Done." }, sound: "default", "thread-id": "main" },
      data: { messageId: "0190a1b2-c3d4-7000-8000-000000000001" },
    });
  });

  it("a prompt: time-sensitive, its category, and it expires at its deadline", () => {
    const prompt = approvalPrompt();
    const payload = pushPayloadFor(
      "m2",
      { content: "Approve delete_task?", role: "assistant", type: "text", prompt },
      "node-a",
      ASKED,
    );
    expect(apnsHeaders(TOPIC, payload)).toEqual({
      "apns-topic": TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-collapse-id": "m2",
      "apns-expiration": String((ASKED + prompt.timeoutMs) / 1000),
    });
    expect(apnsBody(payload)).toEqual({
      aps: {
        alert: { title: "Laika", body: "Approve delete_task?" },
        sound: "default",
        category: "LAIKA_APPROVAL",
        "thread-id": "main",
        "interruption-level": "time-sensitive",
      },
      data: payload.data,
    });
  });

  it("a withdraw: a background push, priority 5, content-available and the message id", () => {
    const payload = { background: true as const, data: { withdraw: "m2" } };
    expect(apnsHeaders(TOPIC, payload)).toEqual({
      "apns-topic": TOPIC,
      "apns-push-type": "background",
      "apns-priority": "5",
    });
    expect(apnsBody(payload)).toEqual({ aps: { "content-available": 1 }, data: { withdraw: "m2" } });
  });
});

describe("a web push's options", () => {
  it("a prompt: TTL to its deadline, the message id as topic, high urgency", () => {
    const payload = pushPayloadFor(
      "0190a1b2-c3d4-7000-8000-000000000001",
      { content: "Tea?", role: "assistant", actions: ["Yes", "No"] },
      "n",
      ASKED,
    );
    expect(webPushOptions(payload, ASKED + 60_000)).toEqual({
      TTL: 9 * 60,
      topic: "0190a1b2c3d470008000000000000001",
      urgency: "high",
    });
  });

  it("a plain message: only the topic", () => {
    const payload = pushPayloadFor("m1", { content: "Hi", role: "assistant" }, "n", ASKED);
    expect(webPushOptions(payload, ASKED)).toEqual({ topic: "m1" });
  });
});
