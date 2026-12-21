/**
 * Invitations to a call on a test clock: the message, the three answers,
 * expiry, snoozes running out, no second invitation, restarts with a pending
 * snooze, and which server brings a snooze back.
 */
import type { CallInvite } from "@laika/shared/call";
import {
  CallEndedEvent,
  CallStartedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type MessageCreatedData,
} from "@laika/shared/events";
import { Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as fs from "node:fs";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { busLayer, fromPeer, idAt, tmpDir } from "../tests/state-harness";
import { inviteMessage, normalizeInviteOptions, snoozeWhen } from "./calls.invites";
import { CallInvites } from "./calls.invites.service";

const MODE = { id: "p__t", title: "Practice" };
const MIN = 60_000;

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
});

/**
 * Move the test clock, and `Date` with it (events are stamped with
 * `Date.now()`), letting the timer and the bus catch up.
 */
const pass = (ms: number) =>
  Effect.gen(function* () {
    yield* settle;
    vi.setSystemTime(Date.now() + ms);
    yield* TestClock.adjust(ms);
    yield* settle;
  });

type Svc = CallInvites["Service"];

/**
 * Run `body` with the service on a log in `dir` (node-a), the test clock set
 * to now. `seed` is appended to the log before the service boots.
 */
const withInvites = <A>(
  dir: string,
  body: (invites: Svc) => Effect.Effect<A, unknown, Events | EventLog>,
  opts: { seed?: ReadonlyArray<ServerEvent>; env?: Record<string, string> } = {},
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      const log = yield* EventLog;
      for (const event of opts.seed ?? []) {
        yield* (event.origin && event.origin !== "node-a"
          ? Effect.flatMap(Events, (e) => e.absorb(event as ServerEvent & { origin: string }))
          : log.append(event));
      }
      return yield* Effect.flatMap(CallInvites, body).pipe(
        Effect.provide(CallInvites.Default),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(busLayer(dir, { TZ: "", ...opts.env })),
      Effect.provide(TestClock.layer()),
    ) as Effect.Effect<A>,
  );

const invitations = Effect.gen(function* () {
  const log = yield* EventLog;
  const all = yield* Effect.orDie(log.all());
  return all.filter(
    (e) => e.type === MessageCreatedEvent.type && (e.data as MessageCreatedData).callInvite,
  ) as Array<ServerEvent<MessageCreatedData>>;
});

const assistantLines = Effect.gen(function* () {
  const log = yield* EventLog;
  const all = yield* Effect.orDie(log.all());
  return all
    .filter((e) => e.type === MessageCreatedEvent.type && !(e.data as MessageCreatedData).callInvite)
    .map((e) => (e.data as MessageCreatedData).content);
});

const select = (messageId: string, selected: string | null) =>
  Effect.flatMap(Events, (events) =>
    events.emit({ type: MessageActionSelectedEvent.type, data: { messageId, selected } }),
  );

const stateOf = (e: ServerEvent<MessageCreatedData>) =>
  (e.data.metadata as { callInviteState: { snoozesLeft: number; snoozedFrom?: string } })
    .callInviteState;

let dir: string;
beforeEach(() => {
  dir = tmpDir("invites");
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("ctx.call.invite: the message", () => {
  it("is one assistant message with the invitation, three buttons and the expiry", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        const result = yield* invites.invite(MODE);
        return { result, sent: yield* invitations };
      }),
    );
    expect(out.result).toEqual({ sent: true, messageId: out.sent[0]!.id });
    expect(out.sent).toHaveLength(1);
    const data = out.sent[0]!.data;
    expect(data.role).toBe("assistant");
    expect(data.content).toBe("Practice: ready when you are.");
    expect(data.actions).toEqual(["Answer", "Later", "Not now"]);
    expect(data.answerTimeoutMs).toBe(60 * MIN);
    expect(data.callInvite).toEqual({
      mode: "p__t",
      title: "Practice",
      answer: "Answer",
      snooze: "Later",
      decline: "Not now",
    } satisfies CallInvite);
  });

  it("takes the plugin's own text and labels; maxSnoozes 0 has no snooze button", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        yield* invites.invite(MODE, {
          text: "Vamos praticar?",
          answer: "Atender",
          decline: "Agora não",
          maxSnoozes: 0,
          expiresMinutes: 20,
        });
        return yield* invitations;
      }),
    );
    const data = out[0]!.data;
    expect(data.content).toBe("Vamos praticar?");
    expect(data.actions).toEqual(["Atender", "Agora não"]);
    expect(data.callInvite?.snooze).toBeNull();
    expect(data.answerTimeoutMs).toBe(20 * MIN);
  });

  it("refuses options out of range", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.flip(invites.invite(MODE, { snoozeMinutes: 0 })),
    );
    expect(out._tag).toBe("CallInviteError");
    expect(out.message).toMatch(/snoozeMinutes/);
  });
});

describe("ctx.call.invite: no second invitation", () => {
  it("while one to the same mode is open, and again once it expired", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        yield* invites.invite(MODE);
        const second = yield* invites.invite(MODE);
        const other = yield* invites.invite({ id: "p__other", title: "Other" });
        yield* pass(61 * MIN);
        const later = yield* invites.invite(MODE);
        return { second, other: other.sent, later: later.sent, count: (yield* invitations).length };
      }),
    );
    expect(out.second).toEqual({ sent: false, reason: "open" });
    expect(out.other).toBe(true);
    expect(out.later).toBe(true);
    expect(out.count).toBe(3);
  });

  it("while a call is on this server", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        const events = yield* Events;
        const data = { callId: "c1", mode: "p__x", title: "X", startedAt: 0, durationSec: 60 };
        yield* events.emit({ type: CallStartedEvent.type, data });
        yield* settle;
        const during = yield* invites.invite(MODE);
        yield* events.emit({
          type: CallEndedEvent.type,
          data: { ...data, reason: "user", bookmarks: [] },
        });
        yield* settle;
        const after = yield* invites.invite(MODE);
        return { during, after: after.sent };
      }),
    );
    expect(out.during).toEqual({ sent: false, reason: "call_live" });
    expect(out.after).toBe(true);
  });
});

describe("the three answers", () => {
  it.each([
    ["answer", "Answer"],
    ["decline", "Not now"],
    ["no answer (expired)", null],
  ] as const)("%s: nothing more is sent, ever", async (_, selected) => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        const sent = yield* invites.invite(MODE);
        if (!sent.sent) return null;
        yield* select(sent.messageId, selected);
        yield* pass(3 * 60 * MIN);
        return { invitations: (yield* invitations).length, lines: yield* assistantLines };
      }),
    );
    expect(out).toEqual({ invitations: 1, lines: [] });
  });

  it("snooze: says when, comes back with one snooze less, then without a snooze button", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        const first = yield* invites.invite(MODE);
        if (!first.sent) return null;
        yield* select(first.messageId, "Later");
        yield* settle;
        const whileSnoozed = yield* invites.invite(MODE);
        yield* pass(14 * MIN);
        const before = (yield* invitations).length;
        yield* pass(1 * MIN);
        const second = (yield* invitations)[1]!;
        yield* select(second.id, "Later");
        yield* pass(15 * MIN);
        const all = yield* invitations;
        return { whileSnoozed, before, all, lines: yield* assistantLines, first: first.messageId };
      }),
    );
    expect(out).not.toBeNull();
    const { whileSnoozed, before, all, lines, first } = out!;
    expect(whileSnoozed).toEqual({ sent: false, reason: "snoozed" });
    expect(before).toBe(1);
    expect(all).toHaveLength(3);
    expect(stateOf(all[1]!)).toMatchObject({ snoozesLeft: 1, snoozedFrom: first });
    expect(all[1]!.data.callInvite?.snooze).toBe("Later");
    expect(all[1]!.causationId).not.toBeNull();
    expect(stateOf(all[2]!)).toMatchObject({ snoozesLeft: 0, snoozedFrom: all[1]!.id });
    expect(all[2]!.data.callInvite?.snooze).toBeNull();
    expect(all[2]!.data.actions).toEqual(["Answer", "Not now"]);
    expect(lines).toEqual(["OK, I'll ask again in 15 minutes.", "OK, I'll ask again in 15 minutes."]);
  });

  it("snooze with a known time zone says the clock time; snoozeReply null says nothing", async () => {
    const out = await withInvites(
      dir,
      (invites) =>
        Effect.gen(function* () {
          const a = yield* invites.invite(MODE);
          const b = yield* invites.invite({ id: "p__quiet", title: "Q" }, { snoozeReply: null });
          if (!a.sent || !b.sent) return null;
          yield* select(a.messageId, "Later");
          yield* select(b.messageId, "Later");
          yield* settle;
          return yield* assistantLines;
        }),
      { env: { TZ: "UTC" } },
    );
    expect(out).toHaveLength(1);
    expect(out![0]).toMatch(/^OK, I'll ask again at \d\d:\d\d\.$/);
  });
});

describe("a pending snooze across a restart", () => {
  const seed = (answeredMinAgo: number) => {
    const now = Date.now();
    const data = inviteMessage(
      { mode: MODE.id, title: MODE.title, answer: "Answer", decline: "Not now" },
      (normalizeInviteOptions(MODE.title) as { state: any }).state,
    );
    const sentAt = now - (answeredMinAgo + 1) * MIN;
    const invite: ServerEvent = {
      id: idAt(sentAt),
      type: MessageCreatedEvent.type,
      causationId: null,
      timestamp: sentAt,
      source: "server",
      data,
    };
    const answer: ServerEvent = {
      id: idAt(now - answeredMinAgo * MIN),
      type: MessageActionSelectedEvent.type,
      causationId: invite.id,
      timestamp: now - answeredMinAgo * MIN,
      source: "server",
      data: { messageId: invite.id, selected: "Later" },
    };
    return [invite, answer];
  };

  const after = (seeded: ServerEvent[], ms: number) =>
    withInvites(
      dir,
      () =>
        Effect.gen(function* () {
          yield* settle;
          const atBoot = (yield* invitations).length;
          yield* pass(ms);
          return { atBoot, later: (yield* invitations).length };
        }),
      { seed: seeded },
    );

  it("is re-armed: it comes back when due, not before", async () => {
    expect(await after(seed(5), 9 * MIN)).toEqual({ atBoot: 1, later: 1 });
    // Same log, a second boot: still pending, now due.
    expect(await after([], 2 * MIN)).toEqual({ atBoot: 1, later: 2 });
    // And a third boot does not bring it back again.
    expect(await after([], 30 * MIN)).toEqual({ atBoot: 2, later: 2 });
  });

  it("fires once at boot when it fell due less than an hour ago", async () => {
    expect(await after(seed(50), 0)).toEqual({ atBoot: 2, later: 2 });
  });

  it("is dropped when it fell due more than an hour ago", async () => {
    expect(await after(seed(90), 60 * MIN)).toEqual({ atBoot: 1, later: 1 });
  });
});

describe("several servers", () => {
  it("only the server that sent the invitation brings it back, wherever it was answered", async () => {
    const out = await withInvites(dir, (invites) =>
      Effect.gen(function* () {
        const events = yield* Events;
        // A's own invitation, snoozed through B.
        const mine = yield* invites.invite(MODE);
        if (!mine.sent) return null;
        yield* events.absorb(
          fromPeer(idAt(Date.now(), 1), MessageActionSelectedEvent.type, {
            messageId: mine.messageId,
            selected: "Later",
          }),
        );
        // B's invitation, snoozed on A: B brings it back, not A.
        const theirs = inviteMessage(
          { mode: "p__b", title: "B", answer: "Answer", decline: "Not now" },
          (normalizeInviteOptions("B") as { state: any }).state,
        );
        const theirId = idAt(Date.now(), 2);
        yield* events.absorb(fromPeer(theirId, MessageCreatedEvent.type, theirs));
        yield* select(theirId, "Later");
        yield* pass(16 * MIN);
        const all = yield* invitations;
        return {
          back: all.filter((e) => e.origin === "node-a").map((e) => stateOf(e).snoozedFrom),
          mine: mine.messageId,
          lines: yield* assistantLines,
        };
      }),
    );
    expect(out!.back).toEqual([undefined, out!.mine]);
    // Only A's own snooze is acknowledged by A.
    expect(out!.lines).toHaveLength(1);
  });
});

describe("snoozeWhen", () => {
  it("says a clock time only when it knows the zone", () => {
    const at = Date.UTC(2026, 0, 1, 18, 45);
    expect(snoozeWhen(at, 15, "UTC")).toBe("at 18:45");
    expect(snoozeWhen(at, 15, null)).toBe("in 15 minutes");
    expect(snoozeWhen(at, 15, "Not/AZone")).toBe("in 15 minutes");
  });
});
