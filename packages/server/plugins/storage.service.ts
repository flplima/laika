import { Context, Effect, Layer, Queue } from "effect";
import {
  StorageChangedEvent,
  type StorageChangedData,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { AppConfig } from "../runtime/runtime.config";
import { openDb } from "../runtime/runtime.db";
import { Events, type ServerEvent } from "../events/events.service";
import { followEvents } from "../projections/state.follow";
import type { KVStore } from "./plugins.context";

/**
 * Skill-author KV storage, replicated across servers.
 *
 * Every `set`/`del` is a `StorageChangedEvent` in the log; the `skill_storage`
 * table is its projection, last write wins by event id, applied for local and
 * replicated events alike, and caught up from the log at boot. Deletes are
 * tombstones (`deleted = 1`), so an older write that arrives late from a peer
 * cannot bring a deleted key back.
 *
 * `KVStore` is synchronous, and emitting is not. A write goes to the table at
 * once, with no event id yet, so it is on disk when `set` returns; it also
 * lands in an in-memory overlay that `get`/`keys` read first, and a background
 * fiber turns it into the event, applies it to the table and clears the
 * overlay entry.
 *
 * A row with no event id (`event_id IS NULL`) is one the log does not know
 * yet: rows from before replication existed, and a write whose event a crash
 * cut off. They are emitted at boot, so they reach the other servers.
 *
 * Values hold OAuth tokens: nothing here logs one, and the event type is in
 * `SENSITIVE_EVENT_TYPES`.
 */

interface PendingWrite {
  readonly token: string;
  readonly skill: string;
  readonly key: string;
  /** JSON-encoded value; `null` for a delete. */
  readonly value: string | null;
}

const TYPES: ReadonlySet<string> = new Set([StorageChangedEvent.type]);
const SEP = "\u0000";

const makeSkillStorage = Effect.gen(function* () {
  const dbPath = yield* AppConfig.skillsDbPath;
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
    CREATE TABLE IF NOT EXISTS skill_storage (
      skill TEXT NOT NULL,
      key   TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (skill, key)
    );
    CREATE TABLE IF NOT EXISTS skill_storage_meta (
      name  TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
  `);
  // Replication migration. Existing rows keep `event_id` NULL until the
  // backfill below emits them.
  for (const stmt of [
    `ALTER TABLE skill_storage ADD COLUMN event_id TEXT`,
    `ALTER TABLE skill_storage ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      /* column already exists */
    }
  }

  const getStmt = db.prepare(
    "SELECT value FROM skill_storage WHERE skill = ? AND key = ? AND deleted = 0",
  );
  const keysStmt = db.prepare(
    "SELECT key FROM skill_storage WHERE skill = ? AND deleted = 0",
  );
  // Last write wins: a row only moves to a newer event. A legacy row (no
  // event id yet) loses to any event.
  const applyStmt = db.prepare(`
    INSERT INTO skill_storage (skill, key, value, deleted, event_id) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(skill, key) DO UPDATE SET
      value = excluded.value, deleted = excluded.deleted, event_id = excluded.event_id
    WHERE skill_storage.event_id IS NULL OR skill_storage.event_id < excluded.event_id
  `);
  const legacyStmt = db.prepare(
    "SELECT skill, key, value, deleted FROM skill_storage WHERE event_id IS NULL",
  );
  // A local write, durable before its event exists: no event id, so the event
  // that follows (or the boot backfill, after a crash) takes the row over.
  const writeNowStmt = db.prepare(`
    INSERT INTO skill_storage (skill, key, value, deleted, event_id) VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT(skill, key) DO UPDATE SET
      value = excluded.value, deleted = excluded.deleted, event_id = NULL
  `);
  const getSeqStmt = db.prepare(
    "SELECT value FROM skill_storage_meta WHERE name = 'seq'",
  );
  const setSeqStmt = db.prepare(`
    INSERT INTO skill_storage_meta (name, value) VALUES ('seq', ?)
    ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)
  `);

  const applyEvent = (event: ServerEvent): Effect.Effect<void> =>
    Effect.try(() => {
      const d = event.data as StorageChangedData;
      if (typeof d?.skill !== "string" || typeof d.key !== "string") return;
      const deleted = d.value === null || d.value === undefined;
      applyStmt.run(d.skill, d.key, deleted ? "null" : d.value, deleted ? 1 : 0, event.id);
    }).pipe(
      Effect.catch(() =>
        // Never the value: it may be a token.
        Effect.logError(`SkillStorage: failed to apply event ${event.id}`),
      ),
    );

  const emitChange = (data: StorageChangedData) =>
    events.emit({ type: StorageChangedEvent.type, data, causationId: null }).pipe(
      Effect.tap(applyEvent),
    );

  // ── Backfill: rows from before replication, emitted once. ─────────────────
  const legacy = legacyStmt.all() as Array<{
    skill: string;
    key: string;
    value: string;
    deleted: number;
  }>;
  if (legacy.length > 0) {
    yield* Effect.forEach(
      legacy,
      (row) =>
        emitChange({ skill: row.skill, key: row.key, value: row.deleted ? null : row.value }),
      { discard: true },
    ).pipe(
      Effect.catch((err) =>
        Effect.logError(`SkillStorage: backfill stopped, retried next boot: ${err.message}`),
      ),
    );
    yield* Effect.log(`SkillStorage: backfilled ${legacy.length} row(s) into the event log`);
  }

  // ── Projection: catch up, then follow local + replicated events. ──────────
  const fromSeq = (getSeqStmt.get() as { value: number } | undefined)?.value ?? 0;
  yield* followEvents({
    label: "SkillStorage",
    types: TYPES,
    fromSeq,
    apply: applyEvent,
    markSeq: (seq) => Effect.sync(() => void setSeqStmt.run(seq)),
  });

  // ── Local writes: overlay now, event right after. ─────────────────────────
  const overlay = new Map<string, PendingWrite>();
  const queue = yield* Queue.unbounded<PendingWrite>();

  const flushOne = (w: PendingWrite): Effect.Effect<void> =>
    emitChange({ skill: w.skill, key: w.key, value: w.value }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const k = w.skill + SEP + w.key;
          if (overlay.get(k)?.token === w.token) overlay.delete(k);
        }),
      ),
      Effect.catch((err) =>
        // The overlay keeps serving the value until restart.
        Effect.logError(
          `SkillStorage: could not record a write to ${w.skill}/${w.key}: ${err.message}`,
        ),
      ),
    );

  yield* Effect.forkScoped(Effect.forever(Queue.take(queue).pipe(Effect.flatMap(flushOne))));
  // On shutdown, record what is still queued.
  yield* Effect.addFinalizer(() =>
    Queue.clear(queue).pipe(
      Effect.flatMap((rest) => Effect.forEach(rest, flushOne, { discard: true })),
    ),
  );

  const write = (skill: string, key: string, value: string | null): void => {
    const w: PendingWrite = { token: uuidv7(), skill, key, value };
    overlay.set(skill + SEP + key, w);
    try {
      writeNowStmt.run(skill, key, value ?? "null", value === null ? 1 : 0);
    } catch {
      // The overlay still serves it, and the event below still records it.
    }
    Queue.offerUnsafe(queue, w);
  };

  /** Resolves once every local write so far is in the log and the table. */
  const flushed: Effect.Effect<void> = Effect.gen(function* () {
    while (overlay.size > 0) yield* Effect.sleep("5 millis");
  });

  const forSkill = (skill: string): KVStore => ({
    get: <T>(key: string): T | null => {
      const pending = overlay.get(skill + SEP + key);
      if (pending) return pending.value === null ? null : (JSON.parse(pending.value) as T);
      const row = getStmt.get(skill, key) as { value: string } | undefined;
      if (!row) return null;
      return JSON.parse(row.value) as T;
    },
    set: (key, value) => write(skill, key, JSON.stringify(value)),
    del: (key) => write(skill, key, null),
    keys: () => {
      const keys = new Set(
        (keysStmt.all(skill) as Array<{ key: string }>).map((r) => r.key),
      );
      for (const w of overlay.values()) {
        if (w.skill !== skill) continue;
        if (w.value === null) keys.delete(w.key);
        else keys.add(w.key);
      }
      return [...keys];
    },
  });

  return { forSkill, flushed };
});

export class SkillStorage extends Context.Service<
  SkillStorage,
  Effect.Success<typeof makeSkillStorage>
>()("SkillStorage") {
  static readonly Default = Layer.effect(SkillStorage)(makeSkillStorage);
}
