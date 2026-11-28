export interface Message {
  /** UUIDv7 from the server (= event id), or a client-generated UUIDv7 for
   *  pending user messages. Lex-sortable. */
  id: string;
  type: string;
  content: string;
  role: string;
  createdAt: string;
  metadata?: string;
  pending?: true;
}

/**
 * Interface that all local database adapters must implement — IndexedDB on
 * web, SQLite (native module) on iOS.
 */
export interface ILocalDatabaseAdapter {
  initialize(): Promise<void>;

  createMessage(type: string, content: string, role: string): Promise<Message>;

  createMessageWithId(
    id: string,
    type: string,
    content: string,
    role: string,
    createdAt: string,
    metadata?: string,
  ): Promise<Message>;

  getAllMessages(): Promise<Message[]>;

  getRecentMessages(limit?: number): Promise<Message[]>;

  /** Fetch up to `limit` messages strictly older than `beforeId` (UUIDv7). */
  getOlderMessages?(beforeId: string, limit?: number): Promise<Message[]>;

  /** UUIDv7 cursor of the most recent stored message, or null when empty. */
  getMaxMessageId(): Promise<string | null>;

  /**
   * The thread cards as last saved (JSON). A store that keeps no cursor
   * across restarts (the web's) leaves both out: replay rebuilds the cards.
   * `resetDatabase` clears them with the messages.
   */
  getThreadCards?(): Promise<string | null>;
  saveThreadCards?(json: string): Promise<void>;

  resetDatabase(): Promise<void>;
}
