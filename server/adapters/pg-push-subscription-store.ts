import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationPreferencesSchema,
} from "../../shared/contracts";
import type { NotificationPreferences } from "../../shared/contracts";
import { pushSubscriptions } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  PushSubscriptionStorePort,
  StoredPushSubscription,
  UpsertStoredPushSubscriptionInput,
} from "../ports";

type PushSubscriptionDbRow = typeof pushSubscriptions.$inferSelect;

function parsePreferences(raw: unknown): NotificationPreferences {
  const checked = NotificationPreferencesSchema.safeParse(raw);
  return checked.success ? checked.data : { ...DEFAULT_NOTIFICATION_PREFERENCES };
}

function rowToStoredSubscription(
  row: PushSubscriptionDbRow,
): StoredPushSubscription {
  return {
    endpoint: row.endpoint,
    userId: row.userId,
    deviceId: row.deviceId,
    deviceLabel: row.deviceLabel,
    appOrigin: row.appOrigin,
    p256dh: row.p256dh,
    auth: row.auth,
    vapidPublicKey: row.vapidPublicKey,
    preferences: parsePreferences(row.preferencesJson),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    lastSuccessAt:
      row.lastSuccessAt === null ? null : Number(row.lastSuccessAt),
    failureCount: Number(row.failureCount),
  };
}

export interface PgPushSubscriptionStoreOptions {
  readonly db: TanagePgDatabase;
}

/**
 * Layer 7 PostgreSQL-backed Per-User Push Subscription Store (`PushSubscriptionStorePort`):
 * - Uses Drizzle Query Builder exclusively (identical across Postgres.js & PGlite)
 * - Deduplicates on BOTH `endpoint` AND `device_id` inside one transaction
 */
export class PgPushSubscriptionStore implements PushSubscriptionStorePort {
  private readonly db: TanagePgDatabase;

  constructor(options: PgPushSubscriptionStoreOptions) {
    this.db = options.db;
  }

  async init(): Promise<void> {
    // Managed by Drizzle SQL migrations
  }

  async close(): Promise<void> {
    // Managed centrally by `closeDatabase()`
  }

  async upsertSubscription(
    input: UpsertStoredPushSubscriptionInput,
  ): Promise<StoredPushSubscription> {
    const nowMs = Date.now();
    const validatedPrefs = NotificationPreferencesSchema.parse(
      input.preferences,
    );

    return this.db.transaction(async (tx) => {
      const existing = await tx
        .select({
          createdAt: pushSubscriptions.createdAt,
          userId: pushSubscriptions.userId,
        })
        .from(pushSubscriptions)
        .where(
          or(
            eq(pushSubscriptions.endpoint, input.endpoint),
            eq(pushSubscriptions.deviceId, input.deviceId),
          ),
        )
        .limit(1);

      const createdAt =
        existing[0] && existing[0].userId === input.userId
          ? Number(existing[0].createdAt)
          : nowMs;

      await tx
        .delete(pushSubscriptions)
        .where(
          or(
            eq(pushSubscriptions.endpoint, input.endpoint),
            eq(pushSubscriptions.deviceId, input.deviceId),
          ),
        );

      await tx.insert(pushSubscriptions).values({
        endpoint: input.endpoint,
        userId: input.userId,
        deviceId: input.deviceId,
        deviceLabel: input.deviceLabel,
        appOrigin: input.appOrigin,
        p256dh: input.p256dh,
        auth: input.auth,
        vapidPublicKey: input.vapidPublicKey,
        preferencesJson: validatedPrefs,
        enabled: validatedPrefs.enabled,
        createdAt,
        updatedAt: nowMs,
        lastSuccessAt: null,
        failureCount: 0,
      });

      return {
        endpoint: input.endpoint,
        userId: input.userId,
        deviceId: input.deviceId,
        deviceLabel: input.deviceLabel,
        appOrigin: input.appOrigin,
        p256dh: input.p256dh,
        auth: input.auth,
        vapidPublicKey: input.vapidPublicKey,
        preferences: validatedPrefs,
        createdAt,
        updatedAt: nowMs,
        lastSuccessAt: null,
        failureCount: 0,
      };
    });
  }

  async updatePreferences(
    userId: string,
    preferences: NotificationPreferences,
    deviceId?: string,
  ): Promise<number> {
    const validatedPrefs = NotificationPreferencesSchema.parse(preferences);
    const nowMs = Date.now();

    const whereClause = deviceId
      ? and(
          eq(pushSubscriptions.userId, userId),
          eq(pushSubscriptions.deviceId, deviceId),
        )
      : eq(pushSubscriptions.userId, userId);

    const updated = await this.db
      .update(pushSubscriptions)
      .set({
        preferencesJson: validatedPrefs,
        enabled: validatedPrefs.enabled,
        updatedAt: nowMs,
      })
      .where(whereClause)
      .returning({ endpoint: pushSubscriptions.endpoint });

    return updated.length;
  }

  async deleteByEndpoint(endpoint: string, userId?: string): Promise<number> {
    const whereClause = userId
      ? and(
          eq(pushSubscriptions.endpoint, endpoint),
          eq(pushSubscriptions.userId, userId),
        )
      : eq(pushSubscriptions.endpoint, endpoint);

    const deleted = await this.db
      .delete(pushSubscriptions)
      .where(whereClause)
      .returning({ endpoint: pushSubscriptions.endpoint });

    return deleted.length;
  }

  async deleteByUserAndDevice(
    userId: string,
    deviceId: string,
  ): Promise<number> {
    const deleted = await this.db
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, userId),
          eq(pushSubscriptions.deviceId, deviceId),
        ),
      )
      .returning({ endpoint: pushSubscriptions.endpoint });

    return deleted.length;
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const deleted = await this.db
      .delete(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId))
      .returning({ endpoint: pushSubscriptions.endpoint });

    return deleted.length;
  }

  async listByUser(userId: string): Promise<readonly StoredPushSubscription[]> {
    const rows = await this.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId))
      .orderBy(desc(pushSubscriptions.updatedAt));

    return rows.map(rowToStoredSubscription);
  }

  async getByEndpoint(
    endpoint: string,
  ): Promise<StoredPushSubscription | null> {
    const [row] = await this.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .limit(1);

    return row ? rowToStoredSubscription(row) : null;
  }

  async listDistinctUserIdsWithEnabledPush(): Promise<readonly string[]> {
    const rows = await this.db
      .selectDistinct({ userId: pushSubscriptions.userId })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.enabled, true));

    return rows.map((r) => r.userId).filter((id) => id.length > 0);
  }

  async recordDeliverySuccess(
    endpoint: string,
    deliveredAtMs: number,
  ): Promise<void> {
    await this.db
      .update(pushSubscriptions)
      .set({
        lastSuccessAt: deliveredAtMs,
        failureCount: 0,
        updatedAt: deliveredAtMs,
      })
      .where(eq(pushSubscriptions.endpoint, endpoint));
  }

  async recordDeliveryFailure(endpoint: string): Promise<number> {
    const updated = await this.db
      .update(pushSubscriptions)
      .set({
        failureCount: sql`${pushSubscriptions.failureCount} + 1`,
        updatedAt: Date.now(),
      })
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .returning({ failureCount: pushSubscriptions.failureCount });

    return updated[0] ? Number(updated[0].failureCount) : 0;
  }
}
