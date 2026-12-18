import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SqliteBindValue = string | number | bigint | Uint8Array | null;

/**
 * Normalizes any JS value into a strict `node:sqlite` (`DatabaseSync`) parameter:
 * - `boolean` -> `1 | 0` (prevents Node 22+ `DatabaseSync` runtime TypeError)
 * - `undefined` / non-finite numbers -> `null`
 */
export function normalizeSqliteParam(value: unknown): SqliteBindValue {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  return JSON.stringify(value);
}

export function normalizeSqliteParams(
  ...values: readonly unknown[]
): SqliteBindValue[] {
  return values.map((v) => normalizeSqliteParam(v));
}

/**
 * Opens a SQLite database via native `node:sqlite` (`DatabaseSync`), guaranteeing:
 * 1. Parent directory (e.g. `.data/`) exists synchronously before opening.
 * 2. Full WAL + busy_timeout + synchronous NORMAL + foreign_keys pragmas for
 *    safe multi-process access between `api` and `worker`.
 */
export function openTanageSqlite(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

/**
 * Executes a multi-process read-then-write SQLite critical section inside
 * `BEGIN IMMEDIATE` (instead of deferred `BEGIN`) so SQLite honors `busy_timeout`
 * rather than throwing an immediate `SQLITE_BUSY` on write-lock upgrade.
 */
export function runInImmediateTransaction<T>(
  db: DatabaseSync,
  work: () => T,
): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = work();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback failure if connection/transaction was already aborted
    }
    throw error;
  }
}
