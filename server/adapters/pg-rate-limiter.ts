import { eq, lte } from "drizzle-orm";
import { rateLimitWindows } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type { RateLimitDecision, RateLimiterPort } from "../ports";

export interface PgRateLimiterOptions {
  readonly db: TanagePgDatabase;
}

/**
 * Layer 7 PostgreSQL-backed Durable Cross-Process Rate Limiter (`RateLimiterPort`):
 * Uses Drizzle Query Builder `.for("update")` inside `db.transaction` so limits
 * stay atomic across multi-process (`api`/`worker`) and multi-instance deployments.
 */
export class PgRateLimiter implements RateLimiterPort {
  private readonly db: TanagePgDatabase;

  constructor(options: PgRateLimiterOptions) {
    this.db = options.db;
  }

  async init(): Promise<void> {
    // Managed by Drizzle SQL migrations
  }

  async close(): Promise<void> {
    // Managed centrally by `closeDatabase()`
  }

  async consume(
    key: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<RateLimitDecision> {
    const safeNow = Math.floor(nowMs);
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindowMs = Math.max(1_000, Math.floor(windowMs));

    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(rateLimitWindows)
        .where(eq(rateLimitWindows.bucketKey, key))
        .for("update");

      if (!existing || Number(existing.resetAtMs) <= safeNow) {
        const nextResetAt = safeNow + safeWindowMs;
        await tx
          .insert(rateLimitWindows)
          .values({
            bucketKey: key,
            count: 1,
            resetAtMs: nextResetAt,
            updatedAtMs: safeNow,
          })
          .onConflictDoUpdate({
            target: rateLimitWindows.bucketKey,
            set: {
              count: 1,
              resetAtMs: nextResetAt,
              updatedAtMs: safeNow,
            },
          });

        return {
          allowed: true,
          remaining: Math.max(0, safeMax - 1),
          retryAfterSec: 0,
        };
      }

      const currentCount = Number(existing.count);
      const resetAtMs = Number(existing.resetAtMs);

      if (currentCount >= safeMax) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil((resetAtMs - safeNow) / 1000)),
        };
      }

      const nextCount = currentCount + 1;
      await tx
        .update(rateLimitWindows)
        .set({
          count: nextCount,
          updatedAtMs: safeNow,
        })
        .where(eq(rateLimitWindows.bucketKey, key));

      return {
        allowed: true,
        remaining: Math.max(0, safeMax - nextCount),
        retryAfterSec: 0,
      };
    });
  }

  async purgeExpired(nowMs = Date.now()): Promise<number> {
    const safeNow = Math.floor(nowMs);
    const deleted = await this.db
      .delete(rateLimitWindows)
      .where(lte(rateLimitWindows.resetAtMs, safeNow))
      .returning({ bucketKey: rateLimitWindows.bucketKey });
    return deleted.length;
  }
}
