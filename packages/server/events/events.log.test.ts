import { Effect, Layer, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventLog } from "./events.log";
import type { BaseEventJSON } from "@laika/shared/base-event.class";
import { TestConfigLayer } from "../tests/test-runtime";
import { openDb } from "../runtime/runtime.db";

const runWithTempDb = <A, E>(
  effect: Effect.Effect<A, E, EventLog>,
): Promise<A> => {
  const tmp = path.join(
    os.tmpdir(),
    `laika-events-${Date.now()}-${Math.random()}.sqlite`,
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(
        EventLog.Default.pipe(
          Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: tmp })),
        ),
      ),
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

const makeEvent = (
  id: string,
  overrides: Partial<BaseEventJSON> = {},
): BaseEventJSON => ({
  id,
  type: "MessageCreatedEvent",
  causationId: null,
  timestamp: Date.now(),
  source: "client",
  data: { content: "hi", role: "user", type: "text" },
  ...overrides,
});

describe("EventLog", () => {
  it("appends a new event and reports isNew=true", async () => {
    const result = await runWithTempDb(
      Effect.gen(function* () {
        const log = yield* EventLog;
        return yield* log.append(
          makeEvent("0192e3f4-aa92-7234-9abc-0000000000a1"),
        );
      }),
    );
    expect(result.isNew).toBe(true);
  });

  it("deduplicates by id (second append returns isNew=false, no extra row)", async () => {
    const result = await runWithTempDb(
      Effect.gen(function* () {
        const log = yield* EventLog;
        const e = makeEvent("0192e3f4-aa92-7234-9abc-0000000000a2");
        yield* log.append(e);
        const second = yield* log.append(e);
        const total = yield* log.count();
        return { second, total };
      }),
    );
    expect(result.second.isNew).toBe(false);
    expect(result.total).toBe(1);
  });

  it("streams events from a since cursor in id order", async () => {
    const result = await runWithTempDb(
      Effect.gen(function* () {
        const log = yield* EventLog;
        yield* log.append(makeEvent("0192e3f4-aaaa-7234-0000-000000000001"));
        yield* log.append(makeEvent("0192e3f4-aaaa-7234-0000-000000000002"));
        yield* log.append(makeEvent("0192e3f4-aaaa-7234-0000-000000000003"));
        const collected = yield* Stream.runCollect(
          log.streamFrom("0192e3f4-aaaa-7234-0000-000000000001"),
        );
        return Array.from(collected).map((e) => e.id);
      }),
    );
    expect(result).toEqual([
      "0192e3f4-aaaa-7234-0000-000000000002",
      "0192e3f4-aaaa-7234-0000-000000000003",
    ]);
  });

  it("getById returns null for missing event", async () => {
    const result = await runWithTempDb(
      Effect.gen(function* () {
        const log = yield* EventLog;
        return yield* log.getById("nonexistent");
      }),
    );
    expect(result).toBeNull();
  });
});

describe("EventLog: origin and seq (several servers)", () => {
  const tmpPath = () =>
    path.join(os.tmpdir(), `laika-events-mig-${Date.now()}-${Math.random()}.sqlite`);

  const withLog = <A, E>(
    file: string,
    node: string,
    effect: Effect.Effect<A, E, EventLog>,
  ): Promise<A> =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          EventLog.Default.pipe(
            Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: file, LAIKA_NODE: node })),
          ),
        ),
      ),
    );

  const ids = [
    "0192e3f4-aa92-7234-9abc-0000000000b1",
    "0192e3f4-aa92-7234-9abc-0000000000b2",
    "0192e3f4-aa92-7234-9abc-0000000000b3",
  ];

  it("migrates a log written before origin/seq in place, idempotently", async () => {
    const file = tmpPath();
    // A log as the previous version wrote it, rows inserted out of id order.
    const old = openDb({ filePath: file });
    old.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, causation_id TEXT,
        timestamp INTEGER NOT NULL, source TEXT NOT NULL, data TEXT NOT NULL
      );
    `);
    const ins = old.prepare(
      `INSERT INTO events (id, type, causation_id, timestamp, source, data) VALUES (?, ?, NULL, 1, 'client', '{}')`,
    );
    for (const id of [ids[2], ids[0], ids[1]]) ins.run(id, "MessageCreatedEvent");
    old.close();

    const first = await withLog(
      file,
      "node-a",
      Effect.gen(function* () {
        const log = yield* EventLog;
        return yield* log.all();
      }),
    );
    expect(first.map((e) => [e.id, e.origin, e.seq])).toEqual([
      [ids[0], "node-a", 1],
      [ids[1], "node-a", 2],
      [ids[2], "node-a", 3],
    ]);

    // A second boot (even under another name) changes nothing already set,
    // and a new local event continues the sequence.
    const second = await withLog(
      file,
      "node-b",
      Effect.gen(function* () {
        const log = yield* EventLog;
        const r = yield* log.append(
          makeEvent("0192e3f4-aa92-7234-9abc-0000000000b4"),
        );
        return { r, all: yield* log.all() };
      }),
    );
    expect(second.r).toEqual({ isNew: true, seq: 4, origin: "node-b" });
    expect(second.all.map((e) => [e.origin, e.seq])).toEqual([
      ["node-a", 1],
      ["node-a", 2],
      ["node-a", 3],
      ["node-b", 4],
    ]);
    fs.unlinkSync(file);
  });

  it("assigns seq by arrival, keeps a replicated origin, and reads by seq and origin", async () => {
    const file = tmpPath();
    const out = await withLog(
      file,
      "node-a",
      Effect.gen(function* () {
        const log = yield* EventLog;
        yield* log.append(makeEvent(ids[1]));
        const replicated = yield* log.appendReplicated({
          ...makeEvent(ids[0]),
          origin: "node-b",
        });
        const again = yield* log.appendReplicated({
          ...makeEvent(ids[0]),
          origin: "node-b",
        });
        yield* log.append(makeEvent(ids[2]));
        const bySeq = yield* Stream.runCollect(log.streamAfterSeq(0));
        const afterOne = yield* Stream.runCollect(log.streamAfterSeq(1));
        const fromB = yield* Stream.runCollect(log.streamOrigin("node-b", null));
        const fromA = yield* Stream.runCollect(log.streamOrigin("node-a", ids[1]));
        const bounded = yield* Stream.runCollect(log.streamFrom(null, 2));
        return {
          replicated,
          again,
          bySeq: bySeq.map((e) => e.id),
          afterOne: afterOne.map((e) => e.id),
          fromB: fromB.map((e) => e.id),
          fromA: fromA.map((e) => e.id),
          bounded: bounded.map((e) => e.id),
          headA: yield* log.maxIdForOrigin("node-a"),
          headB: yield* log.maxIdForOrigin("node-b"),
          headC: yield* log.maxIdForOrigin("node-c"),
          maxSeq: yield* log.maxSeq,
          afterCount: yield* log.countAfterSeq(1),
        };
      }),
    );
    expect(out.replicated).toEqual({ isNew: true, seq: 2, origin: "node-b" });
    expect(out.again).toEqual({ isNew: false, seq: 2, origin: "node-b" });
    // Arrival order, not id order: the replicated, older event is second.
    expect(out.bySeq).toEqual([ids[1], ids[0], ids[2]]);
    expect(out.afterOne).toEqual([ids[0], ids[2]]);
    expect(out.fromB).toEqual([ids[0]]);
    expect(out.fromA).toEqual([ids[2]]);
    // Bounded to seq <= 2, still in id order.
    expect(out.bounded).toEqual([ids[0], ids[1]]);
    expect(out.headA).toBe(ids[2]);
    expect(out.headB).toBe(ids[0]);
    expect(out.headC).toBeNull();
    expect(out.maxSeq).toBe(3);
    expect(out.afterCount).toBe(2);
    fs.unlinkSync(file);
  });
});
