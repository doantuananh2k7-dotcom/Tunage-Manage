import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
} from "drizzle-orm/pg-core";
import type { NotificationPreferences } from "../../../shared/contracts";
import { user } from "./auth";

/* ============================================================================
 * Group B — 5 Platform Infrastructure Tables (Epoch ms strictly INT8 / BIGINT)
 * ========================================================================== */

export const allowlistSeats = pgTable(
  "allowlist_seats",
  {
    email: text("email").primaryKey(),
    displayName: text("display_name").notNull(),
    role: text("role").notNull().default("member"),
    inviteCode: text("invite_code"),
    requireInviteCodeOnFirstClaim: boolean("require_invite_code_on_first_claim")
      .notNull()
      .default(false),
    status: text("status").notNull().default("invited"),
    claimedByUserId: text("claimed_by_user_id"),
    addedAt: bigint("added_at", { mode: "number" }).notNull(),
    claimedAt: bigint("claimed_at", { mode: "number" }),
  },
  (table) => [
    index("allowlist_seats_status_idx").on(table.status),
    index("allowlist_seats_claimed_user_idx").on(table.claimedByUserId),
  ],
);

export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    endpoint: text("endpoint").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    deviceId: text("device_id").notNull(),
    deviceLabel: text("device_label").notNull(),
    appOrigin: text("app_origin").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    vapidPublicKey: text("vapid_public_key").notNull(),
    preferencesJson: jsonb("preferences_json")
      .$type<NotificationPreferences>()
      .notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    lastSuccessAt: bigint("last_success_at", { mode: "number" }),
    failureCount: integer("failure_count").notNull().default(0),
  },
  (table) => [
    index("push_subscriptions_user_id_idx").on(table.userId),
    index("push_subscriptions_user_device_idx").on(
      table.userId,
      table.deviceId,
    ),
    index("push_subscriptions_device_id_idx").on(table.deviceId),
  ],
);

export const backgroundJobs = pgTable(
  "background_jobs",
  {
    safeId: text("safe_id").primaryKey(),
    userId: text("user_id").notNull(),
    jobName: text("job_name").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    status: text("status").notNull(),
    runAtMs: bigint("run_at_ms", { mode: "number" }).notNull(),
    lockedUntilMs: bigint("locked_until_ms", { mode: "number" }),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    lastError: text("last_error"),
    updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [
    index("background_jobs_user_id_idx").on(table.userId),
    index("background_jobs_status_run_at_idx").on(table.status, table.runAtMs),
    index("background_jobs_status_locked_idx").on(
      table.status,
      table.lockedUntilMs,
    ),
  ],
);

export const rateLimitWindows = pgTable(
  "rate_limit_windows",
  {
    bucketKey: text("bucket_key").primaryKey(),
    count: integer("count").notNull(),
    resetAtMs: bigint("reset_at_ms", { mode: "number" }).notNull(),
    updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [index("rate_limit_windows_reset_idx").on(table.resetAtMs)],
);

export const authRatelimit = pgTable(
  "auth_ratelimit",
  {
    bucketKey: text("bucket_key").primaryKey(),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    windowStartedAtMs: bigint("window_started_at_ms", {
      mode: "number",
    }).notNull(),
    lockedUntilMs: bigint("locked_until_ms", { mode: "number" })
      .notNull()
      .default(0),
    updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [
    index("auth_ratelimit_locked_until_idx").on(table.lockedUntilMs),
  ],
);

export const chatRatelimit = pgTable(
  "chat_ratelimit",
  {
    bucketKey: text("bucket_key").primaryKey(),
    requestCount: integer("request_count").notNull().default(0),
    windowStartedAtMs: bigint("window_started_at_ms", {
      mode: "number",
    }).notNull(),
    resetAtMs: bigint("reset_at_ms", { mode: "number" }).notNull(),
    updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [index("chat_ratelimit_reset_at_idx").on(table.resetAtMs)],
);

export const appSystemMeta = pgTable("app_system_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const platformSchema = {
  allowlistSeats,
  pushSubscriptions,
  backgroundJobs,
  rateLimitWindows,
  authRatelimit,
  chatRatelimit,
  appSystemMeta,
} as const;
