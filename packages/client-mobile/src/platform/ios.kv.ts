// Tiny async key-value store — the lowest common denominator across:
//  - native iOS (LaikaKVStorage NativeModule, UserDefaults/SQLite-backed)
//  - tests (in-memory)

export interface KvStore {
  getItem(key: string): Promise<string | null>;
  getItems?(keys: string[]): Promise<(string | null)[]>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  /** All keys starting with `prefix` (pass '' for every key). */
  getKeys(prefix: string): Promise<string[]>;
}

export class InMemoryKv implements KvStore {
  private store = new Map<string, string>();
  async getItem(key: string) {
    return this.store.get(key) ?? null;
  }
  async setItem(key: string, value: string) {
    this.store.set(key, value);
  }
  async removeItem(key: string) {
    this.store.delete(key);
  }
  async getKeys(prefix: string) {
    return Array.from(this.store.keys()).filter((k) => k.startsWith(prefix));
  }
}

interface NativeKvModule {
  getItem(key: string, callback: (value: string | null) => void): void;
  setItem(key: string, value: string, callback: () => void): void;
  removeItem(key: string, callback: () => void): void;
  getKeys(prefix: string, callback: (keys: string[]) => void): void;
}

/** Bridge to the iOS KVStorage native module. */
export class NativeKv implements KvStore {
  constructor(private module: NativeKvModule) {}
  getItem(key: string) {
    return new Promise<string | null>((resolve) =>
      this.module.getItem(key, resolve),
    );
  }
  setItem(key: string, value: string) {
    return new Promise<void>((resolve) =>
      this.module.setItem(key, value, resolve),
    );
  }
  removeItem(key: string) {
    return new Promise<void>((resolve) => this.module.removeItem(key, resolve));
  }
  getKeys(prefix: string) {
    return new Promise<string[]>((resolve) =>
      this.module.getKeys(prefix, resolve),
    );
  }
}

/** IndexedDB-backed KV for browser environments. */
export class IndexedDbKv implements KvStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('laika_ios_kv', 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('kv')) {
            req.result.createObjectStore('kv');
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  }

  private async tx<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const req = run(db.transaction('kv', mode).objectStore('kv'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async getItem(key: string) {
    const value = await this.tx('readonly', (s) => s.get(key));
    return typeof value === 'string' ? value : null;
  }
  async setItem(key: string, value: string) {
    await this.tx('readwrite', (s) => s.put(value, key));
  }
  async removeItem(key: string) {
    await this.tx('readwrite', (s) => s.delete(key));
  }
  async getKeys(prefix: string) {
    const keys = (await this.tx('readonly', (s) =>
      s.getAllKeys(),
    )) as IDBValidKey[];
    return keys.map(String).filter((k) => k.startsWith(prefix));
  }
}

declare const NativeModules: { KVStorage?: NativeKvModule } | undefined;

interface LaikaJscGlobals {
  __laikaKvGet?: (key: string) => string | null | undefined;
  __laikaKvGetMany?: (keys: string[]) => Array<string | null | undefined>;
  __laikaKvSet?: (key: string, value: string) => void;
  __laikaKvRemove?: (key: string) => void;
  __laikaKvKeys?: (prefix: string) => string[];
}

/** Pick the best available store for the current runtime. */
export function detectKvStore(): KvStore {
  const g = globalThis as unknown as LaikaJscGlobals;
  if (typeof g.__laikaKvGet === 'function' && typeof g.__laikaKvSet === 'function') {
    return {
      async getItem(key: string) {
        return g.__laikaKvGet!(key) ?? null;
      },
      async getItems(keys: string[]) {
        if (typeof g.__laikaKvGetMany === 'function') {
          const raw = g.__laikaKvGetMany(keys) ?? [];
          return raw.map((v) => v ?? null);
        }
        return keys.map((k) => g.__laikaKvGet!(k) ?? null);
      },
      async setItem(key: string, value: string) {
        g.__laikaKvSet!(key, value);
      },
      async removeItem(key: string) {
        g.__laikaKvRemove?.(key);
      },
      async getKeys(prefix: string) {
        return g.__laikaKvKeys?.(prefix) ?? [];
      },
    };
  }
  try {
    if (typeof NativeModules !== 'undefined' && NativeModules?.KVStorage) {
      return new NativeKv(NativeModules.KVStorage);
    }
  } catch {
    /* NativeModules not defined in this runtime */
  }
  if (typeof indexedDB !== 'undefined') return new IndexedDbKv();
  return new InMemoryKv();
}
