import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  AllowlistSeatSchema,
  DEFAULT_NOTIFICATION_PREFERENCES,
  DOMAIN_TABLE_NAMES,
  ENTITY_RECORD_SCHEMAS,
  NotificationPreferencesSchema,
  normalizeDailyVitalsId,
} from "../../shared/contracts";
import type {
  EntityTableName,
  NotificationPreferences,
  ValidatedEntityRecord,
} from "../../shared/contracts";
import { LEGACY_UNCLAIMED_META_PREFIX } from "../adapters/pg-journal-store";
import type { StagedLegacyVaultPayload } from "../adapters/pg-journal-store";
import { getDomainTableCodec } from "./domain-codecs";
import {
  account,
  allowlistSeats,
  appSystemMeta,
  passkey,
  pushSubscriptions,
  session,
  syncChangeLedger,
  tenantSyncHeads,
  user,
} from "./schema";
import type { TanagePgDatabase } from "./schema";

export const LEGACY_V6_MIGRATED_META_KEY = "legacy_v6_migrated" as const;

export interface LegacyImporterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowlistPath?: string;
  readonly authDbPath?: string;
  readonly jobsDbPath?: string;
  readonly journalPath?: string;
  readonly nowMs?: number;
}

export interface LegacyImportSummary {
  readonly skipped: boolean;
  readonly allowlistSeatsImported: number;
  readonly usersImported: number;
  readonly accountsImported: number;
  readonly sessionsImported: number;
  readonly passkeysImported: number;
  readonly pushSubscriptionsImported: number;
  readonly pushSubscriptionsSkippedOrphan: number;
  readonly journalRecordsImported: number;
  readonly stagedOrphanPartitions: number;
}

type RawSqliteRow = Record<string, unknown>;

function pickField(row: RawSqliteRow, ...keys: string[]): unknown {
  for (const key of keys) {
    if (
      Object.prototype.hasOwnProperty.call(row, key) &&
      row[key] !== undefined
    ) {
      return row[key];
    }
  }
  return undefined;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "1" || lower === "true") return true;
    if (lower === "0" || lower === "false") return false;
  }
  return fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const num = Number(value);
    if (Number.isFinite(num)) return Math.floor(num);
  }
  return fallback;
}

function asDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === "bigint") {
    const num = Number(value);
    const ms = num < 1_000_000_000_000 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      const ms = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed);
    }
  }
  return null;
}

function asDate(value: unknown, fallbackDate: Date): Date {
  return asDateOrNull(value) ?? fallbackDate;
}

function parsePreferencesJson(raw: unknown): NotificationPreferences {
  if (typeof raw === "string") {
    try {
      const checked = NotificationPreferencesSchema.safeParse(JSON.parse(raw));
      if (checked.success) return checked.data;
    } catch {
      // Fallback to defaults
    }
  } else if (typeof raw === "object" && raw !== null) {
    const checked = NotificationPreferencesSchema.safeParse(raw);
    if (checked.success) return checked.data;
  }
  return { ...DEFAULT_NOTIFICATION_PREFERENCES };
}

function isEntityTableName(value: string): value is EntityTableName {
  return (DOMAIN_TABLE_NAMES as readonly string[]).includes(value);
}

interface SqliteReadOnlyHandle {
  readonly tables: ReadonlySet<string>;
  readAll(tableName: string): RawSqliteRow[];
  close(): void;
}

async function openSqliteReadOnlyIfPresent(
  filePath: string,
): Promise<SqliteReadOnlyHandle | null> {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const sqliteModule = await import("node:sqlite");
    const db = new sqliteModule.DatabaseSync(filePath, { readOnly: true });
    const masterRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as RawSqliteRow[];
    const tables = new Set<string>();
    for (const row of masterRows) {
      if (typeof row.name === "string") {
        tables.add(row.name);
      }
    }

    return {
      tables,
      readAll(tableName: string): RawSqliteRow[] {
        if (!tables.has(tableName)) return [];
        const quoted = `"${tableName.replace(/"/g, '""')}"`;
        return db.prepare(`SELECT * FROM ${quoted}`).all() as RawSqliteRow[];
      },
      close(): void {
        try {
          db.close();
        } catch {
          // Ignore already closed
        }
      },
    };
  } catch (error) {
    console.warn(
      `[tanage-legacy-importer] Không thể mở tệp SQLite cũ (${filePath}):`,
      error,
    );
    return null;
  }
}

interface NormalizedLegacyJournalPartition {
  readonly tenantKey: string;
  readonly serverCursor: number;
  readonly minRetainedCursor: number;
  readonly entities: Array<{
    readonly entityTable: EntityTableName;
    readonly entityId: string;
    readonly cursor: number;
    readonly record: Record<string, unknown>;
    readonly fieldTimestamps?: Record<string, number>;
  }>;
}

function readLegacyJournalPartitions(
  journalPath: string,
): NormalizedLegacyJournalPartition[] {
  if (!fs.existsSync(journalPath)) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch (error) {
    console.warn(
      `[tanage-legacy-importer] Không thể phân tích ${journalPath}:`,
      error,
    );
    return [];
  }

  if (typeof parsed !== "object" || parsed === null) return [];
  const root = parsed as Record<string, unknown>;

  const rawPartitionEntries: Array<[string, Record<string, unknown>]> = [];

  if (
    root.tenants &&
    typeof root.tenants === "object" &&
    !Array.isArray(root.tenants)
  ) {
    for (const [k, v] of Object.entries(
      root.tenants as Record<string, unknown>,
    )) {
      if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        rawPartitionEntries.push([k, v as Record<string, unknown>]);
      }
    }
  } else if (
    root.scopes &&
    typeof root.scopes === "object" &&
    !Array.isArray(root.scopes)
  ) {
    const scopes = root.scopes as Record<string, unknown>;
    const candidate =
      (scopes["personal-owner"] as Record<string, unknown> | undefined) ??
      (Object.values(scopes).find(
        (s) =>
          typeof s === "object" &&
          s !== null &&
          typeof (s as Record<string, unknown>).entities === "object",
      ) as Record<string, unknown> | undefined);
    if (candidate) {
      rawPartitionEntries.push(["__legacy_unclaimed__", candidate]);
    }
  } else if (
    root.entities &&
    typeof root.entities === "object" &&
    !Array.isArray(root.entities)
  ) {
    rawPartitionEntries.push(["__legacy_unclaimed__", root]);
  }

  const partitions: NormalizedLegacyJournalPartition[] = [];

  for (const [tenantKey, rawPart] of rawPartitionEntries) {
    const rawEntitiesObj =
      rawPart.entities &&
      typeof rawPart.entities === "object" &&
      !Array.isArray(rawPart.entities)
        ? (rawPart.entities as Record<string, unknown>)
        : {};

    const entities: NormalizedLegacyJournalPartition["entities"] = [];
    for (const rawEnv of Object.values(rawEntitiesObj)) {
      if (typeof rawEnv !== "object" || rawEnv === null) continue;
      const env = rawEnv as Record<string, unknown>;
      const entityTable =
        typeof env.entityTable === "string" ? env.entityTable : "";
      if (!isEntityTableName(entityTable)) continue;
      if (typeof env.record !== "object" || env.record === null) continue;

      const record = { ...(env.record as Record<string, unknown>) };
      let entityId =
        typeof env.entityId === "string" && env.entityId.trim().length > 0
          ? env.entityId.trim()
          : typeof record.id === "string"
            ? record.id.trim()
            : "";

      if (entityTable === "dailyVitals" && typeof record.dateKey === "string") {
        const normalizedId = normalizeDailyVitalsId(
          typeof record.id === "string" ? record.id : undefined,
          record.dateKey,
        );
        record.id = normalizedId;
        entityId = normalizedId;
      }

      if (!entityId) continue;
      if (typeof record.id !== "string" || record.id.trim().length === 0) {
        record.id = entityId;
      }

      const fieldTimestamps =
        env.fieldTimestamps &&
        typeof env.fieldTimestamps === "object" &&
        !Array.isArray(env.fieldTimestamps)
          ? (env.fieldTimestamps as Record<string, number>)
          : undefined;

      entities.push({
        entityTable,
        entityId,
        cursor: asNumber(env.cursor, 0),
        record,
        fieldTimestamps,
      });
    }

    partitions.push({
      tenantKey,
      serverCursor: asNumber(rawPart.serverCursor, 0),
      minRetainedCursor: asNumber(rawPart.minRetainedCursor, 0),
      entities,
    });
  }

  return partitions;
}

/**
 * Layer 7 Idempotent Legacy V5/V6 -> PostgreSQL Importer:
 * - Must run inside `withStartupMigrationLock` ONLY on `TANAGE_SERVER_ROLE` `"all" | "api"`
 * - Short-circuits immediately if `app_system_meta["legacy_v6_migrated"]` already exists
 * - Normalizes BOTH Better Auth `camelCase` and Layer 6 `snake_case` SQLite columns
 * - Preserves `user.id`, `account`, active `session`, and `passkey.credentialID`
 * - Filters `push_subscriptions` strictly by `importedUserIds` (zero FK `23503` errors)
 * - Stages `"__legacy_unclaimed__"` / `"_legacy_unclaimed_"` & orphan partitions into
 *   `app_system_meta` for safe lazy claiming by `PgJournalStore`
 * - Leaves original `.data/*` files untouched on disk as read-only backups
 */
export async function runLegacyImporter(
  db: TanagePgDatabase,
  options: LegacyImporterOptions = {},
): Promise<LegacyImportSummary> {
  const [alreadyMigrated] = await db
    .select({ key: appSystemMeta.key })
    .from(appSystemMeta)
    .where(eq(appSystemMeta.key, LEGACY_V6_MIGRATED_META_KEY))
    .limit(1);

  if (alreadyMigrated) {
    return {
      skipped: true,
      allowlistSeatsImported: 0,
      usersImported: 0,
      accountsImported: 0,
      sessionsImported: 0,
      passkeysImported: 0,
      pushSubscriptionsImported: 0,
      pushSubscriptionsSkippedOrphan: 0,
      journalRecordsImported: 0,
      stagedOrphanPartitions: 0,
    };
  }

  const env = options.env ?? process.env;
  const nowMs = Math.floor(options.nowMs ?? Date.now());
  const nowDate = new Date(nowMs);

  const allowlistPath =
    options.allowlistPath ??
    env.TANAGE_ALLOWLIST_PATH ??
    path.resolve(process.cwd(), ".data", "tanage-allowlist.json");
  const authDbPath =
    options.authDbPath ??
    env.TANAGE_AUTH_DB_PATH ??
    path.resolve(process.cwd(), ".data", "tanage-auth.sqlite");
  const jobsDbPath =
    options.jobsDbPath ??
    env.TANAGE_JOBS_DB_PATH ??
    path.resolve(process.cwd(), ".data", "tanage-jobs.sqlite");
  const journalPath =
    options.journalPath ??
    env.TANAGE_JOURNAL_PATH ??
    path.resolve(process.cwd(), ".data", "tanage-server-journal.json");

  // Pre-read read-only SQLite sources before opening the PostgreSQL transaction
  const authSqlite = await openSqliteReadOnlyIfPresent(authDbPath);
  const jobsSqlite = await openSqliteReadOnlyIfPresent(jobsDbPath);

  const rawUsers = authSqlite?.readAll("user") ?? [];
  const rawAccounts = authSqlite?.readAll("account") ?? [];
  const rawSessions = authSqlite?.readAll("session") ?? [];
  const rawPasskeys = authSqlite?.readAll("passkey") ?? [];
  const rawPushSubs = jobsSqlite?.readAll("push_subscriptions") ?? [];

  authSqlite?.close();
  jobsSqlite?.close();

  let rawAllowlistSeats: unknown[] = [];
  if (fs.existsSync(allowlistPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(allowlistPath, "utf8")) as {
        seats?: unknown;
      };
      if (Array.isArray(parsed?.seats)) {
        rawAllowlistSeats = parsed.seats;
      }
    } catch (error) {
      console.warn(
        `[tanage-legacy-importer] Không thể đọc ${allowlistPath}:`,
        error,
      );
    }
  }

  const journalPartitions = readLegacyJournalPartitions(journalPath);

  const summary = await db.transaction(async (tx) => {
    let allowlistSeatsImported = 0;
    let usersImported = 0;
    let accountsImported = 0;
    let sessionsImported = 0;
    let passkeysImported = 0;
    let pushSubscriptionsImported = 0;
    let pushSubscriptionsSkippedOrphan = 0;
    let journalRecordsImported = 0;
    let stagedOrphanPartitions = 0;

    // 1. Import allowlist_seats
    for (const candidate of rawAllowlistSeats) {
      const checked = AllowlistSeatSchema.safeParse(candidate);
      if (!checked.success) continue;
      const inserted = await tx
        .insert(allowlistSeats)
        .values(checked.data)
        .onConflictDoNothing()
        .returning({ email: allowlistSeats.email });
      allowlistSeatsImported += inserted.length;
    }

    // 2a. Import `user` preserving exact `user.id`
    const existingUsers = await tx.select({ id: user.id }).from(user);
    const importedUserIds = new Set<string>(existingUsers.map((u) => u.id));

    for (const row of rawUsers) {
      const id = asNonEmptyString(pickField(row, "id"));
      const email = asNonEmptyString(pickField(row, "email"))?.toLowerCase();
      if (!id || !email) continue;
      const name = asNonEmptyString(pickField(row, "name")) ?? email;
      const role = asNonEmptyString(pickField(row, "role")) ?? "member";
      const emailVerified = asBoolean(
        pickField(row, "emailVerified", "email_verified"),
        false,
      );
      const image = asNullableString(pickField(row, "image"));
      const createdAt = asDate(
        pickField(row, "createdAt", "created_at"),
        nowDate,
      );
      const updatedAt = asDate(
        pickField(row, "updatedAt", "updated_at"),
        createdAt,
      );

      const inserted = await tx
        .insert(user)
        .values({
          id,
          name,
          email,
          emailVerified,
          image,
          role,
          createdAt,
          updatedAt,
        })
        .onConflictDoNothing()
        .returning({ id: user.id });

      if (inserted.length > 0) {
        usersImported += 1;
        importedUserIds.add(id);
      } else {
        // User may already exist by email/id; verify id is present in PG
        const [found] = await tx
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, id))
          .limit(1);
        if (found) importedUserIds.add(found.id);
      }
    }

    // 2b. Import `account` (strictly for known users)
    for (const row of rawAccounts) {
      const id = asNonEmptyString(pickField(row, "id"));
      const userId = asNonEmptyString(pickField(row, "userId", "user_id"));
      const accountId = asNonEmptyString(
        pickField(row, "accountId", "account_id"),
      );
      const providerId = asNonEmptyString(
        pickField(row, "providerId", "provider_id"),
      );
      if (!id || !userId || !accountId || !providerId) continue;
      if (!importedUserIds.has(userId)) continue;

      const inserted = await tx
        .insert(account)
        .values({
          id,
          accountId,
          providerId,
          userId,
          accessToken: asNullableString(
            pickField(row, "accessToken", "access_token"),
          ),
          refreshToken: asNullableString(
            pickField(row, "refreshToken", "refresh_token"),
          ),
          idToken: asNullableString(pickField(row, "idToken", "id_token")),
          accessTokenExpiresAt: asDateOrNull(
            pickField(row, "accessTokenExpiresAt", "access_token_expires_at"),
          ),
          refreshTokenExpiresAt: asDateOrNull(
            pickField(row, "refreshTokenExpiresAt", "refresh_token_expires_at"),
          ),
          scope: asNullableString(pickField(row, "scope")),
          password: asNullableString(pickField(row, "password")),
          createdAt: asDate(pickField(row, "createdAt", "created_at"), nowDate),
          updatedAt: asDate(pickField(row, "updatedAt", "updated_at"), nowDate),
        })
        .onConflictDoNothing()
        .returning({ id: account.id });
      accountsImported += inserted.length;
    }

    // 2c. Import non-expired `session` (`expiresAt > now`)
    for (const row of rawSessions) {
      const id = asNonEmptyString(pickField(row, "id"));
      const userId = asNonEmptyString(pickField(row, "userId", "user_id"));
      const token = asNonEmptyString(pickField(row, "token"));
      const expiresAt = asDateOrNull(pickField(row, "expiresAt", "expires_at"));
      if (!id || !userId || !token || !expiresAt) continue;
      if (expiresAt.getTime() <= nowMs) continue;
      if (!importedUserIds.has(userId)) continue;

      const inserted = await tx
        .insert(session)
        .values({
          id,
          userId,
          token,
          expiresAt,
          createdAt: asDate(pickField(row, "createdAt", "created_at"), nowDate),
          updatedAt: asDate(pickField(row, "updatedAt", "updated_at"), nowDate),
          ipAddress: asNullableString(
            pickField(row, "ipAddress", "ip_address"),
          ),
          userAgent: asNullableString(
            pickField(row, "userAgent", "user_agent"),
          ),
        })
        .onConflictDoNothing()
        .returning({ id: session.id });
      sessionsImported += inserted.length;
    }

    // 2d. Import `passkey` preserving `credentialID`, `publicKey`, `counter`
    for (const row of rawPasskeys) {
      const id = asNonEmptyString(pickField(row, "id"));
      const userId = asNonEmptyString(pickField(row, "userId", "user_id"));
      const publicKey = asNonEmptyString(
        pickField(row, "publicKey", "public_key"),
      );
      const credentialID = asNonEmptyString(
        pickField(row, "credentialID", "credential_id", "credentialId"),
      );
      const deviceType =
        asNonEmptyString(pickField(row, "deviceType", "device_type")) ??
        "singleDevice";
      if (!id || !userId || !publicKey || !credentialID) continue;
      if (!importedUserIds.has(userId)) continue;

      const inserted = await tx
        .insert(passkey)
        .values({
          id,
          name: asNullableString(pickField(row, "name")),
          publicKey,
          userId,
          credentialID,
          counter: Math.max(0, asNumber(pickField(row, "counter"), 0)),
          deviceType,
          backedUp: asBoolean(pickField(row, "backedUp", "backed_up"), false),
          transports: asNullableString(pickField(row, "transports")),
          createdAt: asDate(pickField(row, "createdAt", "created_at"), nowDate),
          aaguid: asNullableString(pickField(row, "aaguid")),
        })
        .onConflictDoNothing()
        .returning({ id: passkey.id });
      passkeysImported += inserted.length;
    }

    // 2e. Import `push_subscriptions` STRICTLY filtered by `importedUserIds` (anti-FK 23503)
    for (const row of rawPushSubs) {
      const endpoint = asNonEmptyString(pickField(row, "endpoint"));
      const userId = asNonEmptyString(pickField(row, "user_id", "userId"));
      const deviceId = asNonEmptyString(
        pickField(row, "device_id", "deviceId"),
      );
      const p256dh = asNonEmptyString(pickField(row, "p256dh"));
      const authKey = asNonEmptyString(pickField(row, "auth"));
      const vapidPublicKey = asNonEmptyString(
        pickField(row, "vapid_public_key", "vapidPublicKey"),
      );
      if (
        !endpoint ||
        !userId ||
        !deviceId ||
        !p256dh ||
        !authKey ||
        !vapidPublicKey
      ) {
        continue;
      }

      if (!importedUserIds.has(userId)) {
        pushSubscriptionsSkippedOrphan += 1;
        continue;
      }

      const prefs = parsePreferencesJson(
        pickField(row, "preferences_json", "preferencesJson"),
      );
      const createdAt = asNumber(
        pickField(row, "created_at", "createdAt"),
        nowMs,
      );
      const updatedAt = asNumber(
        pickField(row, "updated_at", "updatedAt"),
        createdAt,
      );
      const rawLastSuccess = pickField(row, "last_success_at", "lastSuccessAt");
      const lastSuccessAt =
        rawLastSuccess === null || rawLastSuccess === undefined
          ? null
          : asNumber(rawLastSuccess, nowMs);

      const inserted = await tx
        .insert(pushSubscriptions)
        .values({
          endpoint,
          userId,
          deviceId,
          deviceLabel:
            asNonEmptyString(pickField(row, "device_label", "deviceLabel")) ??
            "Thiết bị Tanage",
          appOrigin:
            asNonEmptyString(pickField(row, "app_origin", "appOrigin")) ??
            "http://localhost:5173",
          p256dh,
          auth: authKey,
          vapidPublicKey,
          preferencesJson: prefs,
          enabled: asBoolean(pickField(row, "enabled"), prefs.enabled),
          createdAt,
          updatedAt,
          lastSuccessAt,
          failureCount: Math.max(
            0,
            asNumber(pickField(row, "failure_count", "failureCount"), 0),
          ),
        })
        .onConflictDoNothing()
        .returning({ endpoint: pushSubscriptions.endpoint });
      pushSubscriptionsImported += inserted.length;
    }

    // 3. Import legacy JSON journal partitions
    for (const part of journalPartitions) {
      const isKnownUser =
        part.tenantKey !== "__legacy_unclaimed__" &&
        part.tenantKey !== "_legacy_unclaimed_" &&
        importedUserIds.has(part.tenantKey);

      if (!isKnownUser) {
        if (part.entities.length === 0 && part.serverCursor === 0) continue;
        const stagedPayload: StagedLegacyVaultPayload = {
          serverCursor: part.serverCursor,
          minRetainedCursor: part.minRetainedCursor,
          entities: part.entities,
        };
        await tx
          .insert(appSystemMeta)
          .values({
            key: `${LEGACY_UNCLAIMED_META_PREFIX}${part.tenantKey}`,
            value: JSON.stringify(stagedPayload),
            updatedAt: nowMs,
          })
          .onConflictDoNothing();
        stagedOrphanPartitions += 1;
        continue;
      }

      const userId = part.tenantKey;
      const sorted = [...part.entities].sort((a, b) => a.cursor - b.cursor);
      let cursor = 0;

      for (const entry of sorted) {
        if (entry.entityTable === "mediaAttachments") continue;
        const schema = ENTITY_RECORD_SCHEMAS[entry.entityTable];
        const rawRecord: Record<string, unknown> = {
          ...entry.record,
          syncStatus: "synced",
        };
        if (
          entry.entityTable === "dailyVitals" &&
          typeof rawRecord.dateKey === "string"
        ) {
          rawRecord.id = normalizeDailyVitalsId(
            typeof rawRecord.id === "string" ? rawRecord.id : undefined,
            rawRecord.dateKey,
          );
        }
        const validated = schema.safeParse(rawRecord);
        if (!validated.success) continue;

        cursor += 1;
        const record = validated.data as ValidatedEntityRecord;
        const codec = getDomainTableCodec(entry.entityTable);
        await codec.upsertRow(tx, userId, record as never);

        await tx
          .insert(syncChangeLedger)
          .values({
            userId,
            entityTable: entry.entityTable,
            entityId: record.id,
            cursor,
            updatedAt: record.updatedAt,
            fieldTimestamps: entry.fieldTimestamps ?? {},
          })
          .onConflictDoNothing();

        journalRecordsImported += 1;
      }

      const finalCursor = Math.max(cursor, part.serverCursor);
      await tx
        .insert(tenantSyncHeads)
        .values({
          userId,
          currentCursor: finalCursor,
          minRetainedCursor: Math.min(
            finalCursor,
            Math.max(0, part.minRetainedCursor),
          ),
          updatedAt: nowMs,
        })
        .onConflictDoNothing();
    }

    const result: LegacyImportSummary = {
      skipped: false,
      allowlistSeatsImported,
      usersImported,
      accountsImported,
      sessionsImported,
      passkeysImported,
      pushSubscriptionsImported,
      pushSubscriptionsSkippedOrphan,
      journalRecordsImported,
      stagedOrphanPartitions,
    };

    // 4. Mark migration complete idempotently (original `.data/*` files stay intact as backups)
    await tx
      .insert(appSystemMeta)
      .values({
        key: LEGACY_V6_MIGRATED_META_KEY,
        value: JSON.stringify({ migratedAt: nowMs, ...result }),
        updatedAt: nowMs,
      })
      .onConflictDoNothing();

    return result;
  });

  if (
    summary.allowlistSeatsImported > 0 ||
    summary.usersImported > 0 ||
    summary.journalRecordsImported > 0 ||
    summary.stagedOrphanPartitions > 0
  ) {
    console.log(
      `[tanage-legacy-importer] Migrated Layer 5/6 data -> PostgreSQL: seats=${summary.allowlistSeatsImported}, users=${summary.usersImported}, sessions=${summary.sessionsImported}, passkeys=${summary.passkeysImported}, push=${summary.pushSubscriptionsImported} (orphanSkipped=${summary.pushSubscriptionsSkippedOrphan}), records=${summary.journalRecordsImported}, stagedOrphans=${summary.stagedOrphanPartitions}`,
    );
  }

  return summary;
}
