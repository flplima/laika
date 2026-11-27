/**
 * Memory replicates through the event log: every write is a
 * MemoryChangedEvent carrying the text, and each server embeds it itself.
 */
import { Effect, Layer, Stream } from "effect";
import * as path from "node:path";
import { MemoryChangedEvent } from "@laika/shared/events";
import { openDb } from "../runtime/runtime.db";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { Classifier } from "./classifier.service";
import { Memory } from "./memory.service";
import { fromPeer, idAt, runWith, settle, tmpDir } from "../tests/state-harness";

/** A toy embedder: one dimension per word, enough for cosine to work. */
const VOCAB = ["dog", "laika", "coffee", "black", "sister", "ana"];
const embedded: string[] = [];
const FakeClassifier = Layer.succeed(Classifier)({
  available: true,
  embed: (text: string) =>
    Effect.sync(() => {
      embedded.push(text);
      const words = text.toLowerCase();
      return VOCAB.map((w) => (words.includes(w) ? 1 : 0.01));
    }),
} as unknown as Classifier["Service"]);

const MemoryTest = Memory.Live.pipe(Layer.provide(FakeClassifier));

const memoryEvents = Effect.gen(function* () {
  const log = yield* EventLog;
  const all = yield* Stream.runCollect(log.streamAfterSeq(0));
  return Array.from(all).filter((e) => e.type === MemoryChangedEvent.type);
});

const change = (memoryId: string, content: string | null, at: number) => ({
  memoryId,
  content,
  kind: "fact",
  sourceEventId: null,
  createdAt: at,
  updatedAt: at,
});

describe("Memory replication", () => {
  it("reads a local write at once and records it as an event", async () => {
    const out = await runWith(
      tmpDir("mem"),
      MemoryTest,
      Effect.gen(function* () {
        const memory = yield* Memory;
        const { record } = yield* memory.remember("User's dog is called Laika");
        const listed = yield* memory.list();
        const forgot = yield* memory.forget(record.id);
        const again = yield* memory.forget(record.id);
        return { listed, forgot, again, after: yield* memory.list(), evts: yield* memoryEvents };
      }),
    );
    expect(out.listed.map((m) => m.content)).toEqual(["User's dog is called Laika"]);
    expect(out.forgot).toBe(true);
    expect(out.again).toBe(false);
    expect(out.after).toEqual([]);
    expect(out.evts.map((e) => (e.data as { content: string | null }).content)).toEqual([
      "User's dog is called Laika",
      null,
    ]);
  });

  it("applies a replicated memory, embedding it here, and ignores an older one", async () => {
    const now = Date.now();
    embedded.length = 0;
    const out = await runWith(
      tmpDir("mem"),
      MemoryTest,
      Effect.gen(function* () {
        const memory = yield* Memory;
        const events = yield* Events;
        yield* events.absorb(
          fromPeer(idAt(now, 2), MemoryChangedEvent.type, change("m1", "User drinks black coffee", now)),
        );
        yield* settle;
        const recalled = yield* memory.recall("coffee");
        yield* events.absorb(
          fromPeer(idAt(now, 1), MemoryChangedEvent.type, change("m1", "User drinks tea", now - 1)),
        );
        // Forgotten on the peer; an older write arriving after stays forgotten.
        yield* events.absorb(fromPeer(idAt(now, 4), MemoryChangedEvent.type, change("m2", null, now)));
        yield* events.absorb(
          fromPeer(idAt(now, 3), MemoryChangedEvent.type, change("m2", "User's sister is Ana", now)),
        );
        yield* settle;
        return { recalled, list: yield* memory.list(), count: yield* memory.count() };
      }),
    );
    expect(embedded).toContain("User drinks black coffee");
    expect(out.recalled.map((m) => m.id)).toEqual(["m1"]);
    expect(out.recalled[0].score).toBeGreaterThan(0.5);
    expect(out.list.map((m) => m.content)).toEqual(["User drinks black coffee"]);
    expect(out.count).toBe(1);
  });

  it("backfills memories from before replication once", async () => {
    const dir = tmpDir("mem");
    const db = openDb({ filePath: path.join(dir, "memory.sqlite") });
    db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, content TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'fact',
        embedding TEXT, source_event_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "old-1", "User's sister is Ana", "person", null, null, 1, 2,
    );
    db.close();

    const boot = () =>
      runWith(
        dir,
        MemoryTest,
        Effect.gen(function* () {
          const memory = yield* Memory;
          return { evts: yield* memoryEvents, list: yield* memory.list() };
        }),
      );
    const first = await boot();
    const second = await boot();
    expect(first.evts).toHaveLength(1);
    expect(first.evts[0].data).toMatchObject({ memoryId: "old-1", kind: "person", createdAt: 1 });
    expect(first.list.map((m) => m.id)).toEqual(["old-1"]);
    expect(second.evts).toHaveLength(1);
  });
});
