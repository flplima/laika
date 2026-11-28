// ILocalDatabaseAdapter implementation over the KV store — the iOS Native
// counterpart of web/database/IndexedDBAdapter.ts.

import type {
  ILocalDatabaseAdapter,
  Message,
} from '@laika/client/client-core/message';
import { uuidv7 } from '@laika/shared/uuid-v7';
import type { KvStore } from './ios.kv.js';

const MSG_PREFIX = 'msg:';
const THREAD_CARDS_KEY = 'laika.threadCards';

/** Well-formed UUIDv7 check — legacy/junk ids must never become the SSE cursor. */
const isUuidV7 = (id: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    id,
  );

export class KvDatabaseAdapter implements ILocalDatabaseAdapter {
  constructor(private kv: KvStore) {}

  async initialize(): Promise<void> {
    /* KV stores need no schema setup */
  }

  async createMessage(
    type: string,
    content: string,
    role: string,
  ): Promise<Message> {
    return this.createMessageWithId(
      uuidv7(),
      type,
      content,
      role,
      new Date().toISOString(),
    );
  }

  async createMessageWithId(
    id: string,
    type: string,
    content: string,
    role: string,
    createdAt: string,
    metadata?: string,
  ): Promise<Message> {
    const message: Message = { id, type, content, role, createdAt, metadata };
    await this.kv.setItem(`${MSG_PREFIX}${id}`, JSON.stringify(message));
    return message;
  }

  private async fetchRows(keys: string[]): Promise<Message[]> {
    if (keys.length === 0) return [];
    const rows = this.kv.getItems
      ? await this.kv.getItems(keys)
      : await Promise.all(keys.map((k) => this.kv.getItem(k)));
    const messages: Message[] = [];
    for (const row of rows) {
      if (!row) continue;
      try {
        messages.push(JSON.parse(row) as Message);
      } catch {
        /* skip corrupt rows */
      }
    }
    messages.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return messages;
  }

  async getAllMessages(): Promise<Message[]> {
    const keys = await this.kv.getKeys(MSG_PREFIX);
    return this.fetchRows(keys);
  }

  async getRecentMessages(limit = 25): Promise<Message[]> {
    const keys = (await this.kv.getKeys(MSG_PREFIX)).sort();
    return this.fetchRows(keys.slice(-limit));
  }

  async getOlderMessages(beforeId: string, limit = 25): Promise<Message[]> {
    const cutoffKey = `${MSG_PREFIX}${beforeId}`;
    const keys = (await this.kv.getKeys(MSG_PREFIX))
      .filter((k) => k < cutoffKey)
      .sort();
    return this.fetchRows(keys.slice(-limit));
  }

  async getMaxMessageId(): Promise<string | null> {
    const keys = await this.kv.getKeys(MSG_PREFIX);
    let max: string | null = null;
    for (const key of keys) {
      const id = key.slice(MSG_PREFIX.length);
      if (!isUuidV7(id)) continue;
      if (max === null || id > max) max = id;
    }
    return max;
  }

  async getThreadCards(): Promise<string | null> {
    return this.kv.getItem(THREAD_CARDS_KEY);
  }

  async saveThreadCards(json: string): Promise<void> {
    await this.kv.setItem(THREAD_CARDS_KEY, json);
  }

  async resetDatabase(): Promise<void> {
    const keys = await this.kv.getKeys(MSG_PREFIX);
    await Promise.all(
      [...keys, THREAD_CARDS_KEY].map((k) => this.kv.removeItem(k)),
    );
  }
}
