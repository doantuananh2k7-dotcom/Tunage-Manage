import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Sql } from "postgres";
import type { MediaDbBackend } from "../../shared/contracts";
import { schema } from "./schema";
import type { TanagePgDatabase, TanageSchema } from "./schema";

export type { TanagePgDatabase, TanageSchema };

export type TanageServerRole = "all" | "api" | "worker";

export interface TanageDatabaseHandle {
  readonly backend: MediaDbBackend;
  readonly db: TanagePgDatabase;
  readonly postgresDb?: PostgresJsDatabase<TanageSchema>;
  readonly pgliteDb?: PgliteDatabase<TanageSchema>;
  readonly sqlClient?: Sql;
  readonly pgliteClient?: PGlite;
  readonly pgDataDir?: string;
}

export interface InitDatabaseOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pgDataDir?: string;
}

let activeHandle: TanageDatabaseHandle | null = null;
let pendingInitPromise: Promise<TanageDatabaseHandle> | null = null;

export function parseTanageServerRole(
  raw: string | undefined,
): TanageServerRole {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "api" || normalized === "worker") {
    return normalized;
  }
  return "all";
}

export function resolvePgDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicitDir?: string,
): string {
  const raw = explicitDir?.trim() || env.TANAGE_PGDATA_DIR?.trim();
  if (raw && raw.length > 0) {
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }
  return path.resolve(process.cwd(), ".data", "tanage-pgdata");
}

/**
 * Detects Transaction Poolers where session-level prepared statements and
 * session-level advisory locks (`pg_advisory_lock`) are unsafe:
 * - Port `:6543` (Supabase / PgBouncer transaction pooler)
 * - Query param `pgbouncer=true`
 * - Hostname containing `-pooler.` (Neon transaction pooler)
 * - Explicit override `DB_POOLER_MODE=transaction`
 */
export function isTransactionPoolerUrl(
  url: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env.DB_POOLER_MODE?.trim().toLowerCase() === "transaction") {
    return true;
  }

  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return false;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.port === "6543") {
      return true;
    }
    if (parsed.searchParams.get("pgbouncer")?.trim().toLowerCase() === "true") {
      return true;
    }
    if (parsed.hostname.toLowerCase().includes("-pooler.")) {
      return true;
    }
    return false;
  } catch {
    const lower = trimmed.toLowerCase();
    return (
      /:6543(?:\/|\?|$)/.test(lower) ||
      /[?&]pgbouncer=true(?:&|$)/.test(lower) ||
      lower.includes("-pooler.")
    );
  }
}

export function assertDatabaseEnvAllowed(
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  readonly databaseUrl: string | null;
  readonly serverRole: TanageServerRole;
} {
  const databaseUrl = env.DATABASE_URL?.trim() || null;
  const serverRole = parseTanageServerRole(env.TANAGE_SERVER_ROLE);
  const isProd = env.NODE_ENV === "production";

  if (!databaseUrl && (isProd || serverRole !== "all")) {
    throw new Error(
      `[tanage-db] Thiếu biến môi trường DATABASE_URL. Chế độ nhúng PGlite chỉ được phép khi NODE_ENV !== "production" và TANAGE_SERVER_ROLE="all" (hiện tại: NODE_ENV="${env.NODE_ENV ?? "development"}", TANAGE_SERVER_ROLE="${serverRole}").`,
    );
  }

  return { databaseUrl, serverRole };
}

export function formatPgliteLockError(
  error: unknown,
  pgDataDir: string,
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const isLockLike =
    lower.includes("lock") ||
    lower.includes("ebusy") ||
    lower.includes("eagain") ||
    lower.includes("postmaster.pid") ||
    lower.includes("already") ||
    lower.includes("in use") ||
    lower.includes("fs error");

  if (isLockLike) {
    return new Error(
      `[tanage-db] Thư mục dữ liệu PGlite (${pgDataDir}) đang bị khóa bởi tiến trình khác (ví dụ: \`pnpm dev:api\` đang chạy). Hãy dừng tiến trình đang mở PGlite trước khi chạy \`pnpm db:migrate\`, hoặc cấu hình DATABASE_URL sang máy chủ PostgreSQL. Chi tiết gốc: ${message}`,
    );
  }

  return error instanceof Error ? error : new Error(message);
}

/**
 * Initializes (or returns the active singleton) PostgreSQL database handle:
 * - Uses `postgres` (`max: 10`, automatic `prepare: false` on Transaction Poolers
 *   or `DB_PREPARE=false`) when `DATABASE_URL` is configured.
 * - Automatically boots a single embedded `@electric-sql/pglite` instance under
 *   `.data/tanage-pgdata` in single-process local dev (`NODE_ENV !== "production"`
 *   and `TANAGE_SERVER_ROLE === "all"`).
 */
export async function initDatabase(
  options: InitDatabaseOptions = {},
): Promise<TanageDatabaseHandle> {
  if (activeHandle) {
    return activeHandle;
  }
  if (pendingInitPromise) {
    return pendingInitPromise;
  }

  const env = options.env ?? process.env;
  const { databaseUrl } = assertDatabaseEnvAllowed(env);

  pendingInitPromise = (async () => {
    if (databaseUrl) {
      const disablePrepare =
        env.DB_PREPARE?.trim().toLowerCase() === "false" ||
        isTransactionPoolerUrl(databaseUrl, env);

      const sqlClient = postgres(databaseUrl, {
        max: 10,
        prepare: !disablePrepare,
      });

      const postgresDb = drizzlePostgres(sqlClient, { schema });
      const handle: TanageDatabaseHandle = {
        backend: "postgres-js",
        db: postgresDb as unknown as TanagePgDatabase,
        postgresDb,
        sqlClient,
      };
      activeHandle = handle;
      return handle;
    }

    const pgDataDir = resolvePgDataDir(env, options.pgDataDir);
    fs.mkdirSync(path.dirname(pgDataDir), { recursive: true });

    let pgliteClient: PGlite | null = null;
    try {
      pgliteClient = new PGlite(pgDataDir);
      await pgliteClient.waitReady;
      const pgliteDb = drizzlePglite(pgliteClient, { schema });
      const handle: TanageDatabaseHandle = {
        backend: "pglite",
        db: pgliteDb as unknown as TanagePgDatabase,
        pgliteDb,
        pgliteClient,
        pgDataDir,
      };
      activeHandle = handle;
      return handle;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isCorruptWal =
        env.NODE_ENV !== "production" &&
        fs.existsSync(pgDataDir) &&
        message.toLowerCase().includes("failed to initialize properly");

      if (isCorruptWal) {
        await pgliteClient?.close().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 150));

        const backupDir = `${pgDataDir}.corrupt-${Date.now()}`;
        try {
          try {
            fs.renameSync(pgDataDir, backupDir);
            console.warn(
              `[tanage-db] Phát hiện lỗi WAL PGlite do tắt đột ngột (Ctrl+C trên Windows). Đã sao lưu thư mục cũ sang "${backupDir}" và tự khởi tạo lại cơ sở dữ liệu local sạch.`,
            );
          } catch {
            fs.rmSync(pgDataDir, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 120,
            });
            console.warn(
              `[tanage-db] Phát hiện lỗi WAL PGlite do tắt đột ngột (Ctrl+C trên Windows). Đã dọn thư mục cũ và tự khởi tạo lại cơ sở dữ liệu local sạch.`,
            );
          }
          const freshClient = new PGlite(pgDataDir);
          await freshClient.waitReady;
          const freshDb = drizzlePglite(freshClient, { schema });
          const handle: TanageDatabaseHandle = {
            backend: "pglite",
            db: freshDb as unknown as TanagePgDatabase,
            pgliteDb: freshDb,
            pgliteClient: freshClient,
            pgDataDir,
          };
          activeHandle = handle;
          return handle;
        } catch (retryError) {
          throw formatPgliteLockError(retryError, pgDataDir);
        }
      }

      throw formatPgliteLockError(error, pgDataDir);
    }
  })();

  try {
    return await pendingInitPromise;
  } finally {
    pendingInitPromise = null;
  }
}

export function getDatabaseHandle(): TanageDatabaseHandle {
  if (!activeHandle) {
    throw new Error(
      "[tanage-db] Cơ sở dữ liệu chưa được khởi tạo. Hãy gọi `await initDatabase()` trước.",
    );
  }
  return activeHandle;
}

export function getDatabase(): TanagePgDatabase {
  return getDatabaseHandle().db;
}

export function getDatabaseBackend(): MediaDbBackend {
  return getDatabaseHandle().backend;
}

/**
 * Cleanly drains Postgres.js connections (`sql.end({ timeout: 5 })`) or closes
 * the embedded PGlite WASM filesystem handle (`pglite.close()`) so `tsx watch`
 * restarts and `SIGINT`/`SIGTERM` shutdowns never leave `.data/tanage-pgdata` locked.
 */
export async function closeDatabase(): Promise<void> {
  if (pendingInitPromise) {
    try {
      await pendingInitPromise;
    } catch {
      // Ignore failed startup promise during shutdown
    }
  }

  const handle = activeHandle;
  activeHandle = null;
  if (!handle) {
    return;
  }

  if (handle.sqlClient) {
    await handle.sqlClient.end({ timeout: 5 });
    return;
  }

  if (handle.pgliteClient) {
    await handle.pgliteClient.close();
  }
}
