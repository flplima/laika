import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { openDb } from "../runtime/runtime.db";
import {
  MessageActionSelectedEvent,
  MessageCreatedEvent,
} from "@laika/shared/events";
import type {
  MessageActionSelectedData,
  MessageCreatedData,
} from "@laika/shared/events";
import type { ProjectedMessage } from "@laika/shared/message.class";
import type { BaseEventJSON } from "@laika/shared/base-event.class";

interface MessageRow {
  id: string;
  content: string;
  role: string;
  type: string;
  metadata: string | null;
  created_at: string;
  causation_id: string | null;
  actions: string | null;
  answered: number;
  selected_action: string | null;
}

const rowToMessage = (row: MessageRow): ProjectedMessage => ({
  id: row.id,
  content: row.content,
  role: row.role as ProjectedMessage["role"],
  type: row.type as ProjectedMessage["type"],
  metadata: row.metadata ? JSON.parse(row.metadata) : null,
  createdAt: row.created_at,
  causationId: row.causation_id,
  actions: row.actions ? (JSON.parse(row.actions) as string[]) : null,
  answered: row.answered === 1,
  selectedAction: row.selected_action,
});

export const isMessageEvent = (
  e: BaseEventJSON,
): e is BaseEventJSON<MessageCreatedData> =>
  e.type === MessageCreatedEvent.type;

export const isActionSelectedEvent = (
  e: BaseEventJSON,
): e is BaseEventJSON<MessageActionSelectedData> =>
  e.type === MessageActionSelectedEvent.type;

/**
 * Owns the SQLite handle for the projected messages table. Exposes Effect-
 * returning reads and a write-side `apply` used by `MessageProjectionLive`.
 */
const makeMessagesRead = Effect.gen(function* () {
      // Derived projection rebuilt from the event log — a plain local libsql
      // file.
      const dbPath = yield* AppConfig.messagesDbPath;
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
      CREATE TABLE IF NOT EXISTS messages (
        id           TEXT PRIMARY KEY,
        content      TEXT NOT NULL,
        role         TEXT NOT NULL,
        type         TEXT NOT NULL DEFAULT 'text',
        metadata     TEXT,
        created_at   TEXT NOT NULL,
        causation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);
      CREATE INDEX IF NOT EXISTS messages_role ON messages(role);
    `);

      // Migrations for action-button state. `ADD COLUMN` throws if the column
      // already exists, so each is best-effort — older DBs get upgraded in
      // place, fresh DBs already have nothing to add.
      for (const stmt of [
        `ALTER TABLE messages ADD COLUMN actions TEXT`,
        `ALTER TABLE messages ADD COLUMN answered INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE messages ADD COLUMN selected_action TEXT`,
      ]) {
        try {
          db.exec(stmt);
        } catch {
          /* column already exists */
        }
      }

      // Several servers: a replicated event can arrive out of id order, so a
      // selection may land before the message it answers. `selections` keeps
      // every selection seen, and `apply` folds a pending one into the row it
      // inserts, so the result does not depend on arrival order. `meta.seq`
      // is the event log's arrival counter as of the last applied event: the
      // boot catch-up resumes from it, which (unlike the max message id) also
      // covers events that arrived late with older ids.
      db.exec(`
      CREATE TABLE IF NOT EXISTS selections (
        message_id TEXT PRIMARY KEY,
        selected   TEXT
      );
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);
      const recordSelectionStmt = db.prepare(`
      INSERT INTO selections (message_id, selected) VALUES (?, ?)
      ON CONFLICT(message_id) DO UPDATE SET selected = excluded.selected
    `);
      const pendingSelectionStmt = db.prepare<{ selected: string | null }>(
        `SELECT selected FROM selections WHERE message_id = ?`,
      );
      const getSeqStmt = db.prepare<{ value: number }>(
        `SELECT value FROM meta WHERE key = 'seq'`,
      );
      const setSeqStmt = db.prepare(`
      INSERT INTO meta (key, value) VALUES ('seq', ?)
      ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)
    `);
      const noteSeq = (event: BaseEventJSON): void => {
        if (typeof event.seq === "number") setSeqStmt.run(event.seq);
      };

      const upsertStmt = db.prepare(`
      INSERT INTO messages (id, content, role, type, metadata, created_at, causation_id, actions)
      VALUES (@id, @content, @role, @type, @metadata, @created_at, @causation_id, @actions)
      ON CONFLICT(id) DO NOTHING
    `);
      const selectActionStmt = db.prepare(`
      UPDATE messages SET answered = 1, selected_action = @selected WHERE id = @id
    `);
      const maxStmt = db.prepare<{ max_id: string | null }>(
        `SELECT MAX(id) AS max_id FROM messages`,
      );
      const allStmt = db.prepare<MessageRow>(
        `SELECT * FROM messages ORDER BY created_at ASC`,
      );
      const recentStmt = db.prepare<MessageRow>(
        `SELECT * FROM messages ORDER BY created_at DESC LIMIT ?`,
      );
      const byIdStmt = db.prepare<MessageRow>(
        `SELECT * FROM messages WHERE id = ?`,
      );

      const apply = (
        event: BaseEventJSON<MessageCreatedData>,
      ): Effect.Effect<void> =>
        Effect.sync(() => {
          const d = event.data;
          upsertStmt.run({
            id: event.id,
            content: d.content,
            role: d.role,
            type: d.type ?? "text",
            metadata: d.metadata ? JSON.stringify(d.metadata) : null,
            created_at: new Date(event.timestamp).toISOString(),
            causation_id: event.causationId,
            actions:
              d.actions && d.actions.length > 0
                ? JSON.stringify(d.actions)
                : null,
          });
          const pending = pendingSelectionStmt.get(event.id);
          if (pending) {
            selectActionStmt.run({ id: event.id, selected: pending.selected });
          }
          noteSeq(event);
        });

      const applySelection = (
        event: BaseEventJSON<MessageActionSelectedData>,
      ): Effect.Effect<void> =>
        Effect.sync(() => {
          recordSelectionStmt.run(event.data.messageId, event.data.selected);
          selectActionStmt.run({
            id: event.data.messageId,
            selected: event.data.selected,
          });
          noteSeq(event);
        });

      /** Record that the fold has seen the log up to `event` (any type). */
      const markSeen = (event: BaseEventJSON): Effect.Effect<void> =>
        Effect.sync(() => noteSeq(event));

      const maxId: Effect.Effect<string | null> = Effect.sync(
        () => maxStmt.get()?.max_id ?? null,
      );

      /** The log seq the projection has applied up to, if it has recorded one. */
      const lastSeq: Effect.Effect<number | null> = Effect.sync(
        () => getSeqStmt.get()?.value ?? null,
      );

      const all: Effect.Effect<ProjectedMessage[]> = Effect.sync(() =>
        allStmt.all().map(rowToMessage),
      );

      const recent = (limit: number): Effect.Effect<ProjectedMessage[]> =>
        Effect.sync(() => recentStmt.all(limit).map(rowToMessage).reverse());

      const getById = (id: string): Effect.Effect<ProjectedMessage | null> =>
        Effect.sync(() => {
          const row = byIdStmt.get(id);
          return row ? rowToMessage(row) : null;
        });

      return {
        apply,
        applySelection,
        markSeen,
        maxId,
        lastSeq,
        all,
        recent,
        getById,
      };
    });

export class MessagesRead extends Context.Service<
  MessagesRead,
  Effect.Success<typeof makeMessagesRead>
>()("MessagesRead") {
  static readonly Default = Layer.effect(MessagesRead)(makeMessagesRead);
}