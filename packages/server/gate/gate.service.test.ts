/**
 * The gate with replicated events: a late arrival is folded in id order, and
 * only the server that asked a question answers it with "no response".
 */
import { Effect, Layer, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MessageActionSelectedEvent,
  MessageCreatedEvent,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { ConversationGate } from "./gate.service";

const run = <A, E>(effect: Effect.Effect<A, E, Events | EventLog | ConversationGate>) => {
  const tmp = path.join(os.tmpdir(), `laika-gate-${Date.now()}-${Math.random()}.sqlite`);
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(
        ConversationGate.Default.pipe(
          Layer.provideMerge(Events.Default),
          Layer.provideMerge(EventLog.Default),
          Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: tmp, LAIKA_NODE: "node-a" })),
        ),
      ),
      Effect.ensuring(Effect.sync(() => fs.rmSync(tmp, { force: true }))),
    ),
  );
};

const remote = (
  id: string,
  type: string,
  data: unknown,
  timestamp = Date.now(),
): ServerEvent & { origin: string } => ({
  id,
  type,
  causationId: null,
  timestamp,
  source: "server",
  data,
  origin: "node-b",
});

const question = (content: string, extra: Record<string, unknown> = {}) => ({
  content,
  role: "assistant",
  type: "text",
  actions: ["Yes", "No"],
  ...extra,
});

describe("ConversationGate with replicated events", () => {
  it("re-folds in id order when an older event arrives late", async () => {
    const q0 = uuidv7();
    const a0 = uuidv7();
    const out = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const gate = yield* ConversationGate;
        const q1 = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: question("local question"),
        });
        // Replicated backwards: the answer to q0, then q0 itself. Applied in
        // arrival order, q0 would end up open on top of q1.
        yield* events.absorb(
          remote(a0, MessageActionSelectedEvent.type, { messageId: q0, selected: "No" }),
        );
        yield* events.absorb(remote(q0, MessageCreatedEvent.type, question("remote question")));
        const pending = yield* gate.pendingQuestion(q0);
        return { q1: q1.id, pending: pending?.id };
      }),
    );
    expect(out.pending).toBe(out.q1);
  });

  it("leaves a remote question's timeout to the server that asked it", async () => {
    const remoteQ = uuidv7();
    const out = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;
        const gate = yield* ConversationGate;
        // Long expired when it arrives.
        yield* events.absorb(
          remote(
            remoteQ,
            MessageCreatedEvent.type,
            question("remote", { answerTimeoutMs: 1 }),
            Date.now() - 60_000,
          ),
        );
        yield* gate.pendingQuestion(remoteQ);
        yield* Effect.sleep("100 millis");
        const cancels = yield* Stream.runCollect(
          log.streamFrom(null).pipe(
            Stream.filter((e) => e.type === MessageActionSelectedEvent.type),
          ),
        );
        // A local one, also expired, is cancelled here.
        const localQ = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: question("local", { answerTimeoutMs: 1 }),
        });
        yield* Effect.sleep("100 millis");
        const after = yield* Stream.runCollect(
          log.streamFrom(null).pipe(
            Stream.filter((e) => e.type === MessageActionSelectedEvent.type),
          ),
        );
        return {
          before: cancels.length,
          after: after.map((e) => (e.data as { messageId: string }).messageId),
          localQ: localQ.id,
        };
      }),
    );
    expect(out.before).toBe(0);
    expect(out.after).toEqual([out.localQ]);
  });

  it("keeps an invitation to a call open under a later question, and flags it", async () => {
    const out = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const gate = yield* ConversationGate;
        const invite = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: question("call?", {
            actions: ["Answer", "Later", "Not now"],
            callInvite: { mode: "p__t", title: "T", answer: "Answer", snooze: "Later", decline: "Not now" },
          }),
        });
        const q = yield* events.emit({ type: MessageCreatedEvent.type, data: question("sure?") });
        const both = yield* gate.openQuestions(q.id);
        const answer = yield* events.emit({
          type: MessageActionSelectedEvent.type,
          data: { messageId: q.id, selected: "Yes" },
        });
        const after = yield* gate.openQuestions(answer.id);
        return {
          both: both.map((x) => [x.id, x.prompt.kind === "callInvite"]),
          after: after.map((x) => x.id),
          ids: { invite: invite.id, q: q.id },
        };
      }),
    );
    expect(out.both).toEqual([
      [out.ids.q, false],
      [out.ids.invite, true],
    ]);
    expect(out.after).toEqual([out.ids.invite]);
  });

  it("times every open question, not only the newest", async () => {
    const out = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;
        const gate = yield* ConversationGate;
        // Asked first, expires almost at once.
        const early = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: question("early", { answerTimeoutMs: 50 }),
        });
        // Asked on top of it, waits an hour.
        const late = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: question("late", { answerTimeoutMs: 3_600_000 }),
        });
        yield* gate.openQuestions(late.id);
        yield* Effect.sleep("300 millis");
        const cancels = yield* Stream.runCollect(
          log.streamFrom(null).pipe(
            Stream.filter((e) => e.type === MessageActionSelectedEvent.type),
          ),
        );
        const open = yield* gate.openQuestions();
        return {
          cancelled: cancels.map((e) => (e.data as { messageId: string }).messageId),
          open: open.map((q) => q.id),
          ids: { early: early.id, late: late.id },
        };
      }),
    );
    expect(out.cancelled).toEqual([out.ids.early]);
    expect(out.open).toEqual([out.ids.late]);
  });

  it("an answer naming none of an exact prompt's buttons leaves it open", async () => {
    const out = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const gate = yield* ConversationGate;
        const invite = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: question("call?", {
            actions: ["Answer", "Not now"],
            callInvite: { mode: "p__t", title: "T", answer: "Answer", snooze: null, decline: "Not now" },
          }),
        });
        const bogus = yield* events.emit({
          type: MessageActionSelectedEvent.type,
          data: { messageId: invite.id, selected: "Maybe" },
        });
        const afterBogus = yield* gate.openQuestions(bogus.id);
        const real = yield* events.emit({
          type: MessageActionSelectedEvent.type,
          data: { messageId: invite.id, selected: null, buttonId: "decline" },
        });
        const afterReal = yield* gate.openQuestions(real.id);
        return { afterBogus: afterBogus.length, afterReal: afterReal.length };
      }),
    );
    expect(out).toEqual({ afterBogus: 1, afterReal: 0 });
  });
});
