import path from "node:path";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import type { Sql } from "postgres";
import type { MediaDbBackend } from "../../shared/contracts";
import {
  assertDatabaseEnvAllowed,
  formatPgliteLockError,
  initDatabase,
  isTransactionPoolerUrl,
  resolvePgDataDir,
} from "./client";
import type { TanagePgDatabase, TanageServerRole } from "./client";
import { schema } from "./schema";

export const TANAGE_STARTUP_ADVISORY_LOCK_KEY = 7261226 as const;

export interface StartupMigrationLockContext {
  readonly db: TanagePgDatabase;
  readonly backend: MediaDbBackend;
  readonly serverRole: TanageServerRole;
  readonly usedTransactionPoolerFallback: boolean;
  readonly runMigrations: () => Promise<void>;
}

export interface StartupMigrationLockOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly migrationsFolder?: string;
  readonly pgDataDir?: string;
}

let pgliteMutexTail: Promise<void> = Promise.resolve();

function withInProcessPgliteMutex<T>(task: () => Promise<T>): Promise<T> {
  const next = pgliteMutexTail.then(task, task);
  pgliteMutexTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function resolveMigrationsFolder(explicitFolder?: string): string {
  if (explicitFolder && explicitFolder.trim().length > 0) {
    return path.isAbsolute(explicitFolder)
      ? explicitFolder
      : path.resolve(process.cwd(), explicitFolder);
  }
  return path.resolve(process.cwd(), "drizzle");
}

/**
 * Shared startup lock coordinator for BOTH `runMigrations()` and `runLegacyImporter()`:
 * 1. Direct Postgres (`DIRECT_DATABASE_URL || DATABASE_URL` without pooler flags):
 *    - Pins a dedicated physical connection via `lockSql.reserve()`, acquires
 *      session-level `pg_advisory_lock(7261226)`, runs migrations + legacy import
 *      inside the locked window on a `max: 1, prepare: false` connection, and
 *      guarantees `pg_advisory_unlock(7261226)` + `reserved.release()` + `end()`
 *      in `finally`.
 * 2. Transaction Pooler (`:6543`, `pgbouncer=true`, `-pooler.`, `DB_POOLER_MODE=transaction`)
 *    without `DIRECT_DATABASE_URL`:
 *    - Logs a clear warning and wraps the entire startup sequence in an explicit
 *      `migrationSql.begin(async (txSql) => { await txSql\`SELECT pg_advisory_xact_lock(7261226)\`; ... })`
 *      transaction (never issuing session-level advisory locks or autocommit xact locks).
 * 3. Embedded PGlite (Dev single-process `all` without `DATABASE_URL`):
 *    - Serializes via in-process async mutex and reuses the singleton `PGlite`
 *      instance from `initDatabase()` (never opens a second handle to `.data/tanage-pgdata`).
 */
export async function withStartupMigrationLock<T>(
  fn: (ctx: StartupMigrationLockContext) => Promise<T>,
  options: StartupMigrationLockOptions = {},
): Promise<T> {
  const env = options.env ?? process.env;
  const migrationsFolder = resolveMigrationsFolder(options.migrationsFolder);
  const { databaseUrl, serverRole } = assertDatabaseEnvAllowed(env);

  const directUrl = env.DIRECT_DATABASE_URL?.trim() || null;
  const migrationUrl = directUrl ?? databaseUrl;

  if (migrationUrl) {
    const isPooler = isTransactionPoolerUrl(migrationUrl, env);

    if (!isPooler) {
      const lockSql = postgres(migrationUrl, { max: 1, prepare: false });
      const migrationSql = postgres(migrationUrl, { max: 1, prepare: false });
      const reserved = await lockSql.reserve();
      let lockAcquired = false;

      try {
        await reserved`SELECT pg_advisory_lock(7261226)`;
        lockAcquired = true;

        const migrationPgDb = drizzlePostgres(migrationSql, { schema });
        return await fn({
          db: migrationPgDb as unknown as TanagePgDatabase,
          backend: "postgres-js",
          serverRole,
          usedTransactionPoolerFallback: false,
          runMigrations: async () => {
            await migratePostgres(migrationPgDb, { migrationsFolder });
          },
        });
      } finally {
        await migrationSql.end({ timeout: 5 }).catch(() => undefined);
        try {
          if (lockAcquired) {
            await reserved`SELECT pg_advisory_unlock(7261226)`.catch(
              () => undefined,
            );
          }
        } finally {
          reserved.release();
          await lockSql.end({ timeout: 5 }).catch(() => undefined);
        }
      }
    }

    console.warn(
      "[tanage-db] Cảnh báo: Đang chạy migration qua Transaction Pooler mà thiếu DIRECT_DATABASE_URL. Khuyến nghị cấu hình DIRECT_DATABASE_URL trỏ tới kết nối PostgreSQL trực tiếp. Chuyển sang khóa giao dịch tường minh `pg_advisory_xact_lock(7261226)`.",
    );

    const migrationSql = postgres(migrationUrl, { max: 1, prepare: false });
    try {
      const result = await migrationSql.begin(async (txSql) => {
        await txSql`SELECT pg_advisory_xact_lock(7261226)`;
        const txPgDb = drizzlePostgres(txSql as unknown as Sql, { schema });
        return await fn({
          db: txPgDb as unknown as TanagePgDatabase,
          backend: "postgres-js",
          serverRole,
          usedTransactionPoolerFallback: true,
          runMigrations: async () => {
            await migratePostgres(txPgDb, { migrationsFolder });
          },
        });
      });
      return result as T;
    } finally {
      await migrationSql.end({ timeout: 5 }).catch(() => undefined);
    }
  }

  // Embedded PGlite path (single-process local dev)
  const pgDataDir = resolvePgDataDir(env, options.pgDataDir);
  return withInProcessPgliteMutex(async () => {
    try {
      const handle = await initDatabase({ env, pgDataDir });
      if (!handle.pgliteDb) {
        throw new Error(
          "[tanage-db] Trạng thái không nhất quán: khởi tạo PGlite thiếu phiên bản Drizzle.",
        );
      }
      const pgliteDb = handle.pgliteDb;
      return await fn({
        db: handle.db,
        backend: "pglite",
        serverRole,
        usedTransactionPoolerFallback: false,
        runMigrations: async () => {
          await migratePglite(pgliteDb, { migrationsFolder });
        },
      });
    } catch (error) {
      throw formatPgliteLockError(error, pgDataDir);
    }
  });
}

export async function runMigrations(
  options: StartupMigrationLockOptions = {},
): Promise<{
  readonly backend: MediaDbBackend;
  readonly migrationsFolder: string;
}> {
  const migrationsFolder = resolveMigrationsFolder(options.migrationsFolder);
  const backend = await withStartupMigrationLock(async (ctx) => {
    await ctx.runMigrations();
    return ctx.backend;
  }, options);

  return { backend, migrationsFolder };
}
