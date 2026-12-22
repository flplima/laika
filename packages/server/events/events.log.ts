import { Context, Effect, Layer, Stream } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { openDb } from "../runtime/runtime.db";
import { EventLogError } from "../runtime/runtime.errors";
import type { BaseEventJSON } from "@laika/shared/base-event.class";

interface Row {
  id: string;
  type: string;
  causation_id: string | null;
  timestamp: number;
  source: string;
  data: string;
  skill?: string | null;
  handler?: string | null;
  origin?: string | null;
  seq?: number | null;
}

const rowToEvent = (row: Row): BaseEventJSON => ({
  id: row.id,
  type: row.type,
  causationId: row.causation_id,
  timestamp: row.timestamp,
  source: row.source as "client" | "server",
  data: JSON.parse(row.data),
  ...(row.origin ? { origin: row.origin } : {}),
  ...(typeof row.seq === "number" ? { seq: row.seq } : {}),
});

/** Bound for "no upper seq limit" in the bounded stream queries. */
const NO_SEQ_LIMIT = Number.MAX_SAFE_INTEGER;

/**
 * A logged event plus the (best-effort) provenance columns added by migration:
 * which `skill`/`handler` the emitting fiber was running on. Both are `null`
 * for events emitted outside a skill, and for rows written before the columns
 * existed. Used to build the `/api/messages/:id` causation stack trace.
 */
export interface StoredEvent extends BaseEventJSON {
  readonly skill: string | null;
  readonly handler: string | null;
}

const rowToStored = (row: Row): StoredEvent => ({
  ...rowToEvent(row),
  skill: row.skill ?? null,
  handler: row.handler ?? null,
});

/** Provenance recorded alongside an emitted event. */
export interface EventOrigin {
  readonly skill: string;
  readonly handler: string;
}

const fail = (cause: unknown, message: string) =>
  new EventLogError({ cause, message });

const makeEventLog = Effect.gen(function* () {
    const dbPath = yield* AppConfig.eventsDbPath;
    const node = yield* AppConfig.node;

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
      CREATE TABLE IF NOT EXISTS events (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        causation_id TEXT,
        timestamp    INTEGER NOT NULL,
        source       TEXT NOT NULL,
        data         TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_type ON events(type);
      CREATE INDEX IF NOT EXISTS events_causation ON events(causation_id);
      CREATE INDEX IF NOT EXISTS events_timestamp ON events(timestamp);
    `);

    // Provenance migration: which skill+handler produced each server event.
    // `ADD COLUMN` throws if the column already exists, so each is best-effort —
    // older logs get upgraded in place, fresh logs already have the columns.
    for (const stmt of [
      `ALTER TABLE events ADD COLUMN skill TEXT`,
      `ALTER TABLE events ADD COLUMN handler TEXT`,
    ]) {
      try {
        db.exec(stmt);
      } catch {
        /* column already exists */
      }
    }

    // Several-servers migration: `origin` is the node that first wrote the
    // event, `seq` this database's own arrival order (strictly increasing,
    // unique). An existing log is upgraded in place: every row so far was
    // written here, so origin = this node and seq follows id order. Every step
    // is idempotent — only rows still missing a value are touched.
    for (const stmt of [
      `ALTER TABLE events ADD COLUMN origin TEXT`,
      `ALTER TABLE events ADD COLUMN seq INTEGER`,
    ]) {
      try {
        db.exec(stmt);
      } catch {
        /* column already exists */
      }
    }
    const backfill = Effect.try({
      try: () => {
        db.exec("BEGIN");
        db.prepare(`UPDATE events SET origin = ? WHERE origin IS NULL`).run(node);
        db.exec(`
          UPDATE events SET seq = base.m + numbered.rn
          FROM (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM events WHERE seq IS NULL
          ) AS numbered,
          (SELECT COALESCE(MAX(seq), 0) AS m FROM events) AS base
          WHERE events.id = numbered.id
        `);
        db.exec("COMMIT");
      },
      catch: (cause) => {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* no open transaction */
        }
        return fail(cause, "Failed to backfill origin/seq");
      },
    });
    yield* Effect.orDie(backfill);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS events_seq ON events(seq);
      CREATE INDEX IF NOT EXISTS events_origin_id ON events(origin, id);
    `);

    // The arrival counter. This process is the database's only writer and
    // every write below is synchronous, so a counter in memory is exact.
    let headSeq =
      (db.prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM events`).get() as {
        n: number;
      }).n;

    // Positional (not @named) params: libsql 0.5.29 panics ("Option::unwrap()
    // on None", statement.rs:396) when binding named params to a write on an
    // embedded replica. Positional binds are unaffected. Order matches columns.
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO events (id, type, causation_id, timestamp, source, data, skill, handler, origin, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const getStmt = db.prepare(`SELECT * FROM events WHERE id = ?`);
    const answerStmt = db.prepare(
      `SELECT 1 AS found FROM events
        WHERE type = 'MessageActionSelectedEvent'
          AND json_extract(data, '$.messageId') = ?
        LIMIT 1`,
    );
    const childrenStmt = db.prepare(
      `SELECT * FROM events WHERE causation_id = ? ORDER BY id ASC`,
    );
    const streamAllStmt = db.prepare(`SELECT * FROM events ORDER BY id ASC`);
    const streamAllBoundedStmt = db.prepare(
      `SELECT * FROM events WHERE seq <= ? ORDER BY id ASC`,
    );
    const streamSinceStmt = db.prepare(
      `SELECT * FROM events WHERE id > ? AND seq <= ? ORDER BY id ASC`,
    );
    const streamAfterSeqStmt = db.prepare(
      `SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq ASC`,
    );
    const streamOriginStmt = db.prepare(
      `SELECT * FROM events WHERE origin = ? AND id > ? AND seq <= ? ORDER BY id ASC`,
    );
    const maxIdForOriginStmt = db.prepare(
      `SELECT MAX(id) AS id FROM events WHERE origin = ?`,
    );
    const countAfterSeqStmt = db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE seq > ?`,
    );
    const countAfterSeqTypeStmt = db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE seq > ? AND type = ?`,
    );
    const tailStmt = db.prepare(
      `SELECT * FROM events ORDER BY id DESC LIMIT ?`,
    );
    const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM events`);
    const countFromStmt = db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE id > ?`,
    );
    const countFromTypeStmt = db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE id > ? AND type = ?`,
    );
    const countTypeStmt = db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE type = ?`,
    );
    const resetStmt = db.prepare(`DELETE FROM events`);

    /**
     * Insert-if-absent. A new row gets the next `seq`; its `origin` is
     * `event.origin` when set (an event replicated from a peer keeps the node
     * that first wrote it) and this node otherwise. A duplicate id is a no-op
     * that reports `isNew: false` and the seq it already has.
     */
    const append = (
      event: BaseEventJSON,
      provenance?: EventOrigin | null,
    ): Effect.Effect<{ isNew: boolean; seq: number; origin: string }, EventLogError> =>
      Effect.try({
        try: () => {
          const seq = headSeq + 1;
          const origin = event.origin ?? node;
          const info = insertStmt.run(
            event.id,
            event.type,
            event.causationId,
            event.timestamp,
            event.source,
            JSON.stringify(event.data ?? null),
            provenance?.skill ?? null,
            provenance?.handler ?? null,
            origin,
            seq,
          );
          if (info.changes > 0) {
            headSeq = seq;
            return { isNew: true, seq, origin };
          }
          const row = getStmt.get(event.id) as Row | undefined;
          return {
            isNew: false,
            seq: row?.seq ?? 0,
            origin: row?.origin ?? origin,
          };
        },
        catch: (cause) => fail(cause, `Failed to append event ${event.id}`),
      });

    /**
     * Store an event replicated from a peer, keeping its id, type, timestamp,
     * source, causation and origin. Reports whether it was new here.
     */
    const appendReplicated = (
      event: BaseEventJSON & { origin: string },
    ): Effect.Effect<{ isNew: boolean; seq: number; origin: string }, EventLogError> =>
      append(event, null);

    /** Whether an event with this id is already in the log. */
    const has = (id: string): Effect.Effect<boolean, EventLogError> =>
      Effect.try({
        try: () => getStmt.get(id) !== undefined,
        catch: (cause) => fail(cause, `Failed to look up event ${id}`),
      });

    /** Whether the log holds an answer (`MessageActionSelectedEvent`) to `messageId`. */
    const hasAnswer = (
      messageId: string,
    ): Effect.Effect<boolean, EventLogError> =>
      Effect.try({
        try: () => answerStmt.get(messageId) !== undefined,
        catch: (cause) => fail(cause, `Failed to look up an answer to ${messageId}`),
      });

    /** The highest `seq` written so far (0 for an empty log). */
    const maxSeq: Effect.Effect<number> = Effect.sync(() => headSeq);

    /** The newest event id `origin` wrote, as far as this log knows. */
    const maxIdForOrigin = (
      origin: string,
    ): Effect.Effect<string | null, EventLogError> =>
      Effect.try({
        try: () =>
          (maxIdForOriginStmt.get(origin) as { id: string | null } | undefined)
            ?.id ?? null,
        catch: (cause) => fail(cause, `Failed to read head of ${origin}`),
      });

    const getById = (
      id: string,
    ): Effect.Effect<BaseEventJSON | null, EventLogError> =>
      Effect.try({
        try: () => {
          const row = getStmt.get(id) as Row | undefined;
          return row ? rowToEvent(row) : null;
        },
        catch: (cause) => fail(cause, `Failed to fetch event ${id}`),
      });

    /** Like {@link getById} but includes the skill/handler provenance columns. */
    const getStored = (
      id: string,
    ): Effect.Effect<StoredEvent | null, EventLogError> =>
      Effect.try({
        try: () => {
          const row = getStmt.get(id) as Row | undefined;
          return row ? rowToStored(row) : null;
        },
        catch: (cause) => fail(cause, `Failed to fetch event ${id}`),
      });

    /** Direct children: events whose `causationId` is `id` (the forward chain). */
    const childrenOf = (
      id: string,
    ): Effect.Effect<StoredEvent[], EventLogError> =>
      Effect.try({
        try: () => (childrenStmt.all(id) as Row[]).map(rowToStored),
        catch: (cause) => fail(cause, `Failed to fetch children of ${id}`),
      });

    const iterStream = (
      make: () => IterableIterator<Row>,
    ): Stream.Stream<BaseEventJSON, EventLogError> =>
      Stream.unwrap(
        Effect.try({
          try: () =>
            Stream.fromIteratorSucceed(make()).pipe(Stream.map(rowToEvent)),
          catch: (cause) => fail(cause, `Failed to stream events`),
        }),
      );

    /**
     * Events with id > `sinceId` (all of them for `null`), in id order.
     * `maxSeq` bounds the read to rows that had arrived by then, which is how
     * the SSE route splits replay from live tail without a gap or a repeat.
     */
    const streamFrom = (
      sinceId: string | null,
      maxSeq: number = NO_SEQ_LIMIT,
    ): Stream.Stream<BaseEventJSON, EventLogError> =>
      iterStream(() =>
        sinceId
          ? (streamSinceStmt.iterate(sinceId, maxSeq) as IterableIterator<Row>)
          : (streamAllBoundedStmt.iterate(maxSeq) as IterableIterator<Row>),
      );

    /** Events that arrived here after `afterSeq`, in arrival (seq) order. */
    const streamAfterSeq = (
      afterSeq: number,
      maxSeq: number = NO_SEQ_LIMIT,
    ): Stream.Stream<BaseEventJSON, EventLogError> =>
      iterStream(
        () => streamAfterSeqStmt.iterate(afterSeq, maxSeq) as IterableIterator<Row>,
      );

    /** Events first written by `origin`, with id > `sinceId`, in id order. */
    const streamOrigin = (
      origin: string,
      sinceId: string | null,
      maxSeq: number = NO_SEQ_LIMIT,
    ): Stream.Stream<BaseEventJSON, EventLogError> =>
      iterStream(
        () =>
          streamOriginStmt.iterate(origin, sinceId ?? "", maxSeq) as IterableIterator<Row>,
      );

    /** How many events arrived after `afterSeq` (of one `type`, if given). */
    const countAfterSeq = (
      afterSeq: number,
      type?: string,
    ): Effect.Effect<number, EventLogError> =>
      Effect.try({
        try: () =>
          (
            (type === undefined
              ? countAfterSeqStmt.get(afterSeq)
              : countAfterSeqTypeStmt.get(afterSeq, type)) as { n: number }
          ).n,
        catch: (cause) => fail(cause, `Failed to count events`),
      });

    const all = (): Effect.Effect<BaseEventJSON[], EventLogError> =>
      Effect.try({
        try: () => {
          const rows = streamAllStmt.all() as Row[];
          return rows.map(rowToEvent);
        },
        catch: (cause) => fail(cause, `Failed to list events`),
      });

    /**
     * The most recent `limit` events, oldest-first, with provenance. Backs the
     * visualizer's SSE replay so a freshly attached client sees recent history
     * without walking the whole log (UUIDv7 ids are lex-sortable, so `ORDER BY
     * id DESC LIMIT n` is the tail).
     */
    const tail = (limit: number): Effect.Effect<StoredEvent[], EventLogError> =>
      Effect.try({
        try: () =>
          (tailStmt.all(Math.max(0, limit)) as Row[])
            .map(rowToStored)
            .reverse(),
        catch: (cause) => fail(cause, `Failed to tail event log`),
      });

    /**
     * How many events `streamFrom(sinceId)` will yield. The SSE handler sends
     * this up front so a client can show real progress while it catches up
     * instead of trickling messages onto the screen one at a time.
     *
     * It's a count of ROWS, so it can run slightly ahead of what the client
     * actually renders (a non-UUIDv7 row is dropped in the stream). That's why
     * the client treats it as a hint and finishes on the `live` marker rather
     * than on the count.
     */
    const countFrom = (
      sinceId: string | null,
      type?: string,
    ): Effect.Effect<number, EventLogError> =>
      Effect.try({
        try: () => {
          const row =
            type === undefined
              ? sinceId === null
                ? countStmt.get()
                : countFromStmt.get(sinceId)
              : sinceId === null
                ? countTypeStmt.get(type)
                : countFromTypeStmt.get(sinceId, type);
          return (row as { n: number }).n;
        },
        catch: (cause) => fail(cause, `Failed to count events`),
      });

    const count = (): Effect.Effect<number, EventLogError> =>
      Effect.try({
        try: () => (countStmt.get() as { n: number }).n,
        catch: (cause) => fail(cause, `Failed to count events`),
      });

    const reset = (): Effect.Effect<void, EventLogError> =>
      Effect.try({
        try: () => {
          resetStmt.run();
        },
        catch: (cause) => fail(cause, `Failed to reset event log`),
      });

    return {
      node,
      append,
      appendReplicated,
      has,
      hasAnswer,
      maxSeq,
      maxIdForOrigin,
      streamAfterSeq,
      streamOrigin,
      countAfterSeq,
      getById,
      getStored,
      childrenOf,
      streamFrom,
      all,
      tail,
      countFrom,
      count,
      reset,
    };
  });

export class EventLog extends Context.Service<
  EventLog,
  Effect.Success<typeof makeEventLog>
>()("EventLog") {
  static readonly Default = Layer.effect(EventLog)(makeEventLog);
}