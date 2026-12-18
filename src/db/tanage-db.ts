import Dexie from "dexie";
import type { EntityTable, Table } from "dexie";
import { createSafeId } from "@/lib/safe-id";
import { DOMAIN_TABLE_NAMES } from "../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  AccountRole,
  CourseScheduleRecord,
  DailyVitalsRecord,
  DomainTableRecordMap,
  EntityTableName,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  MediaAttachmentRecord,
  MediaAttachmentStatus,
  MediaDbBackend,
  MediaMimeType,
  MediaParentModule,
  MediaStorageBackend,
  NotificationPreferences,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  SyncOperationKind,
  SyncOutboxStatus,
  SyncParentRef,
  SyncRecordMeta,
  SyncRecordStatus,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
  ValidatedEntityRecord,
} from "../../shared/contracts";

/* ============================================================================
 * Re-exported Single-Source-of-Truth Domain Record Types (from shared/contracts)
 * ========================================================================== */

export { DOMAIN_TABLE_NAMES };

export type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  DailyVitalsRecord,
  DomainTableRecordMap,
  EntityTableName,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  MediaAttachmentRecord,
  MediaAttachmentStatus,
  MediaDbBackend,
  MediaMimeType,
  MediaParentModule,
  MediaStorageBackend,
  NotificationPreferences,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  SyncOperationKind,
  SyncOutboxStatus,
  SyncParentRef,
  SyncRecordMeta,
  SyncRecordStatus,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
};

export type AnyDomainRecord = ValidatedEntityRecord;

/* ============================================================================
 * Canonical appMeta Keys & Foreign-Key Parent Ref Extraction
 * ========================================================================== */

export const APP_META_KEYS = {
  SEEDED: "seeded_v1",
  DEVICE_ID: "deviceId",
  LAST_SERVER_CURSOR: "lastServerCursor",
  CLOCK_OFFSET_MS: "clockOffsetMs",
  LAST_SYNCED_AT: "last_synced_at",
  LEGACY_SYNC_CURSOR: "sync_cursor",
  CACHED_AUTH_PROFILE: "cachedAuthProfile",
  BOUND_USER_ID: "boundUserId",
  PIN_HASH_RECORD: "pinHashRecord",
  PASSKEY_ENROLLED_USER_IDS: "passkeyEnrolledUserIds",
  PASSKEY_PROMPT_SNOOZED_UNTIL: "passkeyPromptSnoozedUntil",
  ACTIVE_PUSH_REGISTRATION_META: "activePushRegistrationMeta",
  TUTORING_FUTURE_PRUNED_V1: "tutoringFuturePrunedV1",
  TUTORING_LAST_MATERIALIZED_WEEK: "tutoringLastMaterializedWeek",
} as const;

export interface ActivePushRegistrationMeta {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly appOrigin: string;
  readonly vapidPublicKeyUsed: string;
  readonly preferences: NotificationPreferences;
  readonly updatedAt: number;
}

export interface CachedAuthProfile {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly role: AccountRole;
  readonly cachedAt: number;
}

export const PARENT_MODULE_BY_ENTITY_TABLE: Readonly<
  Partial<Record<EntityTableName, MediaParentModule>>
> = {
  tutoringClasses: "tutoring_class",
  tutoringSessions: "tutoring_session",
  courses: "academic_course",
  deadlines: "academic_deadline",
  expenses: "routine_expense",
  snippets: "codelab_snippet",
};

export const ENTITY_TABLE_BY_PARENT_MODULE: Readonly<
  Record<MediaParentModule, EntityTableName>
> = {
  tutoring_class: "tutoringClasses",
  tutoring_session: "tutoringSessions",
  academic_course: "courses",
  academic_deadline: "deadlines",
  routine_expense: "expenses",
  codelab_snippet: "snippets",
};

export function extractParentRef(
  entityTable: EntityTableName,
  payload: Record<string, unknown> | null,
  baseSnapshot?: Record<string, unknown> | null,
): SyncParentRef | null {
  if (entityTable === "deadlines" || entityTable === "gradeSimPresets") {
    const courseId = payload?.courseId ?? baseSnapshot?.courseId;
    if (typeof courseId === "string" && courseId.trim().length > 0) {
      return { table: "courses", id: courseId.trim() };
    }
    return null;
  }

  if (entityTable === "tutoringSessions") {
    const classId = payload?.classId ?? baseSnapshot?.classId;
    if (typeof classId === "string" && classId.trim().length > 0) {
      return { table: "tutoringClasses", id: classId.trim() };
    }
    return null;
  }

  if (entityTable === "mediaAttachments") {
    const rawModule = payload?.parentModule ?? baseSnapshot?.parentModule;
    const rawParentId = payload?.parentEntityId ?? baseSnapshot?.parentEntityId;
    if (
      typeof rawModule === "string" &&
      rawModule in ENTITY_TABLE_BY_PARENT_MODULE &&
      typeof rawParentId === "string" &&
      rawParentId.trim().length > 0
    ) {
      const parentTable =
        ENTITY_TABLE_BY_PARENT_MODULE[rawModule as MediaParentModule];
      return { table: parentTable, id: rawParentId.trim() };
    }
    return null;
  }

  return null;
}

/* ============================================================================
 * Infrastructure Tables: syncOutbox (v2), undoJournal, appMeta
 * ========================================================================== */

export interface SyncOutboxItem {
  readonly seq?: number;
  readonly opId: string;
  readonly entityTable: EntityTableName;
  readonly entityId: string;
  readonly operation: SyncOperationKind;
  readonly payload: Record<string, unknown> | null;
  readonly baseUpdatedAt: number | null;
  readonly baseSnapshot: Record<string, unknown> | null;
  readonly changedFields?: readonly string[];
  readonly numericDeltas?: Record<string, number>;
  readonly parentRef?: SyncParentRef | null;
  readonly blockedByOpId?: string | null;
  readonly status: SyncOutboxStatus;
  readonly inFlightAt: number | null;
  readonly retryCount: number;
  readonly lastError: string | null;
  readonly clientTimestamp: number;
}

export type UndoPatch =
  | {
      readonly kind: "create_inverse";
      readonly table: EntityTableName;
      readonly entityId: string;
    }
  | {
      readonly kind: "numeric_delta";
      readonly table: EntityTableName;
      readonly entityId: string;
      readonly deltas: Record<string, number>;
      readonly minZeroFields?: readonly string[];
    }
  | {
      readonly kind: "field_patch";
      readonly table: EntityTableName;
      readonly entityId: string;
      readonly previousFields: Record<string, unknown>;
    };

export interface UndoPrecondition {
  readonly table: EntityTableName;
  readonly entityId: string;
  readonly field: string;
  readonly expectedValue: unknown;
  readonly conflictMessage: string;
}

export interface UndoJournalEntry {
  readonly undoId: string;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly precondition?: UndoPrecondition;
  readonly patches: readonly UndoPatch[];
}

export interface AppMetaEntry {
  readonly key: string;
  readonly value: unknown;
}

export type PendingBlobUploadState = "queued" | "uploading" | "failed";

/**
 * Layer 7 Offline Binary Queue (`ArrayBuffer` for maximum iOS WebKit IDB stability).
 * Never exported in JSON backups; purged atomically on sign-out or parent deletion.
 */
export interface PendingBlobEntry {
  readonly attachmentId: string;
  readonly bytes: ArrayBuffer;
  readonly mimeType: MediaMimeType;
  readonly originalFileName: string;
  readonly byteSize: number;
  readonly uploadState: PendingBlobUploadState;
  readonly retryCount: number;
  readonly nextRetryAt: number;
  readonly lastError: string | null;
  readonly createdAt: number;
}

/* ============================================================================
 * TanageDB — Local-First IndexedDB Vault v3 (13 Domain + 4 Infra Tables)
 * Strictly NO boolean or nullable fields in index definitions (W3C IDB spec).
 * ========================================================================== */

export const TANAGE_DB_NAME = "TanageVaultDB";

const V1_STORES_SCHEMA = {
  // Pillar 1: Routine
  timeBlocks: "id, [dateKey+order], dateKey, updatedAt",
  expenses: "id, [dateKey+createdAt], monthKey, category, updatedAt",
  dailyVitals: "id, dateKey, updatedAt",

  // Pillar 2: Academics
  courses: "id, dayOfWeek, updatedAt",
  deadlines: "id, [status+dueDate], courseId, updatedAt",
  gradeSimPresets: "id, courseId, updatedAt",

  // Pillar 3: Code Lab
  flashcards: "id, [category+nextReviewAt], reviewBox, updatedAt",
  snippets: "id, [techTag+updatedAt], updatedAt",
  skillTracks: "id, category, updatedAt",
  readingLinks: "id, updatedAt",

  // Pillar 4: Tutoring
  tutoringClasses: "id, updatedAt",
  tutoringSessions: "id, [classId+dateKey], [dateKey+status], status, updatedAt",

  // Core Infrastructure
  syncOutbox:
    "++seq, opId, [entityTable+entityId+status], [status+seq], clientTimestamp",
  undoJournal: "undoId, expiresAt, createdAt",
  appMeta: "key",
} as const;

const V3_STORES_SCHEMA = {
  ...V1_STORES_SCHEMA,
  mediaAttachments: "id, [parentModule+parentEntityId], status, updatedAt",
  pendingBlobs: "attachmentId, uploadState, nextRetryAt, createdAt",
} as const;

export class TanageDB extends Dexie {
  timeBlocks!: EntityTable<TimeBlockRecord, "id">;
  expenses!: EntityTable<ExpenseRecord, "id">;
  dailyVitals!: EntityTable<DailyVitalsRecord, "id">;
  courses!: EntityTable<CourseScheduleRecord, "id">;
  deadlines!: EntityTable<AcademicDeadlineRecord, "id">;
  gradeSimPresets!: EntityTable<GradeSimPresetRecord, "id">;
  flashcards!: EntityTable<FlashcardRecord, "id">;
  snippets!: EntityTable<SnippetBugRecord, "id">;
  skillTracks!: EntityTable<SkillTrackRecord, "id">;
  readingLinks!: EntityTable<ReadingLinkRecord, "id">;
  tutoringClasses!: EntityTable<TutoringClassRecord, "id">;
  tutoringSessions!: EntityTable<TutoringSessionRecord, "id">;
  mediaAttachments!: EntityTable<MediaAttachmentRecord, "id">;

  syncOutbox!: EntityTable<SyncOutboxItem, "seq">;
  undoJournal!: EntityTable<UndoJournalEntry, "undoId">;
  appMeta!: EntityTable<AppMetaEntry, "key">;
  pendingBlobs!: EntityTable<PendingBlobEntry, "attachmentId">;

  constructor() {
    super(TANAGE_DB_NAME);

    this.version(1).stores(V1_STORES_SCHEMA);

    this.version(2)
      .stores(V1_STORES_SCHEMA)
      .upgrade(async (tx) => {
        const outboxTable = tx.table<SyncOutboxItem, number>("syncOutbox");
        await outboxTable.toCollection().modify((row) => {
          const mutable = row as unknown as Record<string, unknown>;
          if (mutable.baseUpdatedAt === undefined) {
            mutable.baseUpdatedAt = null;
          }
          if (mutable.baseSnapshot === undefined) {
            mutable.baseSnapshot = null;
          }
          if (mutable.parentRef === undefined) {
            mutable.parentRef = extractParentRef(
              row.entityTable,
              row.payload,
              null,
            );
          }
          if (mutable.blockedByOpId === undefined) {
            mutable.blockedByOpId = null;
          }
          if (mutable.lastError === undefined) {
            mutable.lastError = null;
          }
        });

        const metaTable = tx.table<AppMetaEntry, string>("appMeta");
        const existingCursor = await metaTable.get(
          APP_META_KEYS.LAST_SERVER_CURSOR,
        );
        if (!existingCursor) {
          const legacyCursor = await metaTable.get(
            APP_META_KEYS.LEGACY_SYNC_CURSOR,
          );
          const cursorValue =
            typeof legacyCursor?.value === "number" &&
            Number.isFinite(legacyCursor.value) &&
            legacyCursor.value >= 0
              ? Math.floor(legacyCursor.value)
              : 0;
          await metaTable.put({
            key: APP_META_KEYS.LAST_SERVER_CURSOR,
            value: cursorValue,
          });
        }

        const existingDevice = await metaTable.get(APP_META_KEYS.DEVICE_ID);
        if (
          typeof existingDevice?.value !== "string" ||
          existingDevice.value.length < 4
        ) {
          await metaTable.put({
            key: APP_META_KEYS.DEVICE_ID,
            value: generateStableDeviceId(),
          });
        }

        const existingOffset = await metaTable.get(
          APP_META_KEYS.CLOCK_OFFSET_MS,
        );
        if (typeof existingOffset?.value !== "number") {
          await metaTable.put({
            key: APP_META_KEYS.CLOCK_OFFSET_MS,
            value: 0,
          });
        }
      });

    this.version(3).stores(V3_STORES_SCHEMA);
  }
}

export const db = new TanageDB();

/**
 * Recovers any interrupted in-flight media uploads after a crash or app kill
 * (`"uploading" -> "queued"`), ready for MediaUploadEngine to resume cleanly.
 */
export async function resetStuckUploadingBlobsOnBoot(): Promise<number> {
  const stuck = await db.pendingBlobs
    .where("uploadState")
    .equals("uploading")
    .toArray();
  if (stuck.length === 0) return 0;

  await db.transaction("rw", db.pendingBlobs, async () => {
    for (const row of stuck) {
      await db.pendingBlobs.update(row.attachmentId, {
        uploadState: "queued",
      });
    }
  });
  return stuck.length;
}

/* ============================================================================
 * Synced Clock Offset, Device Identity & Cursor Helpers (appMeta-backed)
 * ========================================================================== */

let cachedClockOffsetMs = 0;
let cachedDeviceId: string | null = null;

function generateStableDeviceId(): string {
  return createSafeId("dev").slice(0, 48);
}

/**
 * Returns wall-clock timestamp adjusted by the server-measured `clockOffsetMs`
 * (`Date.now() + clockOffsetMs`), used by repositories and undo engine when
 * stamping `updatedAt` and `clientTimestamp`.
 */
export function nowSynced(): number {
  const adjusted = Math.round(Date.now() + cachedClockOffsetMs);
  return adjusted > 0 ? adjusted : Date.now();
}

export function getClockOffsetMs(): number {
  return cachedClockOffsetMs;
}

export async function setClockOffsetMs(
  offsetMs: number,
  persist = true,
): Promise<number> {
  const safeOffset = Number.isFinite(offsetMs) ? Math.round(offsetMs) : 0;
  cachedClockOffsetMs = safeOffset;
  if (persist) {
    await db.appMeta.put({
      key: APP_META_KEYS.CLOCK_OFFSET_MS,
      value: safeOffset,
    });
  }
  return safeOffset;
}

export function getCachedDeviceId(): string | null {
  return cachedDeviceId;
}

export async function getOrCreateDeviceId(): Promise<string> {
  if (cachedDeviceId && cachedDeviceId.length >= 4) {
    return cachedDeviceId;
  }
  const existing = await db.appMeta.get(APP_META_KEYS.DEVICE_ID);
  if (
    typeof existing?.value === "string" &&
    existing.value.length >= 4 &&
    existing.value.length <= 64
  ) {
    cachedDeviceId = existing.value;
    return cachedDeviceId;
  }
  const generated = generateStableDeviceId();
  cachedDeviceId = generated;
  await db.appMeta.put({ key: APP_META_KEYS.DEVICE_ID, value: generated });
  return generated;
}

export async function getLastServerCursor(): Promise<number> {
  const current = await db.appMeta.get(APP_META_KEYS.LAST_SERVER_CURSOR);
  if (
    typeof current?.value === "number" &&
    Number.isFinite(current.value) &&
    current.value >= 0
  ) {
    return Math.floor(current.value);
  }
  const legacy = await db.appMeta.get(APP_META_KEYS.LEGACY_SYNC_CURSOR);
  if (
    typeof legacy?.value === "number" &&
    Number.isFinite(legacy.value) &&
    legacy.value >= 0
  ) {
    return Math.floor(legacy.value);
  }
  return 0;
}

export async function setLastServerCursor(cursor: number): Promise<number> {
  const safeCursor =
    Number.isFinite(cursor) && cursor >= 0 ? Math.floor(cursor) : 0;
  await db.appMeta.put({
    key: APP_META_KEYS.LAST_SERVER_CURSOR,
    value: safeCursor,
  });
  return safeCursor;
}

export async function getCachedAuthProfile(): Promise<CachedAuthProfile | null> {
  const row = await db.appMeta.get(APP_META_KEYS.CACHED_AUTH_PROFILE);
  const val = row?.value;
  if (typeof val !== "object" || val === null) return null;
  const candidate = val as Partial<CachedAuthProfile>;
  if (
    typeof candidate.userId === "string" &&
    candidate.userId.length > 0 &&
    typeof candidate.email === "string" &&
    candidate.email.length > 0 &&
    typeof candidate.name === "string" &&
    (candidate.role === "owner" || candidate.role === "member") &&
    typeof candidate.cachedAt === "number"
  ) {
    return {
      userId: candidate.userId,
      email: candidate.email,
      name: candidate.name,
      role: candidate.role,
      cachedAt: candidate.cachedAt,
    };
  }
  return null;
}

export async function setCachedAuthProfile(
  profile: CachedAuthProfile | null,
): Promise<void> {
  if (profile === null) {
    await db.appMeta.delete(APP_META_KEYS.CACHED_AUTH_PROFILE);
    return;
  }
  await db.appMeta.put({
    key: APP_META_KEYS.CACHED_AUTH_PROFILE,
    value: profile,
  });
}

export async function getBoundUserId(): Promise<string | null> {
  const row = await db.appMeta.get(APP_META_KEYS.BOUND_USER_ID);
  return typeof row?.value === "string" && row.value.length > 0
    ? row.value
    : null;
}

export async function setBoundUserId(userId: string | null): Promise<void> {
  if (userId === null) {
    await db.appMeta.delete(APP_META_KEYS.BOUND_USER_ID);
    return;
  }
  await db.appMeta.put({
    key: APP_META_KEYS.BOUND_USER_ID,
    value: userId,
  });
}

export async function getPasskeyEnrolledUserIds(): Promise<string[]> {
  const row = await db.appMeta.get(APP_META_KEYS.PASSKEY_ENROLLED_USER_IDS);
  if (!Array.isArray(row?.value)) return [];
  return row.value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

export async function markPasskeyEnrolledForUser(
  userId: string,
): Promise<string[]> {
  const existing = await getPasskeyEnrolledUserIds();
  if (existing.includes(userId)) return existing;
  const next = [...existing, userId];
  await db.appMeta.put({
    key: APP_META_KEYS.PASSKEY_ENROLLED_USER_IDS,
    value: next,
  });
  return next;
}

export async function unmarkPasskeyEnrolledForUser(
  userId: string,
): Promise<string[]> {
  const existing = await getPasskeyEnrolledUserIds();
  const next = existing.filter((id) => id !== userId);
  await db.appMeta.put({
    key: APP_META_KEYS.PASSKEY_ENROLLED_USER_IDS,
    value: next,
  });
  return next;
}

export async function getPasskeyPromptSnoozedUntil(): Promise<number> {
  const row = await db.appMeta.get(APP_META_KEYS.PASSKEY_PROMPT_SNOOZED_UNTIL);
  return typeof row?.value === "number" && Number.isFinite(row.value)
    ? row.value
    : 0;
}

export async function setPasskeyPromptSnoozedUntil(
  untilEpochMs: number,
): Promise<void> {
  await db.appMeta.put({
    key: APP_META_KEYS.PASSKEY_PROMPT_SNOOZED_UNTIL,
    value: Math.max(0, Math.floor(untilEpochMs)),
  });
}

export async function getActivePushRegistrationMeta(): Promise<ActivePushRegistrationMeta | null> {
  const row = await db.appMeta.get(APP_META_KEYS.ACTIVE_PUSH_REGISTRATION_META);
  const val = row?.value;
  if (typeof val !== "object" || val === null) return null;
  const candidate = val as Partial<ActivePushRegistrationMeta>;
  if (
    typeof candidate.deviceId === "string" &&
    candidate.deviceId.length >= 4 &&
    typeof candidate.deviceLabel === "string" &&
    typeof candidate.appOrigin === "string" &&
    typeof candidate.vapidPublicKeyUsed === "string" &&
    candidate.vapidPublicKeyUsed.length >= 40 &&
    typeof candidate.preferences === "object" &&
    candidate.preferences !== null
  ) {
    return {
      deviceId: candidate.deviceId,
      deviceLabel: candidate.deviceLabel,
      appOrigin: candidate.appOrigin,
      vapidPublicKeyUsed: candidate.vapidPublicKeyUsed,
      preferences: candidate.preferences,
      updatedAt:
        typeof candidate.updatedAt === "number"
          ? candidate.updatedAt
          : Date.now(),
    };
  }
  return null;
}

export async function setActivePushRegistrationMeta(
  meta: ActivePushRegistrationMeta | null,
): Promise<void> {
  if (meta === null) {
    await db.appMeta.delete(APP_META_KEYS.ACTIVE_PUSH_REGISTRATION_META);
    return;
  }
  await db.appMeta.put({
    key: APP_META_KEYS.ACTIVE_PUSH_REGISTRATION_META,
    value: meta,
  });
}

export interface HydratedSyncRuntimeMeta {
  readonly deviceId: string;
  readonly lastServerCursor: number;
  readonly clockOffsetMs: number;
}

/**
 * Hydrates `deviceId`, `lastServerCursor`, and `clockOffsetMs` from `appMeta`
 * into memory on vault boot, creating missing defaults atomically.
 */
export async function hydrateSyncRuntimeMeta(): Promise<HydratedSyncRuntimeMeta> {
  const [deviceId, lastServerCursor, offsetRow] = await Promise.all([
    getOrCreateDeviceId(),
    getLastServerCursor(),
    db.appMeta.get(APP_META_KEYS.CLOCK_OFFSET_MS),
  ]);

  const clockOffsetMs =
    typeof offsetRow?.value === "number" && Number.isFinite(offsetRow.value)
      ? Math.round(offsetRow.value)
      : 0;
  cachedClockOffsetMs = clockOffsetMs;

  if (typeof offsetRow?.value !== "number") {
    await db.appMeta.put({
      key: APP_META_KEYS.CLOCK_OFFSET_MS,
      value: clockOffsetMs,
    });
  }

  return { deviceId, lastServerCursor, clockOffsetMs };
}

/* ============================================================================
 * Domain Table Helpers & Plain Snapshot Serializer
 * ========================================================================== */

export function getDomainTable<K extends EntityTableName>(
  tableName: K,
): Table<DomainTableRecordMap[K], string> {
  return db.table<DomainTableRecordMap[K], string>(tableName);
}

export function getAllDomainTables(): Table<unknown, string>[] {
  return DOMAIN_TABLE_NAMES.map((name) => db.table<unknown, string>(name));
}

export function toPlainPayload<T extends object>(
  record: T,
): Record<string, unknown> {
  return { ...(record as unknown as Record<string, unknown>) };
}
