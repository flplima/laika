import { Context, Effect, Layer } from "effect";
import { MemoryChangedEvent, type MemoryChangedData } from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { Events, type ServerEvent } from "../events/events.service";
import { followEvents } from "../projections/state.follow";
import { AppConfig } from "../runtime/runtime.config";
import { openDb } from "../runtime/runtime.db";
import { MemoryError } from "../runtime/runtime.errors";
import { Classifier, cosine } from "./classifier.service";

/** A single durable fact Laika knows about the user / the world. */
export interface MemoryRecord {
  id: string;
  content: string;
  /** Loose taxonomy: "fact" (default), "preference", "person", "project", … */
  kind: string;
  /** The event (usually a user MessageCreatedEvent) this memory came from. */
  sourceEventId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RecalledMemory extends MemoryRecord {
  /** Cosine similarity to the recall query (0 when recalled by recency). */
  score: number;
}

export interface RememberResult {
  record: MemoryRecord;
  /**
   * True when the content was near-identical to an existing memory (cosine ≥
   * dedupe threshold) and that row was refreshed instead of inserting a new one.
   */
  deduped: boolean;
}

interface MemoryRow {
  id: string;
  content: string;
  kind: string;
  embedding: string | null;
  source_event_id: string | null;
  created_at: number;
  updated_at: number;
  event_id?: string | null;
}

/** Two memories at/above this similarity are considered the same fact. */
const DEDUPE_THRESHOLD = 0.9;
const DEFAULT_RECALL_LIMIT = 5;
const DEFAULT_MIN_SCORE = 0.3;

const toRecord = (row: MemoryRow): MemoryRecord => ({
  id: row.id,
  content: row.content,
  kind: row.kind,
  sourceEventId: row.source_event_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * Persistent long-term memory: a SQLite store of short natural-language facts,
 * each embedded with the classifier's MiniLM pipeline so recall is semantic
 * (cosine top-K). Writes dedupe against near-identical existing memories.
 * When the embedding model is unavailable the store still works — writes land
 * without a vector and recall degrades to most-recent.
 *
 * Replicated across servers: every write (insert, dedupe refresh, forget) is a
 * `MemoryChangedEvent`, and the `memories` table is its projection, last write
 * wins by event id, for local and replicated events alike. The event carries
 * the text only; each server embeds it with its own MiniLM. A forgotten memory
 * stays as a tombstone (`deleted = 1`) so a late older write cannot revive it.
 * Memories written before replication are emitted once at boot. Extraction
 * (memory-subscriber) stays a reaction of the message's origin; only the
 * writes it makes replicate.
 */
const TYPES: ReadonlySet<string> = new Set([MemoryChangedEvent.type]);

const makeMemory = Effect.gen(function* () {
    const dbPath = yield* AppConfig.memoryDbPath;
    const classifier = yield* Classifier;
    const events = yield* Events;

    const db = openDb({ filePath: dbPath });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        try {
          db.close();
        } catch {
          /* noop */
        }
      }),
    );

    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id              TEXT PRIMARY KEY,
        content         TEXT NOT NULL,
        kind            TEXT NOT NULL DEFAULT 'fact',
        embedding       TEXT,
        source_event_id TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_meta (
        name  TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);
    // Replication migration: existing rows keep `event_id` NULL until the
    // backfill below emits them.
    for (const stmt of [
      `ALTER TABLE memories ADD COLUMN event_id TEXT`,
      `ALTER TABLE memories ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`,
    ]) {
      try {
        db.exec(stmt);
      } catch {
        /* column already exists */
      }
    }

    // libsql 0.5.x panics on named binds against embedded replicas — keep every
    // statement positional (same rule as events.log.ts).
    // Last write wins: a row only moves to a newer event; a legacy row (no
    // event id yet) loses to any event.
    const applyStmt = db.prepare(`
      INSERT INTO memories (id, content, kind, embedding, source_event_id, created_at, updated_at, event_id, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content, kind = excluded.kind, embedding = excluded.embedding,
        source_event_id = excluded.source_event_id, created_at = excluded.created_at,
        updated_at = excluded.updated_at, event_id = excluded.event_id, deleted = excluded.deleted
      WHERE memories.event_id IS NULL OR memories.event_id < excluded.event_id
    `);
    const versionStmt = db.prepare("SELECT event_id FROM memories WHERE id = ?");
    const getStmt = db.prepare("SELECT * FROM memories WHERE id = ? AND deleted = 0");
    const legacyStmt = db.prepare("SELECT * FROM memories WHERE event_id IS NULL");
    const allStmt = db.prepare(
      "SELECT * FROM memories WHERE deleted = 0 ORDER BY updated_at DESC",
    );
    const recentStmt = db.prepare(
      "SELECT * FROM memories WHERE deleted = 0 ORDER BY updated_at DESC LIMIT ?",
    );
    const countStmt = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE deleted = 0");
    const getSeqStmt = db.prepare("SELECT value FROM memory_meta WHERE name = 'seq'");
    const setSeqStmt = db.prepare(`
      INSERT INTO memory_meta (name, value) VALUES ('seq', ?)
      ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)
    `);

    const sql = <T>(
      label: string,
      fn: () => T,
    ): Effect.Effect<T, MemoryError> =>
      Effect.try({
        try: fn,
        catch: (cause) =>
          new MemoryError({ message: `Memory ${label} failed`, cause }),
      });

    /** Embed text, or null when the MiniLM model isn't loaded. */
    const embedOrNull = (
      text: string,
    ): Effect.Effect<number[] | null, never> =>
      classifier.available
        ? classifier
            .embed(text)
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning(
                  `Memory: embedding failed, storing without vector: ${err.message}`,
                ).pipe(Effect.as(null)),
              ),
            )
        : Effect.succeed(null);

    const loadRows = (): Effect.Effect<MemoryRow[], MemoryError> =>
      sql("read", () => allStmt.all() as MemoryRow[]);

    /**
     * Fold one `MemoryChangedEvent` into the table. `embedding` is the vector
     * the caller already has (a local write); otherwise the text is embedded
     * here, and only when the event is newer than the row.
     */
    const applyEvent = (
      event: ServerEvent,
      embedding?: number[] | null,
    ): Effect.Effect<void, MemoryError> =>
      Effect.gen(function* () {
        const d = event.data as MemoryChangedData;
        if (typeof d?.memoryId !== "string") return;
        const current = yield* sql("version", () =>
          versionStmt.get(d.memoryId) as { event_id: string | null } | undefined,
        );
        if (current?.event_id && current.event_id >= event.id) return;
        const deleted = d.content === null || d.content === undefined;
        const vector = deleted
          ? null
          : embedding !== undefined
            ? embedding
            : yield* embedOrNull(d.content as string);
        yield* sql("apply", () =>
          applyStmt.run(
            d.memoryId,
            deleted ? "" : (d.content as string),
            d.kind ?? "fact",
            vector ? JSON.stringify(vector) : null,
            d.sourceEventId ?? null,
            d.createdAt ?? event.timestamp,
            d.updatedAt ?? event.timestamp,
            event.id,
            deleted ? 1 : 0,
          ),
        );
      });

    /** Record a write as an event and apply it here at once. */
    const write = (
      data: MemoryChangedData,
      embedding: number[] | null,
    ): Effect.Effect<void, MemoryError> =>
      events.emit({ type: MemoryChangedEvent.type, data }).pipe(
        Effect.mapError(
          (cause) => new MemoryError({ message: "Memory write failed", cause }),
        ),
        Effect.flatMap((event) => applyEvent(event, embedding)),
      );

    // ── Backfill: memories from before replication, emitted once. ──────────
    const legacy = yield* sql("legacy", () => legacyStmt.all() as MemoryRow[]).pipe(
      Effect.orDie,
    );
    if (legacy.length > 0) {
      yield* Effect.forEach(
        legacy,
        (row) =>
          write(
            {
              memoryId: row.id,
              content: row.content,
              kind: row.kind,
              sourceEventId: row.source_event_id,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
            },
            row.embedding ? (JSON.parse(row.embedding) as number[]) : null,
          ),
        { discard: true },
      ).pipe(
        Effect.catch((err) =>
          Effect.logError(`Memory: backfill stopped, retried next boot: ${err.message}`),
        ),
      );
      yield* Effect.log(`Memory: backfilled ${legacy.length} memories into the event log`);
    }

    // ── Projection: catch up, then follow local + replicated events. ───────
    yield* followEvents({
      label: "Memory",
      types: TYPES,
      fromSeq: (getSeqStmt.get() as { value: number } | undefined)?.value ?? 0,
      apply: (event) =>
        applyEvent(event).pipe(
          Effect.catch((err) =>
            Effect.logError(`Memory: failed to apply ${event.id}: ${err.message}`),
          ),
        ),
      markSeq: (seq) => Effect.sync(() => void setSeqStmt.run(seq)),
    });

    const remember = (
      content: string,
      opts?: { kind?: string; sourceEventId?: string | null },
    ): Effect.Effect<RememberResult, MemoryError> =>
      Effect.gen(function* () {
        const trimmed = content.trim();
        const now = Date.now();
        const embedding = yield* embedOrNull(trimmed);

        // Dedupe: refresh the closest existing memory instead of stacking
        // near-identical rows.
        if (embedding) {
          const rows = yield* loadRows();
          let best: { row: MemoryRow; score: number } | null = null;
          for (const row of rows) {
            if (!row.embedding) continue;
            const score = cosine(
              embedding,
              JSON.parse(row.embedding) as number[],
            );
            if (!best || score > best.score) best = { row, score };
          }
          if (best && best.score >= DEDUPE_THRESHOLD) {
            const { row } = best;
            yield* write(
              {
                memoryId: row.id,
                content: trimmed,
                kind: row.kind,
                sourceEventId: row.source_event_id,
                createdAt: row.created_at,
                updatedAt: now,
              },
              embedding,
            );
            return {
              record: {
                ...toRecord(row),
                content: trimmed,
                updatedAt: now,
              },
              deduped: true,
            };
          }
        }

        const record: MemoryRecord = {
          id: uuidv7(),
          content: trimmed,
          kind: opts?.kind ?? "fact",
          sourceEventId: opts?.sourceEventId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        yield* write(
          {
            memoryId: record.id,
            content: record.content,
            kind: record.kind,
            sourceEventId: record.sourceEventId,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          },
          embedding,
        );
        return { record, deduped: false };
      });

    const recall = (
      query: string,
      opts?: { limit?: number; minScore?: number },
    ): Effect.Effect<RecalledMemory[], MemoryError> =>
      Effect.gen(function* () {
        const limit = opts?.limit ?? DEFAULT_RECALL_LIMIT;
        const minScore = opts?.minScore ?? DEFAULT_MIN_SCORE;
        const embedding = yield* embedOrNull(query);

        if (!embedding) {
          // No model → best effort: most recently touched memories.
          const rows = yield* sql(
            "recent",
            () => recentStmt.all(limit) as MemoryRow[],
          );
          return rows.map((r) => ({ ...toRecord(r), score: 0 }));
        }

        const rows = yield* loadRows();
        return rows
          .filter((r) => r.embedding)
          .map((r) => ({
            ...toRecord(r),
            score: cosine(embedding, JSON.parse(r.embedding!) as number[]),
          }))
          .filter((r) => r.score >= minScore)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
      });

    const list = (limit = 100): Effect.Effect<MemoryRecord[], MemoryError> =>
      sql("list", () => (recentStmt.all(limit) as MemoryRow[]).map(toRecord));

    const forget = (id: string): Effect.Effect<boolean, MemoryError> =>
      Effect.gen(function* () {
        const row = yield* sql("get", () => getStmt.get(id) as MemoryRow | undefined);
        if (!row) return false;
        yield* write(
          {
            memoryId: row.id,
            content: null,
            kind: row.kind,
            sourceEventId: row.source_event_id,
            createdAt: row.created_at,
            updatedAt: Date.now(),
          },
          null,
        );
        return true;
      });

    const count = (): Effect.Effect<number, MemoryError> =>
      sql("count", () => (countStmt.get() as { n: number }).n);

    const description =
      "Long-term memory store. Persists short natural-language facts about " +
      "the user, embedded with MiniLM for semantic recall; skills read it via " +
      "ctx.memory and the fallback responder injects relevant memories into " +
      "general conversation.";

    return { remember, recall, list, forget, count, description };
  });

export class Memory extends Context.Service<
  Memory,
  Effect.Success<typeof makeMemory>
>()("Memory") {
  /** Without the classifier: tests provide their own embedder. */
  static readonly Live = Layer.effect(Memory)(makeMemory);
  /** Needs `Events` and `EventLog` from the caller (runtime.layer.ts). */
  static readonly Default = Memory.Live.pipe(Layer.provide(Classifier.Default));
}