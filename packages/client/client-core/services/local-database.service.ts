/**
 * The local message store as an Effect service. A client supplies the
 * storage (IndexedDB, the iOS key-value store, memory in tests) as an
 * `ILocalDatabaseAdapter`; `LocalDatabase.layer(adapter)` turns it into the
 * service, normalising every row it hands out to a `ChatMessage`.
 */

import { Context, Effect, Layer, Option, Schema } from "effect";

import type { ILocalDatabaseAdapter, Message } from "../message";
import type { ThreadCard } from "../thread-cards";
import { ThreadCardSchema, type ChatMessage } from "./chat-data.schema";

/** How many of the most recent messages `load` returns. */
export const INITIAL_MESSAGE_PAGE_SIZE = 25;

const toErrorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

const normalizeRole = (role: string): "user" | "assistant" =>
  role === "user" ? "user" : "assistant";

/**
 * A stored or wire message as a `ChatMessage`. Persisted rows may carry
 * snake_case or Date timestamps and roles other than user/assistant.
 */
export const toChatMessage = (m: Message): ChatMessage => {
  const raw = m as Message & { created_at?: unknown };
  const createdAt: unknown = raw.createdAt ?? raw.created_at;
  return {
    id: m.id,
    content: m.content,
    role: normalizeRole(m.role),
    createdAt:
      createdAt instanceof Date
        ? createdAt.toISOString()
        : String(createdAt ?? new Date().toISOString()),
    type: m.type,
    ...(m.metadata !== undefined ? { metadata: m.metadata } : {}),
    ...(m.pending !== undefined ? { pending: m.pending } : {}),
  };
};

const StoredThreadCards = Schema.fromJsonString(
  Schema.Array(ThreadCardSchema),
);
const decodeThreadCards = Schema.decodeUnknownOption(StoredThreadCards);
const encodeThreadCards = Schema.encodeSync(StoredThreadCards);

export class LocalDatabase extends Context.Service<
  LocalDatabase,
  {
    /** The most recent page of messages and the newest stored id. */
    readonly load: Effect.Effect<
      {
        readonly messages: ReadonlyArray<ChatMessage>;
        readonly maxMessageId: string | null;
      },
      Error
    >;
    /** Up to `limit` messages strictly older than `beforeId`. */
    readonly loadOlder: (
      beforeId: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ChatMessage>, Error>;
    /** Upsert a message by id; returns the stored row. */
    readonly save: (message: ChatMessage) => Effect.Effect<ChatMessage, Error>;
    /**
     * The saved thread cards; none when the store keeps none, can't be read,
     * or holds another shape (an older or newer build).
     */
    readonly loadThreads: Effect.Effect<ReadonlyArray<ThreadCard>>;
    /** Replace the saved thread cards. */
    readonly saveThreads: (
      cards: ReadonlyArray<ThreadCard>,
    ) => Effect.Effect<void, Error>;
    readonly reset: Effect.Effect<void, Error>;
  }
>()("@laika/client/LocalDatabase") {
  static layer(adapter: ILocalDatabaseAdapter): Layer.Layer<LocalDatabase> {
    // initialize() is idempotent; calling it per operation is what the
    // adapters expect (the first call opens the store).
    // A function declaration, not a generic arrow: some TSX test
    // transform parses .ts as TSX, where `<A>(…) =>` reads as a JSX tag.
    function run<A>(f: () => Promise<A>) {
      return Effect.tryPromise({
        try: () => adapter.initialize().then(f),
        catch: (e) => new Error(toErrorMessage(e)),
      });
    }

    return Layer.succeed(LocalDatabase, {
      load: run(async () => {
        const [messages, maxMessageId] = await Promise.all([
          adapter.getRecentMessages(INITIAL_MESSAGE_PAGE_SIZE),
          adapter.getMaxMessageId(),
        ]);
        return { messages: messages.map(toChatMessage), maxMessageId };
      }),
      loadOlder: (beforeId, limit) =>
        run(async () => {
          const older = adapter.getOlderMessages
            ? await adapter.getOlderMessages(beforeId, limit)
            : (await adapter.getAllMessages())
                .filter((m) => m.id < beforeId)
                .slice(-limit);
          return older.map(toChatMessage);
        }),
      save: (m) =>
        run(async () => {
          const saved = await adapter.createMessageWithId(
            m.id,
            m.type,
            m.content,
            m.role,
            m.createdAt,
            m.metadata ?? undefined,
          );
          return toChatMessage(saved);
        }),
      loadThreads: run(async () => (await adapter.getThreadCards?.()) ?? null).pipe(
        Effect.map((json) => Option.getOrElse(decodeThreadCards(json), () => [])),
        Effect.orElseSucceed(() => []),
      ),
      saveThreads: (cards) =>
        run(async () => {
          await adapter.saveThreadCards?.(encodeThreadCards(cards));
        }),
      reset: run(() => adapter.resetDatabase()),
    });
  }
}
