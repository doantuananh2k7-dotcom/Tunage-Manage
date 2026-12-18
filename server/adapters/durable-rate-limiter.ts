import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { RedisConnection } from "bullmq";
import type { RateLimitDecision, RateLimiterPort } from "../ports";
import { parseRedisUrlToConnectionOptions } from "./bullmq-job-queue";
import {
  normalizeSqliteParams,
  openTanageSqlite,
  runInImmediateTransaction,
} from "./sqlite-helpers";

const REDIS_CONSUME_CMD = "tanageRateLimitConsume";
const REDIS_CONSUME_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`;

export interface SqliteDurableRateLimiterOptions {
  readonly dbPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * SQLite-backed Durable Cross-Process Rate Limiter (`.data/tanage-jobs.sqlite`):
 * Survives API restarts and synchronizes limits across `api` + `worker` processes
 * using atomic `BEGIN IMMEDIATE` transactions (ZERO RAM-only Maps).
 */
export class SqliteDurableRateLimiter implements RateLimiterPort {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private initialized = false;

  constructor(options: SqliteDurableRateLimiterOptions = {}) {
    const env = options.env ?? process.env;
    this.dbPath =
      options.dbPath ??
      env.TANAGE_JOBS_DB_PATH ??
      path.resolve(process.cwd(), ".data", "tanage-jobs.sqlite");
  }

  private ensureDb(): DatabaseSync {
    if (!this.db) {
      this.db = openTanageSqlite(this.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS rate_limit_windows (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          reset_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_reset
          ON rate_limit_windows(reset_at_ms);
      `);
    }
    return this.db;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.ensureDb();
    this.initialized = true;
  }

  async close(): Promise<void> {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // Ignore already-closed handle
    } finally {
      this.db = null;
      this.initialized = false;
    }
  }

  async consume(
    key: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<RateLimitDecision> {
    await this.init();
    const db = this.ensureDb();
    const safeNow = Math.floor(nowMs);
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindowMs = Math.max(1_000, Math.floor(windowMs));

    return runInImmediateTransaction(db, () => {
      const existing = db
        .prepare(
          "SELECT count, reset_at_ms FROM rate_limit_windows WHERE bucket_key = ?",
        )
        .get(...normalizeSqliteParams(key)) as
        | Record<string, unknown>
        | undefined;

      if (
        !existing ||
        typeof existing.reset_at_ms !== "number" ||
        existing.reset_at_ms <= safeNow
      ) {
        const nextResetAt = safeNow + safeWindowMs;
        db.prepare(
          `INSERT INTO rate_limit_windows (bucket_key, count, reset_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             count = excluded.count,
             reset_at_ms = excluded.reset_at_ms,
             updated_at_ms = excluded.updated_at_ms`,
        ).run(...normalizeSqliteParams(key, 1, nextResetAt, safeNow));

        return {
          allowed: true,
          remaining: Math.max(0, safeMax - 1),
          retryAfterSec: 0,
        };
      }

      const currentCount =
        typeof existing.count === "number" ? existing.count : 0;
      const resetAtMs = existing.reset_at_ms;

      if (currentCount >= safeMax) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil((resetAtMs - safeNow) / 1000)),
        };
      }

      const nextCount = currentCount + 1;
      db.prepare(
        `UPDATE rate_limit_windows
         SET count = ?, updated_at_ms = ?
         WHERE bucket_key = ?`,
      ).run(...normalizeSqliteParams(nextCount, safeNow, key));

      return {
        allowed: true,
        remaining: Math.max(0, safeMax - nextCount),
        retryAfterSec: 0,
      };
    });
  }

  async purgeExpired(nowMs = Date.now()): Promise<number> {
    await this.init();
    const db = this.ensureDb();
    const safeNow = Math.floor(nowMs);

    return runInImmediateTransaction(db, () => {
      const res = db
        .prepare("DELETE FROM rate_limit_windows WHERE reset_at_ms <= ?")
        .run(...normalizeSqliteParams(safeNow));
      return Number(res.changes);
    });
  }
}

export interface RedisDurableRateLimiterOptions {
  readonly redisUrl: string;
  readonly keyPrefix?: string;
}

/**
 * Redis-backed Atomic Rate Limiter (`INCR` + `PEXPIRE` + `PTTL` Lua script via BullMQ's `RedisConnection`).
 * Lazily connects ONLY when `REDIS_URL` is configured.
 */
export class RedisDurableRateLimiter implements RateLimiterPort {
  private readonly redisUrl: string;
  private readonly keyPrefix: string;
  private conn: RedisConnection | null = null;
  private commandDefined = false;

  constructor(options: RedisDurableRateLimiterOptions) {
    this.redisUrl = options.redisUrl.trim();
    this.keyPrefix = options.keyPrefix ?? "tanage-rl";
  }

  private async ensureClient() {
    if (!this.conn) {
      this.conn = new RedisConnection(
        parseRedisUrlToConnectionOptions(this.redisUrl),
      );
    }
    const client = await this.conn.client;
    if (!this.commandDefined) {
      client.defineCommand(REDIS_CONSUME_CMD, {
        numberOfKeys: 1,
        lua: REDIS_CONSUME_LUA,
      });
      this.commandDefined = true;
    }
    return client;
  }

  async init(): Promise<void> {
    await this.ensureClient();
  }

  async close(): Promise<void> {
    if (!this.conn) return;
    try {
      await this.conn.close();
    } catch {
      // Ignore disconnect errors during shutdown
    } finally {
      this.conn = null;
      this.commandDefined = false;
    }
  }

  async consume(
    key: string,
    maxRequests: number,
    windowMs: number,
  ): Promise<RateLimitDecision> {
    const client = await this.ensureClient();
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindowMs = Math.max(1_000, Math.floor(windowMs));
    const redisKey = `${this.keyPrefix}:${key}`;

    const rawResult = (await client.runCommand(REDIS_CONSUME_CMD, [
      redisKey,
      String(safeWindowMs),
    ])) as unknown;

    const tuple = Array.isArray(rawResult) ? rawResult : [1, safeWindowMs];
    const currentCount = Number(tuple[0] ?? 1);
    const ttlMs = Math.max(1_000, Number(tuple[1] ?? safeWindowMs));

    if (currentCount > safeMax) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, safeMax - currentCount),
      retryAfterSec: 0,
    };
  }

  async purgeExpired(): Promise<number> {
    // Redis automatically expires keys via PEXPIRE
    return 0;
  }
}

export function createDurableRateLimiter(
  options: {
    readonly redisUrl?: string;
    readonly dbPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): RateLimiterPort {
  const env = options.env ?? process.env;
  const redisUrl = (options.redisUrl ?? env.REDIS_URL)?.trim();
  if (redisUrl && redisUrl.length > 0) {
    return new RedisDurableRateLimiter({ redisUrl });
  }
  return new SqliteDurableRateLimiter({ dbPath: options.dbPath, env });
}
