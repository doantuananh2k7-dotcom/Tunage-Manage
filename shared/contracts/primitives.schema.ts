import { z } from "zod";

/* ============================================================================
 * Domain-Safe Primitives (Pure TypeScript + Zod — Zero DOM / Zero Node deps)
 * ========================================================================== */

function isValidCalendarDateKey(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const EntityIdSchema = z
  .string()
  .trim()
  .min(1, "Mã định danh không được rỗng")
  .max(128, "Mã định danh quá dài");

export const DeviceIdSchema = z
  .string()
  .trim()
  .min(4, "deviceId tối thiểu 4 ký tự")
  .max(64, "deviceId tối đa 64 ký tự");

export const DateKeySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Ngày phải có định dạng YYYY-MM-DD")
  .refine(isValidCalendarDateKey, "Ngày dương lịch không hợp lệ");

export const MonthKeySchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Tháng phải có định dạng YYYY-MM");

export const TimeHmSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Giờ phải có định dạng HH:mm");

export const IsoDateTimeStringSchema = z
  .string()
  .trim()
  .min(10, "Chuỗi thời gian ISO quá ngắn")
  .max(64, "Chuỗi thời gian ISO quá dài")
  .refine(
    (value) => !Number.isNaN(Date.parse(value)),
    "Chuỗi thời gian ISO không hợp lệ",
  );

export const SafeHttpUrlSchema = z
  .string()
  .trim()
  .min(1, "URL không được rỗng")
  .max(2048, "URL quá dài")
  .refine(isSafeHttpUrl, "URL phải sử dụng giao thức http:// hoặc https://");

export const EpochMsSchema = z
  .number()
  .int("Mốc thời gian phải là số nguyên")
  .min(0, "Mốc thời gian không được âm");

export const PositiveEpochMsSchema = z
  .number()
  .int("Mốc thời gian phải là số nguyên")
  .positive("Mốc thời gian phải lớn hơn 0");

export const NonNegativeIntSchema = z
  .number()
  .int("Giá trị phải là số nguyên")
  .min(0, "Giá trị không được âm");

export const NonNegativeMoneySchema = z
  .number()
  .int("Số tiền phải là số nguyên VND")
  .min(0, "Số tiền không được âm")
  .max(10_000_000_000, "Số tiền vượt ngưỡng hợp lệ");

export const ScoreTenSchema = z
  .number()
  .min(0, "Điểm phải từ 0 đến 10")
  .max(10, "Điểm phải từ 0 đến 10");

export const DayOfWeekSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
]);

export const FlashcardReviewBoxSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

export const UnderstandingLevelSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

/* ============================================================================
 * Domain Enumerations & Constants
 * ========================================================================== */

export const PillarTabIdSchema = z.enum([
  "routine",
  "schedule",
  "academics",
  "tutoring",
  "codelab",
]);

export const TimeBlockCategorySchema = z.enum([
  "study",
  "code",
  "tutoring",
  "life",
]);

export const EXPENSE_CATEGORIES = [
  "Ăn uống",
  "Cà phê",
  "Xăng/Xe",
  "Học tập",
  "Sinh hoạt",
] as const;

export const PomodoroStatusSchema = z.enum(["idle", "running", "paused"]);

export const DeadlineKindSchema = z.enum(["assignment", "exam"]);
export const DeadlinePrioritySchema = z.enum(["high", "medium", "low"]);
export const DeadlineStatusSchema = z.enum(["pending", "completed"]);

export const FlashcardStatusSchema = z.enum(["mastered", "review"]);

export const CODE_TECH_TAGS = [
  "TypeScript",
  "React/PWA",
  "SQL/Backend",
  "Rust",
  "DSA",
] as const;

export const CodeTechTagSchema = z.enum(CODE_TECH_TAGS);

export const TutoringSessionModeSchema = z.enum(["Offline", "Online"]);
export const TutoringSessionStatusSchema = z.enum([
  "scheduled",
  "completed",
  "makeup_pending",
]);

/* ============================================================================
 * Sync Record Metadata & Table Name Union
 * ========================================================================== */

export const SyncRecordStatusSchema = z.enum(["synced", "pending", "failed"]);
export const SyncStatusSchema = SyncRecordStatusSchema;

/**
 * Wire-safe sync metadata attached to every domain record.
 * Local-only Dexie flag `hasEverSynced` is strictly optional on the wire.
 */
export const SyncRecordMetaSchema = z.object({
  id: EntityIdSchema,
  updatedAt: EpochMsSchema,
  syncStatus: SyncRecordStatusSchema,
  deletedAt: PositiveEpochMsSchema.nullable(),
  hasEverSynced: z.boolean().optional(),
});

export const DOMAIN_TABLE_NAMES = [
  "timeBlocks",
  "expenses",
  "dailyVitals",
  "courses",
  "deadlines",
  "gradeSimPresets",
  "flashcards",
  "snippets",
  "skillTracks",
  "readingLinks",
  "tutoringClasses",
  "tutoringSessions",
  "mediaAttachments",
] as const;

export const EntityTableNameSchema = z.enum(DOMAIN_TABLE_NAMES);

export const SyncOperationKindSchema = z.enum(["CREATE", "UPDATE", "DELETE"]);

export const SyncOutboxStatusSchema = z.enum([
  "pending",
  "in_flight",
  "failed",
  "quarantined",
  "blocked_by_quarantine",
]);

export const SyncParentRefSchema = z.object({
  table: EntityTableNameSchema,
  id: EntityIdSchema,
});

/* ============================================================================
 * Exported Primitive Types
 * ========================================================================== */

export type EntityId = z.infer<typeof EntityIdSchema>;
export type DeviceId = z.infer<typeof DeviceIdSchema>;
export type DateKey = z.infer<typeof DateKeySchema>;
export type MonthKey = z.infer<typeof MonthKeySchema>;
export type TimeHm = z.infer<typeof TimeHmSchema>;
export type DayOfWeek = z.infer<typeof DayOfWeekSchema>;
export type FlashcardReviewBox = z.infer<typeof FlashcardReviewBoxSchema>;
export type UnderstandingLevel = z.infer<typeof UnderstandingLevelSchema>;
export type PillarTabId = z.infer<typeof PillarTabIdSchema>;
export type TimeBlockCategory = z.infer<typeof TimeBlockCategorySchema>;
export type PomodoroStatus = z.infer<typeof PomodoroStatusSchema>;
export type DeadlineKind = z.infer<typeof DeadlineKindSchema>;
export type DeadlinePriority = z.infer<typeof DeadlinePrioritySchema>;
export type DeadlineStatus = z.infer<typeof DeadlineStatusSchema>;
export type FlashcardStatus = z.infer<typeof FlashcardStatusSchema>;
export type CodeTechTag = z.infer<typeof CodeTechTagSchema>;
export type TutoringSessionMode = z.infer<typeof TutoringSessionModeSchema>;
export type TutoringSessionStatus = z.infer<typeof TutoringSessionStatusSchema>;
export type SyncRecordStatus = z.infer<typeof SyncRecordStatusSchema>;
export type SyncRecordMeta = Readonly<z.infer<typeof SyncRecordMetaSchema>>;
export type EntityTableName = z.infer<typeof EntityTableNameSchema>;
export type SyncOperationKind = z.infer<typeof SyncOperationKindSchema>;
export type SyncOutboxStatus = z.infer<typeof SyncOutboxStatusSchema>;
export type SyncParentRef = Readonly<z.infer<typeof SyncParentRefSchema>>;
