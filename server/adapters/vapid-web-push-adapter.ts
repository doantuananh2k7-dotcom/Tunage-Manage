import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { generateVAPIDKeys, sendNotification } from "web-push";
import type { RequestOptions } from "web-push";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationPreferencesSchema,
} from "../../shared/contracts";
import type {
  DeclarativeWebPushPayload,
  NotificationPreferences,
} from "../../shared/contracts";
import {
  MAX_DECLARATIVE_PUSH_UTF8_BYTES,
  buildSafeWebPushTopic,
} from "../domain/executive-brain";
import { RetryablePushDeliveryError } from "../ports";
import type {
  PushDeliveryResult,
  PushGatewayPort,
  PushSendOptions,
  PushSubscriptionStorePort,
  StoredPushSubscription,
  UpsertStoredPushSubscriptionInput,
} from "../ports";
import {
  normalizeSqliteParams,
  openTanageSqlite,
  runInImmediateTransaction,
} from "./sqlite-helpers";

const DEFAULT_VAPID_SUBJECT = "mailto:tuananh@tanage.local";

export interface ResolvedVapidConfig {
  readonly subject: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly source: "env" | "dev-file";
  readonly devFilePath?: string;
}

interface PersistedDevVapidFile {
  readonly subject: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly createdAt: number;
}

export interface SqlitePushSubscriptionStoreOptions {
  readonly dbPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface VapidWebPushGatewayOptions {
  readonly pushStore: PushSubscriptionStorePort;
  readonly vapidConfig?: ResolvedVapidConfig;
  readonly vapidFilePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function normalizeVapidSubject(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_VAPID_SUBJECT;
  if (trimmed.startsWith("mailto:") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  if (trimmed.includes("@")) {
    return `mailto:${trimmed}`;
  }
  return DEFAULT_VAPID_SUBJECT;
}

/**
 * Resolves VAPID credentials:
 * 1. Reads `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` from `.env`.
 * 2. In production, fails fast if keys are missing.
 * 3. In dev without `.env` keys, generates once and persists atomically to `.data/tanage-vapid.json`.
 */
export function resolveOrCreateVapidConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicitFilePath?: string,
): ResolvedVapidConfig {
  const subject = normalizeVapidSubject(env.VAPID_SUBJECT);
  const envPublic = env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = env.VAPID_PRIVATE_KEY?.trim();

  if (envPublic && envPrivate) {
    return {
      subject,
      publicKey: envPublic,
      privateKey: envPrivate,
      source: "env",
    };
  }

  if (env.NODE_ENV === "production") {
    throw new Error(
      "[tanage-push] Thiếu VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY ở môi trường production. Chạy `pnpm vapid:gen` và điền vào .env.",
    );
  }

  const vapidFilePath =
    explicitFilePath ??
    env.TANAGE_VAPID_PATH ??
    path.resolve(process.cwd(), ".data", "tanage-vapid.json");

  if (fs.existsSync(vapidFilePath)) {
    try {
      const raw = fs.readFileSync(vapidFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedDevVapidFile>;
      if (
        typeof parsed.publicKey === "string" &&
        parsed.publicKey.length >= 40 &&
        typeof parsed.privateKey === "string" &&
        parsed.privateKey.length >= 20
      ) {
        return {
          subject: normalizeVapidSubject(parsed.subject ?? subject),
          publicKey: parsed.publicKey,
          privateKey: parsed.privateKey,
          source: "dev-file",
          devFilePath: vapidFilePath,
        };
      }
    } catch {
      // Fall through to regenerate valid dev keypair
    }
  }

  fs.mkdirSync(path.dirname(vapidFilePath), { recursive: true });
  const generated = generateVAPIDKeys();
  const payload: PersistedDevVapidFile = {
    subject,
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    createdAt: Date.now(),
  };

  const tmpPath = `${vapidFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, vapidFilePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    // If another process won the race creating the file, read its persisted keys
    if (fs.existsSync(vapidFilePath)) {
      const raw = fs.readFileSync(vapidFilePath, "utf8");
      const raced = JSON.parse(raw) as PersistedDevVapidFile;
      return {
        subject: normalizeVapidSubject(raced.subject ?? subject),
        publicKey: raced.publicKey,
        privateKey: raced.privateKey,
        source: "dev-file",
        devFilePath: vapidFilePath,
      };
    }
    throw error;
  }

  console.log(
    `[tanage-push] Generated local Dev VAPID keypair -> ${vapidFilePath}`,
  );
  return {
    subject,
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    source: "dev-file",
    devFilePath: vapidFilePath,
  };
}

function parsePreferencesJson(raw: unknown): NotificationPreferences {
  if (typeof raw === "string") {
    try {
      const parsed = NotificationPreferencesSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        return parsed.data;
      }
    } catch {
      // Fall back to safe defaults
    }
  }
  return { ...DEFAULT_NOTIFICATION_PREFERENCES };
}

function rowToStoredSubscription(
  row: Record<string, unknown>,
): StoredPushSubscription {
  return {
    endpoint: String(row.endpoint),
    userId: String(row.user_id),
    deviceId: String(row.device_id),
    deviceLabel: String(row.device_label),
    appOrigin: String(row.app_origin),
    p256dh: String(row.p256dh),
    auth: String(row.auth),
    vapidPublicKey: String(row.vapid_public_key),
    preferences: parsePreferencesJson(row.preferences_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastSuccessAt:
      typeof row.last_success_at === "number" &&
      Number.isFinite(row.last_success_at)
        ? row.last_success_at
        : null,
    failureCount:
      typeof row.failure_count === "number" && Number.isFinite(row.failure_count)
        ? row.failure_count
        : 0,
  };
}

/**
 * SQLite-backed Per-User Push Subscription Store (`.data/tanage-jobs.sqlite`):
 * - Opens via `openTanageSqlite` (WAL + busy_timeout=5000 + synchronous=NORMAL + foreign_keys=ON)
 * - Normalizes every bind parameter (`boolean -> 1 | 0`, `undefined -> null`)
 * - Deduplicates on BOTH `endpoint` AND `device_id` inside `BEGIN IMMEDIATE` so
 *   a physical phone can never accumulate duplicate endpoints or leak a previous user's push
 */
export class SqlitePushSubscriptionStore implements PushSubscriptionStorePort {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private initialized = false;

  constructor(options: SqlitePushSubscriptionStoreOptions = {}) {
    const env = options.env ?? process.env;
    this.dbPath =
      options.dbPath ??
      env.TANAGE_JOBS_DB_PATH ??
      path.resolve(process.cwd(), ".data", "tanage-jobs.sqlite");
  }

  getDbPath(): string {
    return this.dbPath;
  }

  private ensureDb(): DatabaseSync {
    if (!this.db) {
      this.db = openTanageSqlite(this.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          device_label TEXT NOT NULL,
          app_origin TEXT NOT NULL,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          vapid_public_key TEXT NOT NULL,
          preferences_json TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_success_at INTEGER,
          failure_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id
          ON push_subscriptions(user_id);
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_device_id
          ON push_subscriptions(device_id);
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
      // Ignore already-closed handle during shutdown
    } finally {
      this.db = null;
      this.initialized = false;
    }
  }

  async upsertSubscription(
    input: UpsertStoredPushSubscriptionInput,
  ): Promise<StoredPushSubscription> {
    await this.init();
    const db = this.ensureDb();
    const nowMs = Date.now();
    const validatedPrefs = NotificationPreferencesSchema.parse(input.preferences);
    const prefsJson = JSON.stringify(validatedPrefs);

    return runInImmediateTransaction(db, () => {
      const existing = db
        .prepare(
          `SELECT created_at, user_id FROM push_subscriptions
           WHERE endpoint = ? OR device_id = ?
           LIMIT 1`,
        )
        .get(...normalizeSqliteParams(input.endpoint, input.deviceId)) as
        | Record<string, unknown>
        | undefined;

      const createdAt =
        existing &&
        existing.user_id === input.userId &&
        typeof existing.created_at === "number"
          ? existing.created_at
          : nowMs;

      // Strictly clear ANY prior row matching either endpoint OR device_id
      db.prepare(
        "DELETE FROM push_subscriptions WHERE endpoint = ? OR device_id = ?",
      ).run(...normalizeSqliteParams(input.endpoint, input.deviceId));

      db.prepare(
        `INSERT INTO push_subscriptions (
          endpoint, user_id, device_id, device_label, app_origin,
          p256dh, auth, vapid_public_key, preferences_json, enabled,
          created_at, updated_at, last_success_at, failure_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        ...normalizeSqliteParams(
          input.endpoint,
          input.userId,
          input.deviceId,
          input.deviceLabel,
          input.appOrigin,
          input.p256dh,
          input.auth,
          input.vapidPublicKey,
          prefsJson,
          validatedPrefs.enabled,
          createdAt,
          nowMs,
          null,
          0,
        ),
      );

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
    await this.init();
    const db = this.ensureDb();
    const validatedPrefs = NotificationPreferencesSchema.parse(preferences);
    const prefsJson = JSON.stringify(validatedPrefs);
    const nowMs = Date.now();

    return runInImmediateTransaction(db, () => {
      if (deviceId) {
        const res = db
          .prepare(
            `UPDATE push_subscriptions
             SET preferences_json = ?, enabled = ?, updated_at = ?
             WHERE user_id = ? AND device_id = ?`,
          )
          .run(
            ...normalizeSqliteParams(
              prefsJson,
              validatedPrefs.enabled,
              nowMs,
              userId,
              deviceId,
            ),
          );
        return Number(res.changes);
      }

      const res = db
        .prepare(
          `UPDATE push_subscriptions
           SET preferences_json = ?, enabled = ?, updated_at = ?
           WHERE user_id = ?`,
        )
        .run(
          ...normalizeSqliteParams(
            prefsJson,
            validatedPrefs.enabled,
            nowMs,
            userId,
          ),
        );
      return Number(res.changes);
    });
  }

  async deleteByEndpoint(endpoint: string, userId?: string): Promise<number> {
    await this.init();
    const db = this.ensureDb();

    return runInImmediateTransaction(db, () => {
      if (userId) {
        const res = db
          .prepare(
            "DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?",
          )
          .run(...normalizeSqliteParams(endpoint, userId));
        return Number(res.changes);
      }
      const res = db
        .prepare("DELETE FROM push_subscriptions WHERE endpoint = ?")
        .run(...normalizeSqliteParams(endpoint));
      return Number(res.changes);
    });
  }

  async deleteByUserAndDevice(
    userId: string,
    deviceId: string,
  ): Promise<number> {
    await this.init();
    const db = this.ensureDb();

    return runInImmediateTransaction(db, () => {
      const res = db
        .prepare(
          "DELETE FROM push_subscriptions WHERE user_id = ? AND device_id = ?",
        )
        .run(...normalizeSqliteParams(userId, deviceId));
      return Number(res.changes);
    });
  }

  async deleteAllForUser(userId: string): Promise<number> {
    await this.init();
    const db = this.ensureDb();

    return runInImmediateTransaction(db, () => {
      const res = db
        .prepare("DELETE FROM push_subscriptions WHERE user_id = ?")
        .run(...normalizeSqliteParams(userId));
      return Number(res.changes);
    });
  }

  async listByUser(userId: string): Promise<readonly StoredPushSubscription[]> {
    await this.init();
    const db = this.ensureDb();
    const rows = db
      .prepare(
        `SELECT endpoint, user_id, device_id, device_label, app_origin,
                p256dh, auth, vapid_public_key, preferences_json,
                created_at, updated_at, last_success_at, failure_count
         FROM push_subscriptions
         WHERE user_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(...normalizeSqliteParams(userId)) as Array<Record<string, unknown>>;

    return rows.map(rowToStoredSubscription);
  }

  async getByEndpoint(
    endpoint: string,
  ): Promise<StoredPushSubscription | null> {
    await this.init();
    const db = this.ensureDb();
    const row = db
      .prepare(
        `SELECT endpoint, user_id, device_id, device_label, app_origin,
                p256dh, auth, vapid_public_key, preferences_json,
                created_at, updated_at, last_success_at, failure_count
         FROM push_subscriptions
         WHERE endpoint = ?
         LIMIT 1`,
      )
      .get(...normalizeSqliteParams(endpoint)) as
      | Record<string, unknown>
      | undefined;

    return row ? rowToStoredSubscription(row) : null;
  }

  async listDistinctUserIdsWithEnabledPush(): Promise<readonly string[]> {
    await this.init();
    const db = this.ensureDb();
    const rows = db
      .prepare(
        "SELECT DISTINCT user_id FROM push_subscriptions WHERE enabled = 1",
      )
      .all() as Array<Record<string, unknown>>;

    return rows
      .map((row) => (typeof row.user_id === "string" ? row.user_id : ""))
      .filter((id) => id.length > 0);
  }

  async recordDeliverySuccess(
    endpoint: string,
    deliveredAtMs: number,
  ): Promise<void> {
    await this.init();
    const db = this.ensureDb();

    runInImmediateTransaction(db, () => {
      db.prepare(
        `UPDATE push_subscriptions
         SET last_success_at = ?, failure_count = 0, updated_at = ?
         WHERE endpoint = ?`,
      ).run(...normalizeSqliteParams(deliveredAtMs, deliveredAtMs, endpoint));
    });
  }

  async recordDeliveryFailure(endpoint: string): Promise<number> {
    await this.init();
    const db = this.ensureDb();

    return runInImmediateTransaction(db, () => {
      db.prepare(
        `UPDATE push_subscriptions
         SET failure_count = failure_count + 1, updated_at = ?
         WHERE endpoint = ?`,
      ).run(...normalizeSqliteParams(Date.now(), endpoint));

      const row = db
        .prepare("SELECT failure_count FROM push_subscriptions WHERE endpoint = ?")
        .get(...normalizeSqliteParams(endpoint)) as
        | Record<string, unknown>
        | undefined;

      return typeof row?.failure_count === "number" ? row.failure_count : 0;
    });
  }
}

function parseRetryAfterHeader(
  headers: Record<string, string> | undefined,
): number | undefined {
  if (!headers) return undefined;
  const raw = headers["retry-after"] ?? headers["Retry-After"];
  if (!raw) return undefined;
  const seconds = Number.parseInt(raw.trim(), 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(3600, seconds);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(1, Math.min(3600, Math.ceil((dateMs - Date.now()) / 1000)));
  }
  return undefined;
}

function extractWebPushErrorInfo(error: unknown): {
  readonly statusCode: number | null;
  readonly message: string;
  readonly retryAfterSec?: number;
} {
  if (typeof error === "object" && error !== null) {
    const rec = error as {
      statusCode?: unknown;
      message?: unknown;
      body?: unknown;
      headers?: Record<string, string>;
    };
    const statusCode =
      typeof rec.statusCode === "number" && Number.isFinite(rec.statusCode)
        ? rec.statusCode
        : null;
    const message =
      typeof rec.message === "string" && rec.message.length > 0
        ? rec.message
        : typeof rec.body === "string" && rec.body.length > 0
          ? rec.body
          : "Web Push delivery error";
    return {
      statusCode,
      message,
      retryAfterSec: parseRetryAfterHeader(rec.headers),
    };
  }
  return {
    statusCode: null,
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * VAPID RFC 8292 + AES128GCM RFC 8291 + Declarative Web Push 8030 Gateway:
 * - Delivers strictly 1 subscription endpoint per call
 * - Immediately purges 404/410 expired endpoints from SQLite
 * - Throws `RetryablePushDeliveryError` on 429/5xx/network failure so the Stage-2
 *   queue retries ONLY that single endpoint with exponential backoff
 */
export class VapidWebPushGateway implements PushGatewayPort {
  private readonly pushStore: PushSubscriptionStorePort;
  private readonly vapid: ResolvedVapidConfig;

  constructor(options: VapidWebPushGatewayOptions) {
    this.pushStore = options.pushStore;
    this.vapid =
      options.vapidConfig ??
      resolveOrCreateVapidConfig(options.env ?? process.env, options.vapidFilePath);
  }

  getVapidPublicKey(): string {
    return this.vapid.publicKey;
  }

  getVapidConfig(): ResolvedVapidConfig {
    return this.vapid;
  }

  async sendDeclarativePush(
    subscription: StoredPushSubscription,
    envelope: DeclarativeWebPushPayload,
    options: PushSendOptions = {},
  ): Promise<PushDeliveryResult> {
    const payloadJson = JSON.stringify(envelope);
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
    if (payloadBytes >= MAX_DECLARATIVE_PUSH_UTF8_BYTES) {
      return {
        ok: false,
        outcome: "permanent_error",
        statusCode: 413,
        message: `Payload Declarative Web Push vượt ngưỡng ${MAX_DECLARATIVE_PUSH_UTF8_BYTES} bytes (${payloadBytes} bytes).`,
      };
    }

    const sanitizedTopic = options.topic
      ? /^[A-Za-z0-9-_]{1,32}$/.test(options.topic)
        ? options.topic
        : buildSafeWebPushTopic(options.topic)
      : undefined;

    const requestOptions: RequestOptions = {
      TTL: Math.max(0, Math.min(86_400 * 7, Math.floor(options.ttlSeconds ?? 3600))),
      urgency: options.urgency ?? "high",
      contentEncoding: "aes128gcm",
      timeout: 12_000,
      ...(sanitizedTopic ? { topic: sanitizedTopic } : {}),
      vapidDetails: {
        subject: this.vapid.subject,
        publicKey: this.vapid.publicKey,
        privateKey: this.vapid.privateKey,
      },
    };

    try {
      const result = await sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: {
            p256dh: subscription.p256dh,
            auth: subscription.auth,
          },
        },
        payloadJson,
        requestOptions,
      );

      await this.pushStore.recordDeliverySuccess(
        subscription.endpoint,
        Date.now(),
      );
      return {
        ok: true,
        statusCode: result.statusCode,
      };
    } catch (error) {
      const info = extractWebPushErrorInfo(error);

      if (info.statusCode === 404 || info.statusCode === 410) {
        await this.pushStore.deleteByEndpoint(subscription.endpoint);
        return {
          ok: false,
          outcome: "gone",
          statusCode: info.statusCode,
          message: info.message,
        };
      }

      await this.pushStore.recordDeliveryFailure(subscription.endpoint);

      if (
        info.statusCode === null ||
        info.statusCode === 429 ||
        (info.statusCode >= 500 && info.statusCode <= 599)
      ) {
        throw new RetryablePushDeliveryError(
          info.message,
          info.statusCode ?? 503,
          info.retryAfterSec,
        );
      }

      return {
        ok: false,
        outcome: "permanent_error",
        statusCode: info.statusCode,
        message: info.message,
      };
    }
  }
}
