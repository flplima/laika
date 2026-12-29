import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventLog } from "./events.log";
import { Events } from "./events.service";
import { EventIngest } from "./events.ingest";
import { EventSchemaRegistry } from "./events.schema.registry";
import { SecretInbox } from "../core/secret-inbox.service";
import { PeerDirectory } from "./peers.directory";
import { PeerLookup } from "./peers.lookup";
import {
  IntentionMatchedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
} from "@laika/shared/events";

import { TestConfigLayer } from "../tests/test-runtime";

const run = <A, E>(
  effect: Effect.Effect<A, E, EventIngest | EventLog | Events>,
): Promise<A> => {
  const tmp = path.join(
    os.tmpdir(),
    `laika-ingest-${Date.now()}-${Math.random()}.sqlite`,
  );
  const TestLayer = EventIngest.Default.pipe(
    Layer.provideMerge(PeerLookup.Default),
    Layer.provideMerge(PeerDirectory.Default),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(EventSchemaRegistry.Default),
    Layer.provideMerge(SecretInbox.Default),
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: tmp })),
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(TestLayer),
      Effect.ensuring(
        Effect.sync(() => {
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* noop */
          }
        }),
      ),
    ),
  );
};

describe("EventIngest", () => {
  it("accepts a valid MessageCreatedEvent and persists it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        const log = yield* EventLog;
        const r = yield* ingest.ingest({
          id: "0192e3f4-aaaa-7234-8000-0000000000a1",
          type: MessageCreatedEvent.type,
          data: { content: "hi", role: "user", type: "text" },
        });
        const total = yield* log.count();
        return { r, total };
      }),
    );
    expect(result.r.accepted).toEqual([
      { id: "0192e3f4-aaaa-7234-8000-0000000000a1", isNew: true },
    ]);
    expect(result.r.rejected).toEqual([]);
    expect(result.total).toBe(1);
  });

  it("rejects events not in CLIENT_EMITTABLE", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        return yield* ingest.ingest({
          id: "0192e3f4-aaaa-7234-8000-0000000000a2",
          type: IntentionMatchedEvent.type,
          data: {
            messageId: "x",
            skill: "y",
            handler: "z",
            confidence: 0.9,
          },
        });
      }),
    );
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]).toMatchObject({
      id: "0192e3f4-aaaa-7234-8000-0000000000a2",
      reason: "event_type_not_allowed",
    });
  });

  it("rejects events with invalid data shape", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        return yield* ingest.ingest({
          id: "0192e3f4-aaaa-7234-8000-0000000000a3",
          type: MessageCreatedEvent.type,
          data: { role: "user" }, // missing content
        });
      }),
    );
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]).toMatchObject({
      id: "0192e3f4-aaaa-7234-8000-0000000000a3",
      reason: "schema_invalid",
    });
  });

  it("is idempotent on duplicate id (second POST returns isNew=false)", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        const log = yield* EventLog;
        const body = {
          id: "0192e3f4-aaaa-7234-8000-0000000000a4",
          type: MessageCreatedEvent.type,
          data: { content: "hi", role: "user", type: "text" },
        };
        yield* ingest.ingest(body);
        const second = yield* ingest.ingest(body);
        const total = yield* log.count();
        return { second, total };
      }),
    );
    expect(result.second.accepted).toEqual([
      { id: "0192e3f4-aaaa-7234-8000-0000000000a4", isNew: false },
    ]);
    expect(result.total).toBe(1);
  });

  it("forces source: 'client' regardless of body claim", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        const log = yield* EventLog;
        yield* ingest.ingest({
          id: "0192e3f4-aaaa-7234-8000-0000000000a5",
          type: MessageCreatedEvent.type,
          source: "server", // lie
          data: { content: "hi", role: "user", type: "text" },
        });
        return yield* log.getById("0192e3f4-aaaa-7234-8000-0000000000a5");
      }),
    );
    expect(result?.source).toBe("client");
  });

  it("accepts a batch and reports per-event results", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        return yield* ingest.ingest([
          {
            id: "0192e3f4-aaaa-7234-8000-0000000000b1",
            type: MessageCreatedEvent.type,
            data: { content: "one", role: "user", type: "text" },
          },
          {
            id: "0192e3f4-aaaa-7234-8000-0000000000b2",
            type: "BogusEvent",
            data: {},
          },
        ]);
      }),
    );
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({
      reason: "event_type_not_allowed",
    });
  });

  it("takes an invitation's first answer only; other questions are unchanged", async () => {
    const id = (n: number) => `0192e3f4-aaaa-7234-8000-0000000001${String(n).padStart(2, "0")}`;
    const answer = (n: number, messageId: string, selected: string | null) => ({
      id: id(n),
      type: MessageActionSelectedEvent.type,
      data: { messageId, selected },
    });
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        const log = yield* EventLog;
        yield* log.append({
          id: id(1),
          type: MessageCreatedEvent.type,
          causationId: null,
          timestamp: Date.now(),
          source: "server",
          data: {
            content: "Weekly review: ready when you are.",
            role: "assistant",
            type: "text",
            actions: ["Answer", "Later", "Not now"],
            callInvite: { mode: "p__review", title: "Weekly review", answer: "Answer", snooze: "Later", decline: "Not now" },
          },
        });
        yield* log.append({
          id: id(2),
          type: MessageCreatedEvent.type,
          causationId: null,
          timestamp: 2,
          source: "server",
          data: { content: "Pick one", role: "assistant", type: "text", actions: ["A", "B"] },
        });
        const first = yield* ingest.ingest(answer(10, id(1), "Answer"));
        // The notification's "Not now", pressed after the card was answered.
        const late = yield* ingest.ingest(answer(11, id(1), "Not now"));
        // An invitation past its deadline takes no answer at all.
        yield* log.append({
          id: id(3),
          type: MessageCreatedEvent.type,
          causationId: null,
          timestamp: Date.now() - 2 * 60_000,
          source: "server",
          data: {
            content: "Earlier: ready when you are.",
            role: "assistant",
            type: "text",
            actions: ["Answer", "Later", "Not now"],
            answerTimeoutMs: 60_000,
            callInvite: { mode: "p__review", title: "Weekly review", answer: "Answer", snooze: "Later", decline: "Not now" },
          },
        });
        const expired = yield* ingest.ingest(answer(14, id(3), "Later"));
        const other1 = yield* ingest.ingest(answer(12, id(2), "A"));
        const other2 = yield* ingest.ingest(answer(13, id(2), "B"));
        return {
          first,
          late,
          expired,
          other1,
          other2,
          lateStored: yield* log.has(id(11)),
          other2Stored: yield* log.has(id(13)),
        };
      }),
    );
    expect(result.first.accepted).toEqual([{ id: id(10), isNew: true }]);
    expect(result.late.accepted).toEqual([{ id: id(11), isNew: false }]);
    expect(result.lateStored).toBe(false);
    expect(result.expired.accepted).toEqual([{ id: id(14), isNew: false }]);
    expect(result.other1.accepted).toEqual([{ id: id(12), isNew: true }]);
    expect(result.other2.accepted).toEqual([{ id: id(13), isNew: true }]);
    expect(result.other2Stored).toBe(true);
  });

  it("rejects an answer naming none of an exact prompt's buttons; a loose question takes it", async () => {
    const id = (n: number) => `0192e3f4-aaaa-7234-8000-0000000002${String(n).padStart(2, "0")}`;
    const result = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        const log = yield* EventLog;
        yield* log.append({
          id: id(1),
          type: MessageCreatedEvent.type,
          causationId: null,
          timestamp: Date.now(),
          source: "server",
          data: {
            content: "Weekly review: ready when you are.",
            role: "assistant",
            type: "text",
            actions: ["Answer", "Later", "Not now"],
            callInvite: { mode: "p__review", title: "Weekly review", answer: "Answer", snooze: "Later", decline: "Not now" },
          },
        });
        yield* log.append({
          id: id(2),
          type: MessageCreatedEvent.type,
          causationId: null,
          timestamp: Date.now(),
          source: "server",
          data: { content: "Pick one", role: "assistant", type: "text", actions: ["A", "B"] },
        });
        const select = (n: number, messageId: string, data: Record<string, unknown>) =>
          ingest.ingest({ id: id(n), type: MessageActionSelectedEvent.type, data: { messageId, ...data } });
        const unknownLabel = yield* select(10, id(1), { selected: "Maybe" });
        const unknownId = yield* select(11, id(1), { selected: null, buttonId: "nope" });
        const loose = yield* select(12, id(2), { selected: "Z" });
        const byId = yield* select(13, id(1), { selected: "Later", buttonId: "snooze" });
        return { unknownLabel, unknownId, loose, byId, stored: yield* log.has(id(10)) };
      }),
    );
    expect(result.unknownLabel.rejected).toMatchObject([{ id: id(10), reason: "unknown_button" }]);
    expect(result.unknownId.rejected).toMatchObject([{ id: id(11), reason: "unknown_button" }]);
    expect(result.stored).toBe(false);
    expect(result.loose.accepted).toEqual([{ id: id(12), isNew: true }]);
    expect(result.byId.accepted).toEqual([{ id: id(13), isNew: true }]);
  });
});
