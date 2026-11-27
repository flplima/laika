import * as fs from "node:fs";
import * as path from "node:path";

/**
 * SQLite access for Laika, backed by [`libsql`](https://github.com/tursodatabase/libsql-js)
 * — a synchronous, better-sqlite3-compatible driver.
 *
 * Every database is a plain on-disk SQLite file with WAL, byte-compatible with
 * the better-sqlite3 files Laika used before.
 *
 * `libsql` exposes the same `pragma` / `exec` / `prepare(...).run|get|all|iterate`
 * surface as better-sqlite3, so call sites are unchanged apart from where they
 * obtain the handle.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Database = require("libsql") as new (file: string) => LibsqlDatabase;

export interface LibsqlStatement<R = unknown> {
  run(...args: any[]): { changes: number };
  get(...args: any[]): R | undefined;
  all(...args: any[]): R[];
  iterate(...args: any[]): IterableIterator<R>;
}

export interface LibsqlDatabase {
  pragma(s: string): unknown;
  exec(s: string): void;
  prepare<R = unknown>(s: string): LibsqlStatement<R>;
  close(): void;
}

export interface OpenDbOptions {
  /** Path of the SQLite file; its directory is created when missing. */
  filePath: string;
}

/** Open a local libsql database in WAL mode. */
export function openDb(opts: OpenDbOptions): LibsqlDatabase {
  fs.mkdirSync(path.dirname(opts.filePath), { recursive: true });
  const db = new Database(opts.filePath);
  db.pragma("journal_mode = WAL");
  return db;
}
