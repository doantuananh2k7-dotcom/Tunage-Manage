import { eq, sql } from "drizzle-orm";
import { chatRatelimit } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type { ChatRateLimitDecision, ChatRateLimiterPort } from "../ports";

/* ============================================================================
 * Dedicated DB Rate Limiter for `/api/chat` (`chat_ratelimit` table ONLY)
 * STRICT ISOLATION: NEVER reads or writes `auth_ratelimit` or `rate_limit_windows`.
 * ========================================================================== */

export class PgChatRateLimiter implements ChatRateLimiterPort {
  private readonly db: TanagePgDatabase;

  constructor(options: { readonly db: TanagePgDatabase }) {
    this.db = options.db;
  }

  async init(): Promise<void> {
    await this.db.execute(sql`
      CREATE TABLE IF NOT EXISTS "chat_ratelimit" (
        "bucket_key" text PRIMARY KEY NOT NULL,
        "request_count" integer DEFAULT 0 NOT NULL,
        "window_started_at_ms" bigint NOT NULL,
        "reset_at_ms" bigint NOT NULL,
        "updated_at_ms" bigint NOT NULL
      )
    `);
    await this.db.execute(sql`
      CREATE INDEX IF NOT EXISTS "chat_ratelimit_reset_at_idx"
      ON "chat_ratelimit" USING btree ("reset_at_ms")
    `);
  }

  async close(): Promise<void> {
    // Shared DB lifecycle handled by server/index.ts
  }

  async consume(
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<ChatRateLimitDecision> {
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindow = Math.max(1_000, Math.floor(windowMs));

    const existingRows = await this.db
      .select()
      .from(chatRatelimit)
      .where(eq(chatRatelimit.bucketKey, bucketKey))
      .limit(1);

    const existing = existingRows[0];
    if (!existing || existing.resetAtMs <= nowMs) {
      const resetAtMs = nowMs + safeWindow;
      await this.db
        .insert(chatRatelimit)
        .values({
          bucketKey,
          requestCount: 1,
          windowStartedAtMs: nowMs,
          resetAtMs,
          updatedAtMs: nowMs,
        })
        .onConflictDoUpdate({
          target: chatRatelimit.bucketKey,
          set: {
            requestCount: 1,
            windowStartedAtMs: nowMs,
            resetAtMs,
            updatedAtMs: nowMs,
          },
        });

      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, safeMax - 1),
        retryAfterSec: 0,
        resetAtMs,
      };
    }

    if (existing.requestCount >= safeMax) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.resetAtMs - nowMs) / 1000),
      );
      return {
        allowed: false,
        count: existing.requestCount,
        remaining: 0,
        retryAfterSec,
        resetAtMs: existing.resetAtMs,
      };
    }

    const nextCount = existing.requestCount + 1;
    await this.db
      .update(chatRatelimit)
      .set({
        requestCount: nextCount,
        updatedAtMs: nowMs,
      })
      .where(eq(chatRatelimit.bucketKey, bucketKey));

    return {
      allowed: true,
      count: nextCount,
      remaining: Math.max(0, safeMax - nextCount),
      retryAfterSec: 0,
      resetAtMs: existing.resetAtMs,
    };
  }
}

interface InMemoryChatBucket {
  readonly requestCount: number;
  readonly windowStartedAtMs: number;
  readonly resetAtMs: number;
}

export class InMemoryChatRateLimiter implements ChatRateLimiterPort {
  private readonly buckets = new Map<string, InMemoryChatBucket>();

  async init(): Promise<void> {
    // No-op
  }

  async close(): Promise<void> {
    // No-op
  }

  async consume(
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<ChatRateLimitDecision> {
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindow = Math.max(1_000, Math.floor(windowMs));
    const existing = this.buckets.get(bucketKey);

    if (!existing || existing.resetAtMs <= nowMs) {
      const resetAtMs = nowMs + safeWindow;
      this.buckets.set(bucketKey, {
        requestCount: 1,
        windowStartedAtMs: nowMs,
        resetAtMs,
      });
      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, safeMax - 1),
        retryAfterSec: 0,
        resetAtMs,
      };
    }

    if (existing.requestCount >= safeMax) {
      return {
        allowed: false,
        count: existing.requestCount,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
        resetAtMs: existing.resetAtMs,
      };
    }

    const nextCount = existing.requestCount + 1;
    this.buckets.set(bucketKey, {
      ...existing,
      requestCount: nextCount,
    });
    return {
      allowed: true,
      count: nextCount,
      remaining: Math.max(0, safeMax - nextCount),
      retryAfterSec: 0,
      resetAtMs: existing.resetAtMs,
    };
  }

  getBucketCount(bucketKey: string): number {
    return this.buckets.get(bucketKey)?.requestCount ?? 0;
  }

  clear(): void {
    this.buckets.clear();
  }
}
