/**
 * Push subscriptions replicate through the event log; sending stays a
 * reaction of the reply's origin.
 */
import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import { MessageCreatedEvent, PushSubscriptionChangedEvent } from "@laika/shared/events";
import { Events } from "../events/events.service";
import { isSensitiveEvent } from "../events/events.sensitive";
import { PushSubscriberLive } from "../plugins/push-subscriber";
import { Push, recipients, type PushPayload } from "./push.service";
import { fromPeer, idAt, runWith, settle, tmpDir } from "../tests/state-harness";

const apns = (deviceToken: string) => ({ platform: "apns" as const, deviceToken });

const withLegacyPath = async <A>(file: string, f: () => Promise<A>): Promise<A> => {
  const before = process.env.PUSH_SUBSCRIPTIONS_PATH;
  process.env.PUSH_SUBSCRIPTIONS_PATH = file;
  try {
    return await f();
  } finally {
    if (before === undefined) delete process.env.PUSH_SUBSCRIPTIONS_PATH;
    else process.env.PUSH_SUBSCRIPTIONS_PATH = before;
  }
};

describe("Push subscriptions", () => {
  it("is a sensitive event type", () => {
    expect(isSensitiveEvent(PushSubscriptionChangedEvent.type)).toBe(true);
  });

  it("applies local and replicated changes, last write wins", async () => {
    const dir = tmpDir("push");
    const now = Date.now();
    const out = await withLegacyPath(path.join(dir, "none.json"), () =>
      runWith(
        dir,
        Push.Default,
        Effect.gen(function* () {
          const push = yield* Push;
          const events = yield* Events;
          yield* push.subscribe("phone", apns("t1"));
          const local = yield* push.listSubscribers();
          yield* events.absorb(
            fromPeer(idAt(now + 60_000, 2), PushSubscriptionChangedEvent.type, {
              clientId: "laptop",
              subscription: apns("t2"),
            }),
          );
          // An unsubscribe older than the subscribe, arriving late: ignored.
          yield* events.absorb(
            fromPeer(idAt(now + 60_000, 1), PushSubscriptionChangedEvent.type, {
              clientId: "laptop",
              subscription: null,
            }),
          );
          yield* settle;
          const replicated = yield* push.listSubscribers();
          yield* push.unsubscribe("phone");
          return { local, replicated, after: yield* push.listSubscribers() };
        }),
      ),
    );
    expect(out.local).toEqual(["phone"]);
    expect(out.replicated.sort()).toEqual(["laptop", "phone"]);
    expect(out.after).toEqual(["laptop"]);
  });

  it("backfills the legacy JSON file once and rebuilds from the log at boot", async () => {
    const dir = tmpDir("push");
    const file = path.join(dir, "push-subscriptions.json");
    fs.writeFileSync(file, JSON.stringify({ phone: apns("t1") }));
    const boot = () =>
      withLegacyPath(file, () =>
        runWith(dir, Push.Default, Effect.gen(function* () {
          return yield* (yield* Push).listSubscribers();
        })),
      );
    expect(await boot()).toEqual(["phone"]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.migrated`)).toBe(true);
    expect(await boot()).toEqual(["phone"]);
  });

  it("only the reply's origin sends the notification", async () => {
    const sent: PushPayload[] = [];
    const FakePush = Layer.succeed(Push)({
      sendToAll: (payload: PushPayload) => Effect.sync(() => void sent.push(payload)),
    } as unknown as Push["Service"]);
    const now = Date.now();
    await runWith(
      tmpDir("push"),
      PushSubscriberLive.pipe(Layer.provideMerge(FakePush)),
      Effect.gen(function* () {
        const events = yield* Events;
        // PushSubscriberLive forks its subscription; let it register.
        yield* settle;
        yield* events.absorb(
          fromPeer(idAt(now, 1), MessageCreatedEvent.type, {
            role: "assistant",
            content: "from node-b",
            type: "text",
          }),
        );
        yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { role: "assistant", content: "from here", type: "text" },
        });
        yield* settle;
      }),
    );
    expect(sent.map((p) => p.body)).toEqual(["from here"]);
  });

  it("sends one push per device, to its newest clientId", () => {
    const out = recipients(
      [
        ["lynx_old", apns("phone"), "01"],
        ["ios_new", apns("phone"), "02"],
        ["laptop", apns("mac"), "01"],
      ],
      () => false,
    );
    expect(out.send.map(([id]) => id).sort()).toEqual(["ios_new", "laptop"]);
  });

  it("skips a device when any of its clientIds has the app open", () => {
    const out = recipients(
      [
        ["lynx_old", apns("phone"), "01"],
        ["ios_new", apns("phone"), "02"],
      ],
      (id) => id === "lynx_old",
    );
    expect(out).toEqual({ send: [], skipped: 1 });
  });

  it("subscribing drops the device's older clientIds", async () => {
    const dir = tmpDir("push");
    const out = await withLegacyPath(path.join(dir, "none.json"), () =>
      runWith(
        dir,
        Push.Default,
        Effect.gen(function* () {
          const push = yield* Push;
          yield* push.subscribe("lynx_old", apns("phone"));
          yield* push.subscribe("laptop", apns("mac"));
          yield* push.subscribe("ios_new", apns("phone"));
          return yield* push.listSubscribers();
        }),
      ),
    );
    expect(out.sort()).toEqual(["ios_new", "laptop"]);
  });
});
