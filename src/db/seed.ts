import { pruneExpiredUndoAndTombstones } from "@/db/journal-ops";
import {
  APP_META_KEYS,
  db,
  getAllDomainTables,
  hydrateSyncRuntimeMeta,
  nowSynced,
  resetStuckUploadingBlobsOnBoot,
} from "@/db/tanage-db";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  DailyVitalsRecord,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  SyncRecordMeta,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import {
  addDaysToDateKey,
  getDayOfWeekFromDateKey,
  getMonthKeyFromDateKey,
  getTodayDateKeyVN,
} from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import {
  DEFAULT_DEMO_PIN_HASH,
  DEFAULT_DEMO_PIN_SALT,
  hashPinWithSalt,
} from "@/lib/sha256";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import type { DeviceSettingsData } from "@/stores/device-settings-store";
import type {
  AcademicSubtask,
  CodeTechTag,
  DayOfWeek,
  FlashcardReviewBox,
  LessonLogEntry,
  TimeBlockCategory,
  TuitionPaymentRecord,
  TutoringRecurringSlot,
  TutoringSessionMode,
  TutoringSessionStatus,
  UnderstandingLevel,
} from "@/types/domain";

export const LEGACY_V2_STORE_KEY = "tanage:v2:store";
export const SEEDED_META_KEY = APP_META_KEYS.SEEDED;
export const SYNC_CURSOR_META_KEY = APP_META_KEYS.LAST_SERVER_CURSOR;
export const DEFAULT_DAILY_BUDGET = 150_000;
export const DEFAULT_MONTHLY_BUDGET = 3_500_000;

export interface SeedDataset {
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
}

export interface VaultBootstrapResult {
  readonly status: "ready";
  readonly source:
    | "existing"
    | "migrated_v2"
    | "fresh_seed"
    | "empty_unauthenticated";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : fallback;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asFiniteNumber(
  value: unknown,
  fallback: number,
  min?: number,
  max?: number,
): number {
  const num = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const low = min !== undefined ? Math.max(min, num) : num;
  return max !== undefined ? Math.min(max, low) : low;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asValidDateKey(value: unknown, fallback: string): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return fallback;
}

function asValidHm(value: unknown, fallback: string): string {
  if (typeof value === "string" && /^\d{2}:\d{2}$/.test(value)) {
    return value;
  }
  return fallback;
}

function createMeta(id: string, nowMs: number): SyncRecordMeta {
  return {
    id,
    updatedAt: nowMs,
    syncStatus: "synced",
    deletedAt: null,
    hasEverSynced: false,
  };
}

export function createDefaultDailyVitalsRecord(
  dateKey: string,
  nowMs = Date.now(),
): DailyVitalsRecord {
  return {
    ...createMeta(dateKey, nowMs),
    dateKey,
    waterMl: 0,
    sleepHours: 7,
    workoutDone: false,
    focusMinutes: 0,
    streakDays: 0,
    dailyBudget: DEFAULT_DAILY_BUDGET,
    monthlyBudget: DEFAULT_MONTHLY_BUDGET,
  };
}

const VALID_TIME_BLOCK_CATEGORIES = new Set<TimeBlockCategory>([
  "study",
  "code",
  "tutoring",
  "life",
]);

const VALID_TECH_TAGS = new Set<CodeTechTag>([
  "TypeScript",
  "React/PWA",
  "SQL/Backend",
  "Rust",
  "DSA",
]);

const VALID_SESSION_MODES = new Set<TutoringSessionMode>(["Offline", "Online"]);
const VALID_SESSION_STATUSES = new Set<TutoringSessionStatus>([
  "scheduled",
  "completed",
  "makeup_pending",
]);

/**
 * Normalizes any raw Layer 2 localStorage record into a strict W3C-safe Layer 3 Dexie record,
 * guaranteeing every compound index key is a valid non-null string or finite number.
 */
export function normalizeV2RecordToV3(
  rawState: Record<string, unknown>,
  nowMs = Date.now(),
): {
  readonly dataset: SeedDataset;
  readonly migratedSettings: Partial<DeviceSettingsData>;
} {
  const today = getTodayDateKeyVN(new Date(nowMs));
  const todayDow = getDayOfWeekFromDateKey(today);

  const rawTimeBlocks = Array.isArray(rawState.timeBlocks)
    ? rawState.timeBlocks
    : [];
  const timeBlocks: TimeBlockRecord[] = [];
  rawTimeBlocks.forEach((item, idx) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("tb"));
    const dateKey = asValidDateKey(item.dateKey, today);
    const cat =
      typeof item.category === "string" &&
      VALID_TIME_BLOCK_CATEGORIES.has(item.category as TimeBlockCategory)
        ? (item.category as TimeBlockCategory)
        : "study";
    timeBlocks.push({
      ...createMeta(id, nowMs),
      dateKey,
      order: asFiniteNumber(item.order, idx, 0),
      startTimeHm: asValidHm(item.startTimeHm, "08:00"),
      durationMin: asFiniteNumber(item.durationMin, 60, 15, 480),
      title: asNonEmptyString(item.title, "Khung giờ tập trung"),
      category: cat,
      completed: asBoolean(item.completed, false),
      note: typeof item.note === "string" && item.note.trim() ? item.note : undefined,
    });
  });

  const rawExpenses = Array.isArray(rawState.expenses) ? rawState.expenses : [];
  const expenses: ExpenseRecord[] = [];
  rawExpenses.forEach((item, idx) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("exp"));
    const dateKey = asValidDateKey(item.dateKey, today);
    const monthKey =
      typeof item.monthKey === "string" && /^\d{4}-\d{2}$/.test(item.monthKey)
        ? item.monthKey
        : getMonthKeyFromDateKey(dateKey);
    expenses.push({
      ...createMeta(id, nowMs),
      dateKey,
      monthKey,
      amount: Math.round(asFiniteNumber(item.amount, 0, 0)),
      category: asNonEmptyString(item.category, "Sinh hoạt"),
      note: asString(item.note, "Chi tiêu nhanh"),
      createdAt: asFiniteNumber(item.createdAt, nowMs - idx * 1000, 0),
    });
  });

  const dailyVitals: DailyVitalsRecord[] = [];
  const rawVitalsMap = isPlainRecord(rawState.vitalsByDate)
    ? rawState.vitalsByDate
    : {};
  for (const [mapKey, val] of Object.entries(rawVitalsMap)) {
    if (!isPlainRecord(val)) continue;
    const dateKey = asValidDateKey(val.dateKey ?? mapKey, today);
    dailyVitals.push({
      ...createMeta(dateKey, nowMs),
      dateKey,
      waterMl: Math.round(asFiniteNumber(val.waterMl, 1_250, 0, 10_000)),
      sleepHours: asFiniteNumber(val.sleepHours, 7, 0, 24),
      workoutDone: asBoolean(val.workoutDone, false),
      focusMinutes: Math.round(asFiniteNumber(val.focusMinutes, 0, 0)),
      streakDays: Math.round(asFiniteNumber(val.streakDays, 0, 0)),
      dailyBudget: Math.round(
        asFiniteNumber(val.dailyBudget, DEFAULT_DAILY_BUDGET, 0),
      ),
      monthlyBudget: Math.round(
        asFiniteNumber(val.monthlyBudget, DEFAULT_MONTHLY_BUDGET, 0),
      ),
    });
  }
  if (!dailyVitals.some((v) => v.dateKey === today)) {
    dailyVitals.push(createDefaultDailyVitalsRecord(today, nowMs));
  }

  const rawCourses = Array.isArray(rawState.courses) ? rawState.courses : [];
  const courses: CourseScheduleRecord[] = [];
  rawCourses.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("crs"));
    const dow = Math.round(asFiniteNumber(item.dayOfWeek, todayDow, 1, 7)) as DayOfWeek;
    courses.push({
      ...createMeta(id, nowMs),
      code: asNonEmptyString(item.code, "MH001"),
      name: asNonEmptyString(item.name, "Môn học"),
      dayOfWeek: dow,
      startTimeHm: asValidHm(item.startTimeHm, "08:00"),
      endTimeHm: asValidHm(item.endTimeHm, "10:00"),
      periodLabel: asString(item.periodLabel, "Tiết 1–3"),
      room: asString(item.room, "A1-101"),
      lecturer: asString(item.lecturer, "Giảng viên"),
      bringNote: asString(item.bringNote, ""),
      credits: Math.round(asFiniteNumber(item.credits, 3, 1, 10)),
      syllabusNote: asString(item.syllabusNote, ""),
      attendedCount: Math.round(asFiniteNumber(item.attendedCount, 0, 0)),
      lastCheckInDateKey:
        typeof item.lastCheckInDateKey === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(item.lastCheckInDateKey)
          ? item.lastCheckInDateKey
          : null,
      absentCount: Math.round(asFiniteNumber(item.absentCount, 0, 0)),
      maxAllowedAbsences: Math.round(
        asFiniteNumber(item.maxAllowedAbsences, 3, 1, 20),
      ),
    });
  });

  const rawDeadlines = Array.isArray(rawState.deadlines)
    ? rawState.deadlines
    : [];
  const deadlines: AcademicDeadlineRecord[] = [];
  rawDeadlines.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("dl"));
    const subtasks: AcademicSubtask[] = Array.isArray(item.subtasks)
      ? item.subtasks
          .filter(isPlainRecord)
          .map((st) => ({
            id: asNonEmptyString(st.id, createSafeId("st")),
            title: asNonEmptyString(st.title, "Đầu việc con"),
            done: asBoolean(st.done, false),
          }))
      : [];
    const status = item.status === "completed" ? "completed" : "pending";
    const priority =
      item.priority === "high" ||
      item.priority === "medium" ||
      item.priority === "low"
        ? item.priority
        : "medium";
    deadlines.push({
      ...createMeta(id, nowMs),
      kind: item.kind === "exam" ? "exam" : "assignment",
      courseId: asNonEmptyString(item.courseId, "crs-general"),
      courseName: asNonEmptyString(item.courseName, "Học vụ"),
      title: asNonEmptyString(item.title, "Deadline học phần"),
      dueDate: asNonEmptyString(item.dueDate, `${today}T23:59:00+07:00`),
      priority,
      status,
      subtasks,
    });
  });

  const rawPresets = Array.isArray(rawState.gradePresets)
    ? rawState.gradePresets
    : [];
  const gradeSimPresets: GradeSimPresetRecord[] = [];
  rawPresets.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const courseId = asNonEmptyString(item.courseId, createSafeId("crs"));
    const id = asNonEmptyString(item.id, courseId);
    const wCc = Math.round(asFiniteNumber(item.weightAttendance, 20, 0, 80));
    const wGk = Math.round(
      asFiniteNumber(item.weightMidterm, 30, 0, Math.max(0, 90 - wCc)),
    );
    const wCk = Math.max(10, 100 - wCc - wGk);
    gradeSimPresets.push({
      ...createMeta(id, nowMs),
      courseId,
      courseName: asNonEmptyString(item.courseName, "Học phần"),
      credits: Math.round(asFiniteNumber(item.credits, 3, 1, 10)),
      weightAttendance: wCc,
      weightMidterm: wGk,
      weightFinal: wCk,
      scoreAttendance: asFiniteNumber(item.scoreAttendance, 8.0, 0, 10),
      scoreMidterm: asFiniteNumber(item.scoreMidterm, 7.5, 0, 10),
      scoreFinalMock: asFiniteNumber(item.scoreFinalMock, 8.0, 0, 10),
    });
  });

  const rawFlashcards = Array.isArray(rawState.flashcards)
    ? rawState.flashcards
    : [];
  const flashcards: FlashcardRecord[] = [];
  rawFlashcards.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("fc"));
    const box = Math.round(
      asFiniteNumber(item.reviewBox, 1, 1, 5),
    ) as FlashcardReviewBox;
    flashcards.push({
      ...createMeta(id, nowMs),
      category: asNonEmptyString(item.category, "TypeScript"),
      frontQuestion: asNonEmptyString(item.frontQuestion, "Câu hỏi ôn tập"),
      backAnswer: asString(item.backAnswer, ""),
      codeSnippet: asString(item.codeSnippet, ""),
      status: item.status === "mastered" ? "mastered" : "review",
      reviewBox: box,
      nextReviewAt: asFiniteNumber(item.nextReviewAt, nowMs, 0),
    });
  });

  const rawSnippets = Array.isArray(rawState.snippets) ? rawState.snippets : [];
  const snippets: SnippetBugRecord[] = [];
  rawSnippets.forEach((item, idx) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("sn"));
    const tag =
      typeof item.techTag === "string" &&
      VALID_TECH_TAGS.has(item.techTag as CodeTechTag)
        ? (item.techTag as CodeTechTag)
        : "TypeScript";
    snippets.push({
      ...createMeta(id, nowMs),
      techTag: tag,
      title: asNonEmptyString(item.title, "Ghi chú kỹ thuật"),
      resolution: asString(item.resolution, ""),
      code: asString(item.code, ""),
      starred: asBoolean(item.starred, false),
      createdAt: asFiniteNumber(item.createdAt, nowMs - idx * 1000, 0),
    });
  });

  const rawSkillTracks = Array.isArray(rawState.skillTracks)
    ? rawState.skillTracks
    : [];
  const skillTracks: SkillTrackRecord[] = [];
  rawSkillTracks.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("sk"));
    const totalUnits = Math.round(asFiniteNumber(item.totalUnits, 10, 1));
    const doneUnits = Math.round(
      asFiniteNumber(item.doneUnits, 0, 0, totalUnits),
    );
    skillTracks.push({
      ...createMeta(id, nowMs),
      title: asNonEmptyString(item.title, "Lộ trình kỹ năng"),
      category: asNonEmptyString(item.category, "Engineering"),
      doneUnits,
      totalUnits,
    });
  });

  const rawReadingLinks = Array.isArray(rawState.readingLinks)
    ? rawState.readingLinks
    : [];
  const readingLinks: ReadingLinkRecord[] = [];
  rawReadingLinks.forEach((item, idx) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("rd"));
    readingLinks.push({
      ...createMeta(id, nowMs),
      title: asNonEmptyString(item.title, "Tài liệu tham khảo"),
      source: asNonEmptyString(item.source, "web"),
      url: asNonEmptyString(item.url, "https://developer.mozilla.org"),
      read: asBoolean(item.read, false),
      createdAt: asFiniteNumber(item.createdAt, nowMs - idx * 1000, 0),
    });
  });

  const rawClasses = Array.isArray(rawState.tutoringClasses)
    ? rawState.tutoringClasses
    : [];
  const tutoringClasses: TutoringClassRecord[] = [];
  rawClasses.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("cls"));
    const collectedByMonth: Record<string, number> = {};
    if (isPlainRecord(item.collectedByMonth)) {
      for (const [k, v] of Object.entries(item.collectedByMonth)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          collectedByMonth[k] = Math.max(0, Math.round(v));
        }
      }
    }
    const paymentHistory: TuitionPaymentRecord[] = Array.isArray(
      item.paymentHistory,
    )
      ? item.paymentHistory
          .filter(isPlainRecord)
          .map((p) => ({
            id: asNonEmptyString(p.id, createSafeId("pay")),
            paidAt: asFiniteNumber(p.paidAt, nowMs, 0),
            monthKey: asNonEmptyString(
              p.monthKey,
              getMonthKeyFromDateKey(today),
            ),
            amount: Math.round(asFiniteNumber(p.amount, 0, 0)),
            sessionsCovered: Math.round(asFiniteNumber(p.sessionsCovered, 0, 0)),
            cycleEpoch: Math.round(asFiniteNumber(p.cycleEpoch, 0, 0)),
            note: asString(p.note, ""),
          }))
      : [];
    const lessonLogs: LessonLogEntry[] = Array.isArray(item.lessonLogs)
      ? item.lessonLogs
          .filter(isPlainRecord)
          .map((l) => ({
            id: asNonEmptyString(l.id, createSafeId("log")),
            dateKey: asValidDateKey(l.dateKey, today),
            topic: asNonEmptyString(l.topic, "Nội dung buổi học"),
            understanding: Math.round(
              asFiniteNumber(l.understanding, 4, 1, 5),
            ) as UnderstandingLevel,
            homework: asString(l.homework, ""),
            createdAt: asFiniteNumber(l.createdAt, nowMs, 0),
          }))
      : [];

    tutoringClasses.push({
      ...createMeta(id, nowMs),
      studentName: asNonEmptyString(item.studentName, "Học viên"),
      subject: asNonEmptyString(item.subject, "Môn học"),
      phone: asString(item.phone, ""),
      feePerSession: Math.round(asFiniteNumber(item.feePerSession, 250_000, 0)),
      cycleLength: Math.round(asFiniteNumber(item.cycleLength, 8, 1, 30)),
      taughtInCycle: Math.round(asFiniteNumber(item.taughtInCycle, 0, 0)),
      unpaidAmount: Math.round(asFiniteNumber(item.unpaidAmount, 0, 0)),
      collectedByMonth,
      cycleEpoch: Math.round(asFiniteNumber(item.cycleEpoch, 0, 0)),
      paymentHistory,
      lessonLogs,
      understanding: Math.round(
        asFiniteNumber(item.understanding, 4, 1, 5),
      ) as UnderstandingLevel,
      nextHomework: asString(item.nextHomework, ""),
      recurringSlots: Array.isArray(item.recurringSlots)
        ? item.recurringSlots
            .filter(isPlainRecord)
            .map<TutoringRecurringSlot>((slot) => ({
              dayOfWeek: Math.round(
                asFiniteNumber(slot.dayOfWeek, todayDow, 1, 7),
              ) as DayOfWeek,
              startTimeHm: asValidHm(slot.startTimeHm, "18:30"),
              durationMin: Math.round(
                asFiniteNumber(slot.durationMin, 90, 30, 240),
              ),
              mode:
                typeof slot.mode === "string" &&
                VALID_SESSION_MODES.has(slot.mode as TutoringSessionMode)
                  ? (slot.mode as TutoringSessionMode)
                  : "Offline",
            }))
        : [],
    });
  });

  const rawSessions = Array.isArray(rawState.tutoringSessions)
    ? rawState.tutoringSessions
    : [];
  const tutoringSessions: TutoringSessionRecord[] = [];
  rawSessions.forEach((item) => {
    if (!isPlainRecord(item)) return;
    const id = asNonEmptyString(item.id, createSafeId("ses"));
    const mode =
      typeof item.mode === "string" &&
      VALID_SESSION_MODES.has(item.mode as TutoringSessionMode)
        ? (item.mode as TutoringSessionMode)
        : "Offline";
    const status =
      typeof item.status === "string" &&
      VALID_SESSION_STATUSES.has(item.status as TutoringSessionStatus)
        ? (item.status as TutoringSessionStatus)
        : "scheduled";
    tutoringSessions.push({
      ...createMeta(id, nowMs),
      classId: asNonEmptyString(item.classId, "cls-1"),
      dateKey: asValidDateKey(item.dateKey, today),
      startTimeHm: asValidHm(item.startTimeHm, "18:30"),
      durationMin: Math.round(asFiniteNumber(item.durationMin, 90, 30, 240)),
      mode,
      status,
      makeupDateTimeLabel:
        typeof item.makeupDateTimeLabel === "string"
          ? item.makeupDateTimeLabel
          : null,
      rescheduledFromDateKey:
        typeof item.rescheduledFromDateKey === "string"
          ? item.rescheduledFromDateKey
          : null,
      topic: asNonEmptyString(item.topic, "Nội dung buổi dạy"),
      sessionNote: asString(item.sessionNote, ""),
    });
  });

  // Migrate device & PIN security settings (hashing any legacy plaintext pinCode safely)
  const rawSettings = isPlainRecord(rawState.settings) ? rawState.settings : {};
  let pinSalt =
    typeof rawSettings.pinSalt === "string" && rawSettings.pinSalt.length > 0
      ? rawSettings.pinSalt
      : DEFAULT_DEMO_PIN_SALT;
  let pinSha256Hex =
    typeof rawSettings.pinSha256Hex === "string" &&
    rawSettings.pinSha256Hex.length === 64
      ? rawSettings.pinSha256Hex
      : DEFAULT_DEMO_PIN_HASH;
  let isDefaultDemoPin = asBoolean(rawSettings.isDefaultDemoPin, true);

  // If an even older snapshot ever held plaintext pinCode, hash it and discard plaintext
  if (
    typeof rawSettings.pinCode === "string" &&
    /^\d{6}$/.test(rawSettings.pinCode)
  ) {
    pinSalt = createSafeId("salt");
    pinSha256Hex = hashPinWithSalt(rawSettings.pinCode, pinSalt);
    isDefaultDemoPin = rawSettings.pinCode === "261226";
  }

  let legacyIsLocked = false;
  let legacyLockoutUntil = 0;
  let legacyFailedCount = 0;
  if (typeof window !== "undefined") {
    try {
      legacyIsLocked =
        window.localStorage.getItem("tanage:v2:is-locked") === "true";
      const parsedLockout = Number.parseInt(
        window.localStorage.getItem("tanage:v2:lockout-until") ?? "0",
        10,
      );
      if (Number.isFinite(parsedLockout) && parsedLockout > 0) {
        legacyLockoutUntil = parsedLockout;
      }
      const parsedFails = Number.parseInt(
        window.localStorage.getItem("tanage:v2:pin-failed-count") ?? "0",
        10,
      );
      if (Number.isFinite(parsedFails) && parsedFails > 0) {
        legacyFailedCount = parsedFails;
      }
    } catch {
      // Ignore storage read restrictions
    }
  }

  const migratedSettings: Partial<DeviceSettingsData> = {
    hapticsEnabled: asBoolean(rawSettings.hapticsEnabled, true),
    gpuSaverMode: asBoolean(rawSettings.gpuSaverMode, false),
    showSkeletonPreview: asBoolean(rawSettings.showSkeletonPreview, false),
    isLocked: legacyIsLocked,
    lockoutUntilEpochMs: legacyLockoutUntil,
    failedPinAttempts: legacyFailedCount,
    pinSalt,
    pinSha256Hex,
    isDefaultDemoPin,
  };

  return {
    dataset: {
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
    },
    migratedSettings,
  };
}

/**
 * Generates the rich Vietnamese university student & private tutor seed dataset
 * with full W3C-safe SyncRecordMeta across all 12 tables.
 */
export function createFreshSeedDataset(now = new Date()): SeedDataset {
  const today = getTodayDateKeyVN(now);
  const tomorrow = addDaysToDateKey(today, 1);
  const yesterday = addDaysToDateKey(today, -1);
  const currentMonth = getMonthKeyFromDateKey(today);
  const todayDow = getDayOfWeekFromDateKey(today);
  const nextDow = (((todayDow % 7) + 1) as DayOfWeek);
  const altDow1 = ((((todayDow + 1) % 7) + 1) as DayOfWeek);
  const altDow2 = ((((todayDow + 2) % 7) + 1) as DayOfWeek);
  const nowMs = now.getTime();

  const timeBlocks: TimeBlockRecord[] = [
    {
      ...createMeta("tb-1", nowMs),
      dateKey: today,
      order: 0,
      startTimeHm: "07:00",
      durationMin: 45,
      title: "Khởi động sáng, uống nước & đọc lướt lịch dạy",
      category: "life",
      completed: true,
    },
    {
      ...createMeta("tb-2", nowMs),
      dateKey: today,
      order: 1,
      startTimeHm: "08:00",
      durationMin: 150,
      title: "Lên giảng đường: Kiến trúc Phần mềm & Hệ phân tán",
      category: "study",
      completed: false,
    },
    {
      ...createMeta("tb-3", nowMs),
      dateKey: today,
      order: 2,
      startTimeHm: "14:00",
      durationMin: 120,
      title: "Tự học & làm bài tập nhóm tại thư viện",
      category: "study",
      completed: false,
      note: "Hoàn thành phần thiết kế giao diện và viết báo cáo chương 2.",
    },
    {
      ...createMeta("tb-4", nowMs),
      dateKey: today,
      order: 3,
      startTimeHm: "18:30",
      durationMin: 90,
      title: "Chuẩn bị bài giảng & tài liệu trước ca dạy tối",
      category: "tutoring",
      completed: false,
    },
    {
      ...createMeta("tb-5", nowMs),
      dateKey: today,
      order: 4,
      startTimeHm: "21:15",
      durationMin: 45,
      title: "Tổng kết chi tiêu trong ngày & xem lịch ngày mai",
      category: "life",
      completed: false,
    },
    {
      ...createMeta("tb-6", nowMs),
      dateKey: tomorrow,
      order: 0,
      startTimeHm: "09:00",
      durationMin: 120,
      title: "Lab Cơ sở dữ liệu nâng cao — Indexing & WAL",
      category: "study",
      completed: false,
    },
    {
      ...createMeta("tb-7", nowMs),
      dateKey: tomorrow,
      order: 1,
      startTimeHm: "19:00",
      durationMin: 90,
      title: "Ca dạy Python/Tin học — Gia Hân (Đệ quy & Quy hoạch động)",
      category: "tutoring",
      completed: false,
    },
  ];

  const expenses: ExpenseRecord[] = [
    {
      ...createMeta("exp-1", nowMs),
      dateKey: today,
      monthKey: currentMonth,
      amount: 35_000,
      category: "Ăn uống",
      note: "Cơm tấm sườn trứng cổng sau trường",
      createdAt: nowMs - 14_400_000,
    },
    {
      ...createMeta("exp-2", nowMs),
      dateKey: today,
      monthKey: currentMonth,
      amount: 25_000,
      category: "Cà phê",
      note: "Cà phê sữa đá mang vào thư viện",
      createdAt: nowMs - 10_800_000,
    },
    {
      ...createMeta("exp-3", nowMs),
      dateKey: yesterday,
      monthKey: getMonthKeyFromDateKey(yesterday),
      amount: 70_000,
      category: "Xăng/Xe",
      note: "Đổ xăng đầy bình chạy ca dạy quận 3",
      createdAt: nowMs - 86_400_000,
    },
    {
      ...createMeta("exp-4", nowMs),
      dateKey: yesterday,
      monthKey: getMonthKeyFromDateKey(yesterday),
      amount: 45_000,
      category: "Học tập",
      note: "In đề ôn thi giữa kỳ cho học viên lớp 12",
      createdAt: nowMs - 82_000_000,
    },
  ];

  const dailyVitals: DailyVitalsRecord[] = [
    {
      ...createDefaultDailyVitalsRecord(today, nowMs),
      waterMl: 1_250,
      sleepHours: 7.5,
      focusMinutes: 50,
      streakDays: 6,
    },
  ];

  const courses: CourseScheduleRecord[] = [
    {
      ...createMeta("crs-1", nowMs),
      code: "SE346",
      name: "Kiến trúc Phần mềm & Mobile Web",
      dayOfWeek: todayDow,
      startTimeHm: "08:00",
      endTimeHm: "10:30",
      periodLabel: "Tiết 1–3",
      room: "B4-302",
      lecturer: "TS. Nguyễn Hoàng Nam",
      bringNote: "Mang Laptop + sạc GaN + bản vẽ sơ đồ C4",
      credits: 4,
      syllabusNote:
        "Trọng tâm: PWA Offline-first, Service Worker lifecycle, phân tách State Engine và Touch Arbiter.",
      attendedCount: 7,
      lastCheckInDateKey: null,
      absentCount: 2,
      maxAllowedAbsences: 3,
    },
    {
      ...createMeta("crs-2", nowMs),
      code: "CS312",
      name: "Cơ sở Dữ liệu Nâng cao",
      dayOfWeek: todayDow,
      startTimeHm: "13:00",
      endTimeHm: "15:15",
      periodLabel: "Tiết 6–8",
      room: "C2-108",
      lecturer: "ThS. Trần Minh Thư",
      bringNote: "Cài sẵn PostgreSQL 16 & tài liệu B-Tree Index",
      credits: 3,
      syllabusNote:
        "Bài lab tuần này: EXPLAIN ANALYZE, Composite Index, MVCC và chiến lược phân vùng bảng.",
      attendedCount: 8,
      lastCheckInDateKey: null,
      absentCount: 1,
      maxAllowedAbsences: 3,
    },
    {
      ...createMeta("crs-3", nowMs),
      code: "NT209",
      name: "Lập trình Hệ thống & Mạng",
      dayOfWeek: nextDow,
      startTimeHm: "07:30",
      endTimeHm: "10:00",
      periodLabel: "Tiết 1–3",
      room: "A1-405",
      lecturer: "PGS.TS. Lê Quốc Bảo",
      bringNote: "Mang USB Linux Live hoặc WSL2 đã cấu hình Rust/C",
      credits: 4,
      syllabusNote:
        "Async I/O, epoll/kqueue, TCP framing và bảo mật TLS nội bộ trên mạng LAN.",
      attendedCount: 6,
      lastCheckInDateKey: null,
      absentCount: 0,
      maxAllowedAbsences: 3,
    },
    {
      ...createMeta("crs-4", nowMs),
      code: "MA204",
      name: "Xác suất Thống kê Ứng dụng",
      dayOfWeek: altDow1,
      startTimeHm: "09:45",
      endTimeHm: "11:45",
      periodLabel: "Tiết 4–5",
      room: "B1-201",
      lecturer: "TS. Phạm Ngọc Lan",
      bringNote: "Máy tính Casio fx-580VNX + Bảng tra phân phối chuẩn",
      credits: 3,
      syllabusNote:
        "Kiểm định giả thuyết, khoảng tin cậy và hồi quy tuyến tính đa biến.",
      attendedCount: 5,
      lastCheckInDateKey: null,
      absentCount: 2,
      maxAllowedAbsences: 3,
    },
    {
      ...createMeta("crs-5", nowMs),
      code: "CS221",
      name: "Phân tích & Thiết kế Thuật toán",
      dayOfWeek: altDow2,
      startTimeHm: "14:00",
      endTimeHm: "16:30",
      periodLabel: "Tiết 7–9",
      room: "B4-205",
      lecturer: "TS. Võ Thành Công",
      bringNote: "Giấy nháp chứng minh độ phức tạp + Laptop chạy bench",
      credits: 3,
      syllabusNote:
        "Quy hoạch động trạng thái, đồ thị dòng cực đại (Dinic) và nhánh cận.",
      attendedCount: 9,
      lastCheckInDateKey: null,
      absentCount: 0,
      maxAllowedAbsences: 3,
    },
  ];

  const deadlines: AcademicDeadlineRecord[] = [
    {
      ...createMeta("dl-1", nowMs),
      kind: "exam",
      courseId: "crs-1",
      courseName: "Kiến trúc Phần mềm",
      title: "Thi Giữa kỳ — Thiết kế Hệ thống PWA",
      dueDate: `${addDaysToDateKey(today, 3)}T08:00:00+07:00`,
      priority: "high",
      status: "pending",
      subtasks: [
        { id: "st-1", title: "Tổng hợp sơ đồ vòng đời Service Worker", done: true },
        {
          id: "st-2",
          title: "Ôn lại bài toán đồng bộ Offline & Undo Ledger",
          done: false,
        },
      ],
    },
    {
      ...createMeta("dl-2", nowMs),
      kind: "exam",
      courseId: "crs-2",
      courseName: "CSDL Nâng cao",
      title: "Thi Thực hành — Tối ưu Query PostgreSQL",
      dueDate: `${addDaysToDateKey(today, 9)}T13:30:00+07:00`,
      priority: "high",
      status: "pending",
      subtasks: [
        {
          id: "st-3",
          title: "Thực hành Index Scan vs Bitmap Heap Scan",
          done: false,
        },
      ],
    },
    {
      ...createMeta("dl-3", nowMs),
      kind: "assignment",
      courseId: "crs-1",
      courseName: "Kiến trúc Phần mềm",
      title: "Đồ án Nhóm: Prototype AppShell & Touch Primitives",
      dueDate: `${addDaysToDateKey(today, 2)}T23:59:00+07:00`,
      priority: "high",
      status: "pending",
      subtasks: [
        { id: "st-4", title: "Hoàn thiện Drawer Base UI 3 nấc dừng", done: true },
        { id: "st-5", title: "Kiểm định iOS Safari VisualViewport", done: true },
        {
          id: "st-6",
          title: "Viết báo cáo kiến trúc & quay demo trên điện thoại",
          done: false,
        },
      ],
    },
    {
      ...createMeta("dl-4", nowMs),
      kind: "assignment",
      courseId: "crs-5",
      courseName: "Thuật toán",
      title: "Lab 04 — Quy hoạch động trên cây (Tree DP)",
      dueDate: `${addDaysToDateKey(today, 5)}T22:00:00+07:00`,
      priority: "medium",
      status: "pending",
      subtasks: [
        {
          id: "st-7",
          title: "Cài đặt Rerooting DP cho đường kính cây",
          done: true,
        },
        {
          id: "st-8",
          title: "Chạy stress-test 1000 test ngẫu nhiên",
          done: false,
        },
      ],
    },
  ];

  const gradeSimPresets: GradeSimPresetRecord[] = [
    {
      ...createMeta("crs-1", nowMs),
      courseId: "crs-1",
      courseName: "Kiến trúc Phần mềm & Mobile Web",
      credits: 4,
      weightAttendance: 20,
      weightMidterm: 30,
      weightFinal: 50,
      scoreAttendance: 9.0,
      scoreMidterm: 8.2,
      scoreFinalMock: 8.5,
    },
    {
      ...createMeta("crs-2", nowMs),
      courseId: "crs-2",
      courseName: "Cơ sở Dữ liệu Nâng cao",
      credits: 3,
      weightAttendance: 15,
      weightMidterm: 35,
      weightFinal: 50,
      scoreAttendance: 8.5,
      scoreMidterm: 7.5,
      scoreFinalMock: 8.0,
    },
    {
      ...createMeta("crs-3", nowMs),
      courseId: "crs-3",
      courseName: "Lập trình Hệ thống & Mạng",
      credits: 4,
      weightAttendance: 20,
      weightMidterm: 20,
      weightFinal: 60,
      scoreAttendance: 9.5,
      scoreMidterm: 8.0,
      scoreFinalMock: 8.2,
    },
    {
      ...createMeta("crs-4", nowMs),
      courseId: "crs-4",
      courseName: "Xác suất Thống kê Ứng dụng",
      credits: 3,
      weightAttendance: 10,
      weightMidterm: 30,
      weightFinal: 60,
      scoreAttendance: 7.5,
      scoreMidterm: 6.8,
      scoreFinalMock: 7.5,
    },
  ];

  const tutoringClasses: TutoringClassRecord[] = [
    {
      ...createMeta("cls-1", nowMs),
      studentName: "Nguyễn Minh Khôi",
      subject: "Toán 12 — Luyện thi ĐGNL",
      phone: "0912 345 678",
      feePerSession: 250_000,
      cycleLength: 8,
      taughtInCycle: 7,
      unpaidAmount: 1_750_000,
      collectedByMonth: {
        [currentMonth]: 2_000_000,
      },
      cycleEpoch: 2,
      paymentHistory: [
        {
          id: "pay-1",
          paidAt: nowMs - 14 * 86_400_000,
          monthKey: currentMonth,
          amount: 2_000_000,
          sessionsCovered: 8,
          cycleEpoch: 1,
          note: "Chuyển khoản phụ huynh chị Thảo (Chu kỳ 1)",
        },
      ],
      lessonLogs: [
        {
          id: "log-1",
          dateKey: addDaysToDateKey(today, -2),
          topic: "Tương giao đồ thị & tham số m",
          understanding: 4,
          homework: "Làm trọn đề số 04 phần trắc nghiệm đúng/sai (20 câu)",
          createdAt: nowMs - 2 * 86_400_000,
        },
      ],
      understanding: 4,
      nextHomework: "Hoàn thành 15 bài cực trị hàm hợp + ôn công thức logarit",
      recurringSlots: [
        {
          dayOfWeek: todayDow,
          startTimeHm: "18:30",
          durationMin: 90,
          mode: "Offline",
        },
      ],
    },
    {
      ...createMeta("cls-2", nowMs),
      studentName: "Trần Gia Hân",
      subject: "Tin học / Python Chuyên",
      phone: "0987 654 321",
      feePerSession: 300_000,
      cycleLength: 4,
      taughtInCycle: 4,
      unpaidAmount: 1_200_000,
      collectedByMonth: {
        [currentMonth]: 1_200_000,
      },
      cycleEpoch: 1,
      paymentHistory: [
        {
          id: "pay-2",
          paidAt: nowMs - 12 * 86_400_000,
          monthKey: currentMonth,
          amount: 1_200_000,
          sessionsCovered: 4,
          cycleEpoch: 0,
          note: "Đã nhận đủ 4 buổi tháng trước",
        },
      ],
      lessonLogs: [
        {
          id: "log-2",
          dateKey: addDaysToDateKey(today, -3),
          topic: "Quy hoạch động Knapsack & truy vết",
          understanding: 5,
          homework: "Giải 4 bài DP trên VNOJ (LIS, Coin Change, Knapsack)",
          createdAt: nowMs - 3 * 86_400_000,
        },
      ],
      understanding: 5,
      nextHomework: "Code lại bài Đường đi ngắn nhất Dijkstra bằng heapq",
      recurringSlots: [
        {
          dayOfWeek: nextDow,
          startTimeHm: "19:00",
          durationMin: 90,
          mode: "Online",
        },
      ],
    },
    {
      ...createMeta("cls-3", nowMs),
      studentName: "Nhóm Lý 11 (Bảo & Quân)",
      subject: "Vật Lý 11 — Sóng & Điện trường",
      phone: "+84 903 888 219",
      feePerSession: 220_000,
      cycleLength: 8,
      taughtInCycle: 3,
      unpaidAmount: 660_000,
      collectedByMonth: {
        [currentMonth]: 0,
      },
      cycleEpoch: 1,
      paymentHistory: [],
      lessonLogs: [
        {
          id: "log-3",
          dateKey: addDaysToDateKey(today, -4),
          topic: "Giao thoa sóng cơ & điều kiện cực đại",
          understanding: 3,
          homework: "Làm 12 câu tính số điểm cực đại giữa 2 nguồn",
          createdAt: nowMs - 4 * 86_400_000,
        },
      ],
      understanding: 3,
      nextHomework: "Ôn lại bài sóng dừng hai đầu cố định và 1 đầu tự do",
      recurringSlots: [
        {
          dayOfWeek: altDow1,
          startTimeHm: "17:30",
          durationMin: 90,
          mode: "Offline",
        },
      ],
    },
  ];

  const tutoringSessions: TutoringSessionRecord[] = [
    {
      ...createMeta("ses-1", nowMs),
      classId: "cls-1",
      dateKey: today,
      startTimeHm: "18:30",
      durationMin: 90,
      mode: "Offline",
      status: "scheduled",
      makeupDateTimeLabel: null,
      rescheduledFromDateKey: null,
      topic: "Cực trị hàm hợp & Luyện tốc độ bấm máy",
      sessionNote: "Chốt buổi 8/8 để tổng kết báo cáo gửi phụ huynh.",
    },
    {
      ...createMeta("ses-2", nowMs),
      classId: "cls-2",
      dateKey: tomorrow,
      startTimeHm: "19:00",
      durationMin: 90,
      mode: "Online",
      status: "scheduled",
      makeupDateTimeLabel: null,
      rescheduledFromDateKey: null,
      topic: "Đồ thị BFS/DFS & Thực chiến đề thi HSG",
      sessionNote: "Gửi link Google Meet trước 15 phút.",
    },
    {
      ...createMeta("ses-3", nowMs),
      classId: "cls-3",
      dateKey: addDaysToDateKey(today, 2),
      startTimeHm: "17:30",
      durationMin: 90,
      mode: "Offline",
      status: "scheduled",
      makeupDateTimeLabel: null,
      rescheduledFromDateKey: null,
      topic: "Sóng dừng & Thực hành đề kiểm tra 45 phút",
      sessionNote: "Nhắc Quân mang tập đề cương trường.",
    },
  ];

  return {
    timeBlocks,
    expenses,
    dailyVitals,
    courses,
    deadlines,
    gradeSimPresets,
    flashcards: [],
    snippets: [],
    skillTracks: [],
    readingLinks: [],
    tutoringClasses,
    tutoringSessions,
  };
}

function tryReadLegacyV2Store(): Record<string, unknown> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LEGACY_V2_STORE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || parsed.version !== 2) {
      return null;
    }
    if (
      !Array.isArray(parsed.timeBlocks) ||
      !Array.isArray(parsed.expenses) ||
      !Array.isArray(parsed.courses) ||
      !Array.isArray(parsed.deadlines) ||
      !Array.isArray(parsed.tutoringClasses) ||
      !Array.isArray(parsed.tutoringSessions)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeDatasetAtomically(
  dataset: SeedDataset,
  nowMs: number,
  clearInfraTables: boolean,
): Promise<void> {
  const txTables = [
    ...getAllDomainTables(),
    db.pendingBlobs,
    db.syncOutbox,
    db.undoJournal,
    db.appMeta,
  ];

  await db.transaction("rw", txTables, async () => {
    if (clearInfraTables) {
      await Promise.all([
        db.timeBlocks.clear(),
        db.expenses.clear(),
        db.dailyVitals.clear(),
        db.courses.clear(),
        db.deadlines.clear(),
        db.gradeSimPresets.clear(),
        db.flashcards.clear(),
        db.snippets.clear(),
        db.skillTracks.clear(),
        db.readingLinks.clear(),
        db.tutoringClasses.clear(),
        db.tutoringSessions.clear(),
        db.mediaAttachments.clear(),
        db.pendingBlobs.clear(),
        db.syncOutbox.clear(),
        db.undoJournal.clear(),
      ]);
    }

    await Promise.all([
      db.timeBlocks.bulkPut([...dataset.timeBlocks]),
      db.expenses.bulkPut([...dataset.expenses]),
      db.dailyVitals.bulkPut([...dataset.dailyVitals]),
      db.courses.bulkPut([...dataset.courses]),
      db.deadlines.bulkPut([...dataset.deadlines]),
      db.gradeSimPresets.bulkPut([...dataset.gradeSimPresets]),
      db.flashcards.bulkPut([...dataset.flashcards]),
      db.snippets.bulkPut([...dataset.snippets]),
      db.skillTracks.bulkPut([...dataset.skillTracks]),
      db.readingLinks.bulkPut([...dataset.readingLinks]),
      db.tutoringClasses.bulkPut([...dataset.tutoringClasses]),
      db.tutoringSessions.bulkPut([...dataset.tutoringSessions]),
      db.appMeta.put({ key: SEEDED_META_KEY, value: nowMs }),
      db.appMeta.put({ key: SYNC_CURSOR_META_KEY, value: 0 }),
    ]);
  });
}

// Singleton lock preventing duplicate seed/migration in React 19 <StrictMode>
let bootstrapSingletonPromise: Promise<VaultBootstrapResult> | null = null;

export function resetVaultBootstrapLock(): void {
  bootstrapSingletonPromise = null;
}

function cleanupLegacyV2Storage(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(LEGACY_V2_STORE_KEY);
    window.localStorage.removeItem("tanage:v2:is-locked");
    window.localStorage.removeItem("tanage:v2:lockout-until");
    window.localStorage.removeItem("tanage:v2:pin-failed-count");
  } catch {
    // Ignore storage restriction in private/locked browsers
  }
}

export async function hasAnyLocalDomainData(): Promise<boolean> {
  const counts = await Promise.all(
    getAllDomainTables().map((table) => table.count()),
  );
  return counts.some((count) => count > 0);
}

export interface InitializeVaultOptions {
  readonly allowAutoSeed?: boolean;
}

export function initializeTanageVault(
  options: InitializeVaultOptions = {},
): Promise<VaultBootstrapResult> {
  if (bootstrapSingletonPromise !== null) {
    return bootstrapSingletonPromise;
  }

  bootstrapSingletonPromise = (async (): Promise<VaultBootstrapResult> => {
    try {
      await db.open();
      await resetStuckUploadingBlobsOnBoot();
      await hydrateSyncRuntimeMeta();
      await useDeviceSettingsStore.getState().syncPinRecordFromDexie();

      const alreadySeeded = await db.appMeta.get(SEEDED_META_KEY);
      if (alreadySeeded) {
        cleanupLegacyV2Storage();
        void pruneExpiredUndoAndTombstones().catch(() => {
          // Non-critical background hygiene failure
        });
        return { status: "ready", source: "existing" };
      }

      const nowMs = nowSynced();
      const legacyV2 = tryReadLegacyV2Store();

      if (legacyV2) {
        const { dataset, migratedSettings } = normalizeV2RecordToV3(
          legacyV2,
          nowMs,
        );
        await writeDatasetAtomically(dataset, nowMs, false);
        useDeviceSettingsStore
          .getState()
          .hydrateFromV2Migration(migratedSettings);
        await useDeviceSettingsStore.getState().syncPinRecordFromDexie();
        cleanupLegacyV2Storage();
        return { status: "ready", source: "migrated_v2" };
      }

      // Default to 100% clean blank slate on first start so users enter their own real data.
      // Sample dataset is only populated when explicitly requested via Settings -> "Nạp dữ liệu mẫu".
      const shouldAutoSeed = options.allowAutoSeed === true;

      if (!shouldAutoSeed) {
        await db.appMeta.put({ key: SEEDED_META_KEY, value: nowMs });
        cleanupLegacyV2Storage();
        return { status: "ready", source: "empty_unauthenticated" };
      }

      const freshDataset = createFreshSeedDataset(new Date(nowMs));
      await writeDatasetAtomically(freshDataset, nowMs, false);
      cleanupLegacyV2Storage();
      return { status: "ready", source: "fresh_seed" };
    } catch (error) {
      // Clear singleton lock on failure so the user's retry button can re-attempt open()
      bootstrapSingletonPromise = null;
      throw error;
    }
  })();

  return bootstrapSingletonPromise;
}

/**
 * Clears all local domain data to a spotless blank slate for entering real data from scratch.
 */
export async function clearVaultToBlankSlate(): Promise<void> {
  const nowMs = nowSynced();
  const emptyDataset: SeedDataset = {
    timeBlocks: [],
    expenses: [],
    dailyVitals: [],
    courses: [],
    deadlines: [],
    gradeSimPresets: [],
    flashcards: [],
    snippets: [],
    skillTracks: [],
    readingLinks: [],
    tutoringClasses: [],
    tutoringSessions: [],
  };
  await writeDatasetAtomically(emptyDataset, nowMs, true);
  await hydrateSyncRuntimeMeta();
}

/**
 * Atomic Sample Data Loader: clears local tables and seeds clean student & tutor sample data.
 */
export async function resetVaultToSeedData(): Promise<void> {
  const nowMs = nowSynced();
  const freshDataset = createFreshSeedDataset(new Date(nowMs));
  await writeDatasetAtomically(freshDataset, nowMs, true);
  await hydrateSyncRuntimeMeta();
}
