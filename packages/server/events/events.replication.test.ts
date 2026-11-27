/**
 * Several servers, the event side: `absorb` stores a replicated event and
 * hands it to readers only, and ingest is idempotent by id.
 */
import { Effect, Layer, Ref, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventLog } from "./events.log";
import { Events, subscribeWithCausation, type ServerEvent } from "./events.service";
import { PeerDirectory } from "./peers.directory";
import { PeerLookup } from "./peers.lookup";
import { EventIngest } from "./events.ingest";
import { EventSchemaRegistry } from "./events.schema.registry";
import { SecretInbox } from "../core/secret-inbox.service";
import { MessageCreatedEvent } from "@laika/shared/events";
import { TestConfigLayer } from "../tests/test-runtime";
import { cursorBefore, sseEvents } from "./peers.service";

const run = <A, E>(
  effect: Effect.Effect<A, E, EventIngest | EventLog | Events | import("effect/Scope").Scope>,
): Promise<A> => {
  const tmp = path.join(os.tmpdir(), `laika-repl-${Date.now()}-${Math.random()}.sqlite`);
  const TestLayer = EventIngest.Default.pipe(
    Layer.provideMerge(PeerLookup.Default),
    Layer.provideMerge(PeerDirectory.Default),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(EventSchemaRegistry.Default),
    Layer.provideMerge(SecretInbox.Default),
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: tmp, LAIKA_NODE: "node-a" })),
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(TestLayer),
      Effect.ensuring(Effect.sync(() => fs.rmSync(tmp, { force: true }))),
    ),
  );
};

const message = (id: string, origin?: string): ServerEvent & { origin: string } => ({
  id,
  type: MessageCreatedEvent.type,
  causationId: null,
  timestamp: Date.now(),
  source: "client",
  data: { content: "hi", role: "user", type: "text" },
  origin: origin ?? "node-b",
});

/** Counts what a reaction (local channel) and a reader (all channel) see. */
const watch = Effect.gen(function* () {
  const events = yield* Events;
  const reactions = yield* Ref.make<string[]>([]);
  const reads = yield* Ref.make<ServerEvent[]>([]);
  yield* subscribeWithCausation(MessageCreatedEvent, (e) =>
    Ref.update(reactions, (xs) => [...xs, e.id]),
  );
  const q = yield* events.subscribeAllQueue;
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(q), (e) => Ref.update(reads, (xs) => [...xs, e])),
  );
  const settle = Effect.sleep("30 millis");
  return { reactions, reads, settle };
});

describe("Events.absorb", () => {
  it("stores a replicated event for readers and never triggers a reaction", async () => {
    const out = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;
        const w = yield* watch;

        const a = yield* events.absorb(message("0192e3f4-aaaa-7234-8000-0000000000c1"));
        const dup = yield* events.absorb(message("0192e3f4-aaaa-7234-8000-0000000000c1"));
        // A type this server has never heard of (a newer peer): kept as is.
        const unknown = yield* events.absorb({
          ...message("0192e3f4-aaaa-7234-8000-0000000000c2"),
          type: "SomethingFromTheFutureEvent",
          data: { anything: [1, 2, 3] },
        });
        const local = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: "reply", role: "assistant", type: "text" },
        });
        yield* w.settle;
        return {
          a,
          dup,
          unknown,
          local,
          reactions: yield* Ref.get(w.reactions),
          reads: yield* Ref.get(w.reads),
          stored: yield* log.getById("0192e3f4-aaaa-7234-8000-0000000000c2"),
        };
      }),
    );
    expect(out.a).toEqual({ isNew: true });
    expect(out.dup).toEqual({ isNew: false });
    expect(out.unknown).toEqual({ isNew: true });
    expect(out.reactions).toEqual([out.local.id]);
    expect(out.reads.map((e) => [e.type, e.origin, e.seq])).toEqual([
      [MessageCreatedEvent.type, "node-b", 1],
      ["SomethingFromTheFutureEvent", "node-b", 2],
      [MessageCreatedEvent.type, "node-a", 3],
    ]);
    expect(out.stored).toMatchObject({
      type: "SomethingFromTheFutureEvent",
      data: { anything: [1, 2, 3] },
      origin: "node-b",
    });
  });
});

describe("EventIngest idempotency", () => {
  it("a repeated id, local or replicated, is a no-op that reaches no reaction", async () => {
    const out = await run(
      Effect.gen(function* () {
        const ingest = yield* EventIngest;
        const events = yield* Events;
        const w = yield* watch;
        const body = (id: string) => ({
          id,
          type: MessageCreatedEvent.type,
          data: { content: "hi", role: "user", type: "text" },
        });
        const first = yield* ingest.ingest(body("0192e3f4-aaaa-7234-8000-0000000000d1"));
        const again = yield* ingest.ingest(body("0192e3f4-aaaa-7234-8000-0000000000d1"));
        // Already replicated from node-b, then POSTed here too (failover).
        yield* events.absorb(message("0192e3f4-aaaa-7234-8000-0000000000d2"));
        const failover = yield* ingest.ingest(body("0192e3f4-aaaa-7234-8000-0000000000d2"));
        yield* w.settle;
        return {
          first,
          again,
          failover,
          reactions: yield* Ref.get(w.reactions),
          reads: (yield* Ref.get(w.reads)).map((e) => [e.id, e.origin]),
        };
      }),
    );
    expect(out.first.accepted).toEqual([
      { id: "0192e3f4-aaaa-7234-8000-0000000000d1", isNew: true },
    ]);
    expect(out.again.accepted).toEqual([
      { id: "0192e3f4-aaaa-7234-8000-0000000000d1", isNew: false },
    ]);
    expect(out.failover.accepted).toEqual([
      { id: "0192e3f4-aaaa-7234-8000-0000000000d2", isNew: false },
    ]);
    expect(out.reactions).toEqual(["0192e3f4-aaaa-7234-8000-0000000000d1"]);
    expect(out.reads).toEqual([
      ["0192e3f4-aaaa-7234-8000-0000000000d1", "node-a"],
      ["0192e3f4-aaaa-7234-8000-0000000000d2", "node-b"],
    ]);
  });
});

describe("peer helpers", () => {
  it("cursorBefore steps a UUIDv7 back in time and stays a valid cursor", () => {
    const id = "0192e3f4-aaaa-7234-8000-0000000000d1";
    const c = cursorBefore(id, 60_000)!;
    expect(c < id).toBe(true);
    expect(c).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7000-8000-000000000000$/);
    expect(Number.parseInt(c.slice(0, 8) + c.slice(9, 13), 16)).toBe(
      Number.parseInt("0192e3f4aaaa", 16) - 60_000,
    );
    expect(cursorBefore(null, 1)).toBeNull();
    expect(cursorBefore("not-a-uuid", 1)).toBeNull();
  });

  it("sseEvents keeps `event: event` frames across chunk boundaries", async () => {
    const e1 = JSON.stringify(message("0192e3f4-aaaa-7234-8000-0000000000e1"));
    const text = `: connected\n\nevent: replay\ndata: {"total":1}\n\nevent: event\ndata: ${e1}\n\n: ping\n\nevent: live\ndata: {}\n\n`;
    const chunks = [text.slice(0, 50), text.slice(50, 97), text.slice(97)];
    const out = await Effect.runPromise(
      Stream.runCollect(sseEvents(Stream.fromIterable(chunks))),
    );
    expect(out.map((e) => e.id)).toEqual(["0192e3f4-aaaa-7234-8000-0000000000e1"]);
  });
});
