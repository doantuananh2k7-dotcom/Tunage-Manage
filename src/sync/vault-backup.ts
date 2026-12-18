import { enqueueOutboxOp } from "@/db/journal-ops";
import { SEEDED_META_KEY } from "@/db/seed";
import {
  DOMAIN_TABLE_NAMES,
  db,
  getAllDomainTables,
  nowSynced,
  toPlainPayload,
} from "@/db/tanage-db";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  DailyVitalsRecord,
  EntityTableName,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  MediaAttachmentRecord,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  SyncRecordMeta,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import { purgeAllMediaRuntimeCaches } from "@/media/media-abort-registry";
import { THEME_STORAGE_KEY } from "@/pwa/theme";
import type { ThemePreference } from "@/pwa/theme";
import { tanageQueryClient } from "@/queries/query-client";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";

export const VAULT_BACKUP_MAGIC = "TANAGE_VAULT" as const;
export const VAULT_BACKUP_SCHEMA_VERSION = 2 as const;
export type SupportedVaultBackupSchemaVersion = 1 | 2;
export const MAX_VAULT_BACKUP_BYTES = 25 * 1024 * 1024; // 25 MB hard ceiling

export interface VaultSafeDisplaySettings {
  readonly hapticsEnabled: boolean;
  readonly gpuSaverMode: boolean;
  readonly theme: ThemePreference;
}

export interface VaultTablesPayload {
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly expenses: readonly ExpenseRecord[];
  readonly dailyVitals: readonly DailyVitalsRecord[];
  readonly courses: readonly CourseScheduleRecord[];
  readonly deadlines: readonly AcademicDeadlineRecord[];
  readonly gradeSimPresets: readonly GradeSimPresetRecord[];
  readonly flashcards: readonly FlashcardRecord[];
  readonly snippets: readonly SnippetBugRecord[];
  readonly skillTracks: readonly SkillTrackRecord[];
  readonly readingLinks: readonly ReadingLinkRecord[];
  readonly tutoringClasses: readonly TutoringClassRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
  readonly mediaAttachments?: readonly MediaAttachmentRecord[];
}

export interface VaultBackupEnvelope {
  readonly magic: typeof VAULT_BACKUP_MAGIC;
  readonly schemaVersion: SupportedVaultBackupSchemaVersion;
  readonly exportedAt: number;
  readonly appVersion: string;
  readonly payload: {
    readonly tables: VaultTablesPayload;
    readonly settings: VaultSafeDisplaySettings;
  };
}

export interface VaultExportResult {
  readonly ok: boolean;
  readonly method: "native_share" | "download_anchor" | "cancelled";
  readonly fileName: string;
  readonly recordCount: number;
  readonly pendingBlobsCount: number;
}

export interface VaultRestoreResult {
  readonly ok: boolean;
  readonly recordCount: number;
  readonly message: string;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readCurrentThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "dark";
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") {
      return raw;
    }
  } catch {
    // Ignore storage restriction
  }
  return "dark";
}

/**
 * Packages all 12 core Dexie domain tables + ONLY server-confirmed `mediaAttachments`
 * (`status === "ready" && deletedAt === null`) + strictly safe visual settings
 * into a schemaVersion 2 JSON envelope (excluding `pendingBlobs`, `pending_upload`, `failed`).
 * Security invariant: NEVER exports pinCode, pinSalt, pinSha256Hex, isLocked,
 * lockoutUntilEpochMs, or simulatedOffline.
 */
export async function buildVaultBackupEnvelope(): Promise<{
  readonly envelope: VaultBackupEnvelope;
  readonly recordCount: number;
  readonly pendingBlobsCount: number;
}> {
  const [
    timeBlocks,
    expenses,
    dailyVitals,
    courses,
    deadlines,
    gradeSimPresets,
    flashcards,
    snippets,
    skillTracks,
    readingLinks,
    tutoringClasses,
    tutoringSessions,
    readyMediaAttachments,
    pendingBlobsCount,
  ] = await db.transaction(
    "r",
    [...getAllDomainTables(), db.pendingBlobs],
    async () =>
      Promise.all([
        db.timeBlocks.toArray(),
        db.expenses.toArray(),
        db.dailyVitals.toArray(),
        db.courses.toArray(),
        db.deadlines.toArray(),
        db.gradeSimPresets.toArray(),
        db.flashcards.toArray(),
        db.snippets.toArray(),
        db.skillTracks.toArray(),
        db.readingLinks.toArray(),
        db.tutoringClasses.toArray(),
        db.tutoringSessions.toArray(),
        db.mediaAttachments
          .filter((row) => row.status === "ready" && row.deletedAt === null)
          .toArray(),
        db.pendingBlobs.count(),
      ]),
  );

  const device = useDeviceSettingsStore.getState();
  const safeSettings: VaultSafeDisplaySettings = {
    hapticsEnabled: device.hapticsEnabled,
    gpuSaverMode: device.gpuSaverMode,
    theme: readCurrentThemePreference(),
  };

  const tables: VaultTablesPayload = {
    timeBlocks,
    expenses,
    dailyVitals,
    courses,
    deadlines,
    gradeSimPresets,
    flashcards,
    snippets,
    skillTracks,
    readingLinks,
    tutoringClasses,
    tutoringSessions,
    mediaAttachments: readyMediaAttachments,
  };

  const recordCount =
    timeBlocks.length +
    expenses.length +
    dailyVitals.length +
    courses.length +
    deadlines.length +
    gradeSimPresets.length +
    flashcards.length +
    snippets.length +
    skillTracks.length +
    readingLinks.length +
    tutoringClasses.length +
    tutoringSessions.length +
    readyMediaAttachments.length;

  const envelope: VaultBackupEnvelope = {
    magic: VAULT_BACKUP_MAGIC,
    schemaVersion: VAULT_BACKUP_SCHEMA_VERSION,
    exportedAt: Date.now(),
    appVersion:
      typeof __TANAGE_BUILD_ID__ === "string" ? __TANAGE_BUILD_ID__ : "7.0.0",
    payload: {
      tables,
      settings: safeSettings,
    },
  };

  return { envelope, recordCount, pendingBlobsCount };
}

/**
 * Mobile-safe JSON Vault export:
 * 1. Priority #1 (iOS Safari Standalone & Samsung One UI): Native Web Share Sheet with File.
 *    Gracefully swallows AbortError if user dismisses the share sheet.
 * 2. Fallback #2: <a download> with Blob URL revoked after 60_000ms (never same-tick).
 */
export async function exportVaultBackupFile(): Promise<VaultExportResult> {
  const { envelope, recordCount, pendingBlobsCount } =
    await buildVaultBackupEnvelope();
  const dateKey = getTodayDateKeyVN();
  const fileName = `tanage-backup-${dateKey}.json`;
  const jsonContent = JSON.stringify(envelope, null, 2);

  if (typeof File !== "undefined") {
    const file = new File([jsonContent], fileName, {
      type: "application/json",
    });

    if (
      typeof navigator !== "undefined" &&
      typeof navigator.canShare === "function" &&
      typeof navigator.share === "function"
    ) {
      let canShareFiles = false;
      try {
        canShareFiles = navigator.canShare({ files: [file] });
      } catch {
        canShareFiles = false;
      }

      if (canShareFiles) {
        try {
          await navigator.share({
            files: [file],
            title: "Sao lưu Tanage",
          });
          return {
            ok: true,
            method: "native_share",
            fileName,
            recordCount,
            pendingBlobsCount,
          };
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") {
            return {
              ok: true,
              method: "cancelled",
              fileName,
              recordCount,
              pendingBlobsCount,
            };
          }
          // Fall through to anchor download if share failed for non-abort reasons
        }
      }
    }
  }

  const blob = new Blob([jsonContent], { type: "application/json" });
  const blobUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Never revoke in the same tick; iOS Safari & Android Chrome need time to stream the download
  window.setTimeout(() => {
    URL.revokeObjectURL(blobUrl);
  }, 60_000);

  return {
    ok: true,
    method: "download_anchor",
    fileName,
    recordCount,
    pendingBlobsCount,
  };
}

function hasValidStringField(obj: Record<string, unknown>, field: string): boolean {
  return typeof obj[field] === "string" && (obj[field] as string).trim().length > 0;
}

function hasValidNumberField(obj: Record<string, unknown>, field: string): boolean {
  return typeof obj[field] === "number" && Number.isFinite(obj[field] as number);
}

function validateTableRecordShape(
  table: EntityTableName,
  rec: Record<string, unknown>,
  index: number,
): string | null {
  if (!hasValidStringField(rec, "id")) {
    return `Bảng "${table}" dòng #${index + 1} thiếu khóa chính id hợp lệ.`;
  }

  switch (table) {
    case "timeBlocks":
      if (!hasValidStringField(rec, "dateKey") || !hasValidNumberField(rec, "order")) {
        return `Bảng "timeBlocks" dòng #${index + 1} thiếu khóa chỉ mục dateKey hoặc order.`;
      }
      break;
    case "expenses":
      if (
        !hasValidStringField(rec, "dateKey") ||
        !hasValidStringField(rec, "monthKey") ||
        !hasValidNumberField(rec, "createdAt")
      ) {
        return `Bảng "expenses" dòng #${index + 1} thiếu khóa chỉ mục dateKey, monthKey hoặc createdAt.`;
      }
      break;
    case "dailyVitals":
      if (
        !hasValidStringField(rec, "dateKey") ||
        (rec.id !== rec.dateKey && rec.id !== `vitals:${String(rec.dateKey)}`)
      ) {
        return `Bảng "dailyVitals" dòng #${index + 1} yêu cầu id phải trùng khớp với dateKey hoặc "vitals:" + dateKey.`;
      }
      break;
    case "courses":
      if (!hasValidNumberField(rec, "dayOfWeek")) {
        return `Bảng "courses" dòng #${index + 1} thiếu khóa dayOfWeek hợp lệ.`;
      }
      break;
    case "deadlines":
      if (
        !hasValidStringField(rec, "status") ||
        !hasValidStringField(rec, "dueDate") ||
        !hasValidStringField(rec, "courseId")
      ) {
        return `Bảng "deadlines" dòng #${index + 1} thiếu status, dueDate hoặc courseId.`;
      }
      break;
    case "gradeSimPresets":
      if (!hasValidStringField(rec, "courseId")) {
        return `Bảng "gradeSimPresets" dòng #${index + 1} thiếu khóa courseId.`;
      }
      break;
    case "flashcards":
      if (
        !hasValidStringField(rec, "category") ||
        !hasValidNumberField(rec, "nextReviewAt") ||
        !hasValidNumberField(rec, "reviewBox")
      ) {
        return `Bảng "flashcards" dòng #${index + 1} thiếu category, reviewBox hoặc nextReviewAt.`;
      }
      break;
    case "snippets":
      if (!hasValidStringField(rec, "techTag")) {
        return `Bảng "snippets" dòng #${index + 1} thiếu khóa techTag.`;
      }
      break;
    case "skillTracks":
      if (!hasValidStringField(rec, "category")) {
        return `Bảng "skillTracks" dòng #${index + 1} thiếu khóa category.`;
      }
      break;
    case "readingLinks":
      break;
    case "tutoringClasses":
      break;
    case "tutoringSessions":
      if (
        !hasValidStringField(rec, "classId") ||
        !hasValidStringField(rec, "dateKey") ||
        !hasValidStringField(rec, "status")
      ) {
        return `Bảng "tutoringSessions" dòng #${index + 1} thiếu classId, dateKey hoặc status.`;
      }
      break;
    case "mediaAttachments":
      if (
        !hasValidStringField(rec, "parentModule") ||
        !hasValidStringField(rec, "parentEntityId") ||
        !hasValidStringField(rec, "mimeType")
      ) {
        return `Bảng "mediaAttachments" dòng #${index + 1} thiếu parentModule, parentEntityId hoặc mimeType.`;
      }
      break;
  }

  return null;
}

function assertNoForbiddenKeysDeep(value: unknown, depth = 0): void {
  if (depth > 25 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeysDeep(item, depth + 1);
    }
    return;
  }
  const keys = Object.keys(value as Record<string, unknown>);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(
        `Phát hiện khóa không an toàn ("${key}") trong tệp sao lưu — đã hủy khôi phục.`,
      );
    }
    assertNoForbiddenKeysDeep(
      (value as Record<string, unknown>)[key],
      depth + 1,
    );
  }
}

export function validateAndParseVaultBackupJson(
  rawText: string,
): VaultBackupEnvelope {
  // Fast pre-scan before parsing to block prototype pollution attempts even as own JSON keys
  if (/"(__proto__|constructor|prototype)"\s*:/.test(rawText)) {
    throw new Error(
      "Tệp sao lưu chứa khóa cấu trúc bị cấm (__proto__/constructor). Đã từ chối để bảo vệ dữ liệu.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText, (key, value: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) {
        return undefined;
      }
      return value;
    });
  } catch {
    throw new Error("Tệp không phải JSON hợp lệ hoặc đã bị hỏng nội dung.");
  }

  assertNoForbiddenKeysDeep(parsed);

  if (!isPlainObject(parsed)) {
    throw new Error("Cấu trúc tệp sao lưu không hợp lệ.");
  }
  if (parsed.magic !== VAULT_BACKUP_MAGIC) {
    throw new Error(
      "Tệp này không phải bản sao lưu chuẩn của Tanage (thiếu dấu nhận diện TANAGE_VAULT).",
    );
  }
  if (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) {
    throw new Error(
      `Phiên bản lược đồ sao lưu (${String(parsed.schemaVersion)}) không tương thích (chỉ hỗ trợ v1 hoặc v2).`,
    );
  }
  const detectedSchemaVersion: SupportedVaultBackupSchemaVersion =
    parsed.schemaVersion;
  if (!isPlainObject(parsed.payload) || !isPlainObject(parsed.payload.tables)) {
    throw new Error("Thiếu khối dữ liệu bảng payload.tables trong tệp sao lưu.");
  }

  const tablesObj = parsed.payload.tables;
  const normalizedTablesObj: Record<string, unknown> = { ...tablesObj };
  if (
    detectedSchemaVersion === 1 &&
    normalizedTablesObj.mediaAttachments === undefined
  ) {
    normalizedTablesObj.mediaAttachments = [];
  }

  for (const tableName of DOMAIN_TABLE_NAMES) {
    if (
      tableName === "mediaAttachments" &&
      normalizedTablesObj[tableName] === undefined
    ) {
      normalizedTablesObj[tableName] = [];
      continue;
    }
    const rows = normalizedTablesObj[tableName];
    if (!Array.isArray(rows)) {
      throw new Error(
        `Bảng "${tableName}" thiếu hoặc không đúng định dạng danh sách.`,
      );
    }
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainObject(row)) {
        throw new Error(
          `Bảng "${tableName}" dòng #${i + 1} không phải đối tượng hợp lệ.`,
        );
      }
      const shapeErr = validateTableRecordShape(tableName, row, i);
      if (shapeErr) {
        throw new Error(shapeErr);
      }
    }
  }

  const rawSettings = isPlainObject(parsed.payload.settings)
    ? parsed.payload.settings
    : {};
  const safeTheme: ThemePreference =
    rawSettings.theme === "dark" ||
    rawSettings.theme === "light" ||
    rawSettings.theme === "system"
      ? rawSettings.theme
      : readCurrentThemePreference();

  const safeSettings: VaultSafeDisplaySettings = {
    hapticsEnabled:
      typeof rawSettings.hapticsEnabled === "boolean"
        ? rawSettings.hapticsEnabled
        : true,
    gpuSaverMode:
      typeof rawSettings.gpuSaverMode === "boolean"
        ? rawSettings.gpuSaverMode
        : false,
    theme: safeTheme,
  };

  return {
    magic: VAULT_BACKUP_MAGIC,
    schemaVersion: detectedSchemaVersion,
    exportedAt:
      typeof parsed.exportedAt === "number" ? parsed.exportedAt : Date.now(),
    appVersion:
      typeof parsed.appVersion === "string" ? parsed.appVersion : "7.0.0",
    payload: {
      tables: normalizedTablesObj as unknown as VaultTablesPayload,
      settings: safeSettings,
    },
  };
}

type DynamicDomainRecord = SyncRecordMeta & Record<string, unknown>;

/**
 * Atomically validates and restores a JSON Vault backup file (v1 or v2) into TanageDB:
 * - Rejects files > 25MB before reading text into RAM.
 * - Strict schema & anti-Prototype Pollution validation before opening any DB tx.
 * - Aborts active media XHRs & clears `pendingBlobs` + `undoJournal`.
 * - For the 12 core tables: stamps `restoreTs = nowSynced()` on `updatedAt`, enqueues
 *   `DELETE` tombstones for local IDs missing from the backup, replaces rows & enqueues `CREATE`.
 * - For `mediaAttachments`: imports ONLY `status === "ready"` rows (v1 defaults to `[]`),
 *   enqueues `DELETE` for removed ready IDs, and NEVER enqueues `CREATE` into `syncOutbox`.
 */
export async function restoreVaultBackupFile(
  file: File,
  options?: { readonly onApplyTheme?: (theme: ThemePreference) => void },
): Promise<VaultRestoreResult> {
  if (file.size > MAX_VAULT_BACKUP_BYTES) {
    throw new Error(
      "Tệp sao lưu vượt quá giới hạn an toàn 25 MB. Đã chặn trước khi đọc bộ nhớ.",
    );
  }

  const rawText = await file.text();
  const envelope = validateAndParseVaultBackupJson(rawText);
  const restoreTs = nowSynced();
  let restoredCount = 0;

  purgeAllMediaRuntimeCaches();

  const txTables = [
    ...getAllDomainTables(),
    db.pendingBlobs,
    db.syncOutbox,
    db.undoJournal,
    db.appMeta,
  ];

  await db.transaction("rw", txTables, async () => {
    await db.undoJournal.clear();
    await db.pendingBlobs.clear();

    for (const tableName of DOMAIN_TABLE_NAMES) {
      if (tableName === "mediaAttachments") {
        const existingMedia = await db.mediaAttachments.toArray();
        const incomingMediaRaw = (envelope.payload.tables.mediaAttachments ??
          []) as unknown as readonly Record<string, unknown>[];

        const readyIncomingRows: MediaAttachmentRecord[] = [];
        const incomingReadyIds = new Set<string>();

        for (const raw of incomingMediaRaw) {
          if (raw.status !== "ready") continue;
          const deletedAt =
            typeof raw.deletedAt === "number" && Number.isFinite(raw.deletedAt)
              ? raw.deletedAt
              : null;
          if (deletedAt !== null) continue;

          const id = String(raw.id);
          incomingReadyIds.add(id);
          readyIncomingRows.push({
            ...(raw as unknown as MediaAttachmentRecord),
            id,
            status: "ready",
            updatedAt:
              typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
                ? raw.updatedAt
                : restoreTs,
            syncStatus: "synced",
            deletedAt: null,
            hasEverSynced: true,
          });
        }

        for (const oldMedia of existingMedia) {
          if (
            oldMedia.status === "ready" &&
            oldMedia.deletedAt === null &&
            !incomingReadyIds.has(oldMedia.id)
          ) {
            await enqueueOutboxOp({
              entityTable: "mediaAttachments",
              entityId: oldMedia.id,
              operation: "DELETE",
              payload: {
                id: oldMedia.id,
                deletedAt: restoreTs,
                updatedAt: restoreTs,
              },
              baseUpdatedAt: oldMedia.updatedAt,
              baseSnapshot: toPlainPayload(oldMedia),
              changedFields: ["deletedAt"],
              clientTimestamp: restoreTs,
            });
          }
        }

        await db.mediaAttachments.clear();
        if (readyIncomingRows.length > 0) {
          await db.mediaAttachments.bulkPut(readyIncomingRows);
        }
        // Strictly NEVER enqueue `CREATE` for `mediaAttachments` into `syncOutbox`
        restoredCount += readyIncomingRows.length;
        continue;
      }

      const table = db.table<DynamicDomainRecord, string>(tableName);
      const existingRows = await table.toArray();
      const incomingRaw = (envelope.payload.tables[tableName] ??
        []) as unknown as readonly Record<string, unknown>[];

      const incomingIds = new Set<string>();
      const preparedRows: DynamicDomainRecord[] = incomingRaw.map((raw) => {
        const id = String(raw.id);
        incomingIds.add(id);
        return {
          ...raw,
          id,
          updatedAt: restoreTs,
          syncStatus: "pending",
          deletedAt:
            typeof raw.deletedAt === "number" && Number.isFinite(raw.deletedAt)
              ? raw.deletedAt
              : null,
          hasEverSynced: false,
        };
      });

      // Queue DELETE for any pre-existing record removed by this restore snapshot
      for (const oldRow of existingRows) {
        if (!incomingIds.has(oldRow.id)) {
          await enqueueOutboxOp({
            entityTable: tableName,
            entityId: oldRow.id,
            operation: "DELETE",
            payload: {
              id: oldRow.id,
              deletedAt: restoreTs,
              updatedAt: restoreTs,
            },
            baseUpdatedAt: oldRow.updatedAt,
            baseSnapshot: toPlainPayload(oldRow),
            changedFields: ["deletedAt"],
            clientTimestamp: restoreTs,
          });
        }
      }

      await table.clear();
      if (preparedRows.length > 0) {
        await table.bulkPut(preparedRows);
      }

      for (const row of preparedRows) {
        await enqueueOutboxOp({
          entityTable: tableName,
          entityId: row.id,
          operation: "CREATE",
          payload: toPlainPayload(row),
          baseUpdatedAt: null,
          baseSnapshot: null,
          clientTimestamp: restoreTs,
        });
      }

      restoredCount += preparedRows.length;
    }

    await db.appMeta.put({ key: SEEDED_META_KEY, value: restoreTs });
  });

  // Apply strictly safe visual settings (never overwriting PIN / lock / simulatedOffline)
  const { hapticsEnabled, gpuSaverMode, theme } = envelope.payload.settings;
  useDeviceSettingsStore.getState().applySafeBackupDisplaySettings({
    hapticsEnabled,
    gpuSaverMode,
  });
  options?.onApplyTheme?.(theme);

  await tanageQueryClient.invalidateQueries();
  foregroundSyncEngine.scheduleFlush();

  return {
    ok: true,
    recordCount: restoredCount,
    message: `Đã khôi phục nguyên vẹn ${restoredCount} bản ghi (lược đồ v${envelope.schemaVersion}).`,
  };
}
