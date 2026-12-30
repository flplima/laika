import { describe, expect, it } from "vitest";
import type { MessageCreatedData } from "@laika/shared/events";
import { approvalPrompt } from "../actions/actions.actions";
import { notificationPolicy, type PushDevice } from "./push.policy";

const apns = (deviceToken: string) => ({ platform: "apns" as const, deviceToken });
const web = (endpoint: string) => ({ endpoint, keys: { p256dh: "p", auth: "a" } });

const message = (data: Partial<MessageCreatedData> = {}) => ({
  id: "m1",
  data: { content: "Hi", role: "assistant" as const, ...data },
});

const decide = (devices: PushDevice[], present: string[] = [], msg = message()) =>
  notificationPolicy({ devices, isPresent: (id) => present.includes(id), message: msg });

describe("notificationPolicy", () => {
  it("no devices: nobody", () => {
    expect(decide([])).toEqual({ send: [], skipped: 0 });
  });

  it("an absent device gets it", () => {
    expect(decide([["phone", apns("t1"), "01"]])).toEqual({
      send: [["phone", apns("t1")]],
      skipped: 0,
    });
  });

  it("a present device gets none", () => {
    expect(decide([["phone", apns("t1"), "01"]], ["phone"])).toEqual({ send: [], skipped: 1 });
  });

  it("an approval follows the same rule: an open app gets none", () => {
    const out = decide([["phone", apns("t1"), "01"]], ["phone"], message({ prompt: approvalPrompt() }));
    expect(out).toEqual({ send: [], skipped: 1 });
  });

  it("several devices: each decides for itself", () => {
    const out = decide(
      [
        ["phone", apns("t1"), "01"],
        ["tab", web("https://push.example/1"), "02"],
        ["mac", apns("t2"), "03"],
      ],
      ["tab"],
    );
    expect(out.send.map(([id]) => id).sort()).toEqual(["mac", "phone"]);
    expect(out.skipped).toBe(1);
  });

  it("one push per device, to its newest clientId", () => {
    const out = decide([
      ["lynx_old", apns("phone"), "01"],
      ["ios_new", apns("phone"), "02"],
      ["laptop", apns("mac"), "01"],
    ]);
    expect(out.send.map(([id]) => id).sort()).toEqual(["ios_new", "laptop"]);
  });

  it("skips a device when any of its clientIds has the app open", () => {
    const out = decide(
      [
        ["lynx_old", apns("phone"), "01"],
        ["ios_new", apns("phone"), "02"],
      ],
      ["lynx_old"],
    );
    expect(out).toEqual({ send: [], skipped: 1 });
  });
});
