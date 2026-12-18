import {
  DeclarativeWebPushPayloadSchema,
  ServerExecutiveDigestSchema,
} from "../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  AtRiskCourseSummary,
  CourseScheduleRecord,
  DayOfWeek,
  DeclarativePushKind,
  DeclarativeWebPushPayload,
  NotificationPreferences,
  PillarTabId,
  QueueHealthSummary,
  QuietHours,
  ServerExecutiveDigest,
  TutoringSessionRecord,
} from "../../shared/contracts";
import type {
  TanageJobName,
  TanageJobPayloadMap,
  UserVaultSnapshot,
} from "../ports";

/* ============================================================================
 * Tanage Layer 6 — Authoritative Stateless Personal Brain (`server/domain/`)
 * Pure TypeScript ONLY:
 * - ZERO node:* imports, ZERO web-push / bullmq / croner / adapters imports
 * - ZERO `process` or `Buffer` globals (uses Web `TextEncoder` & pure TS Base64URL)
 * - Strictly isolated per single `userId` (filters `deletedAt === null`)
 * ========================================================================== */

export const VIETNAM_TIMEZONE = "Asia/Ho_Chi_Minh" as const;
const VN_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const DEFAULT_DAILY_BUDGET_VND = 150_000;

/** RFC 8291 safety budget: keep unencrypted UTF-8 JSON strictly < 2,800 bytes */
export const MAX_DECLARATIVE_PUSH_UTF8_BYTES = 2_800;

/** JIT revalidation tolerance window around `effectiveTriggerMs`: [-2m .. +20m] */
export const JIT_EARLY_TOLERANCE_MS = 2 * MS_PER_MINUTE;
export const JIT_LATE_TOLERANCE_MS = 20 * MS_PER_MINUTE;

/** Post-quiet-hours wake buffer: 06:30 -> 06:35 Asia/Ho_Chi_Minh */
const QUIET_HOURS_WAKE_BUFFER_MIN = 5;

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const UNIVERSITY_PERIOD_START_HM: Readonly<Record<number, string>> = {
  1: "07:00",
  2: "07:50",
  3: "08:40",
  4: "09:35",
  5: "10:25",
  6: "13:00",
  7: "13:50",
  8: "14:40",
  9: "15:35",
  10: "16:25",
  11: "17:30",
  12: "18:20",
};

const utf8Encoder = new TextEncoder();

/* ============================================================================
 * Pure Web / TypeScript Encoding & Byte-Length Utilities (Zero Buffer/Node)
 * ========================================================================== */

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * Pure TypeScript RFC 4648 Base64URL encoder (no padding `=`, zero `Buffer`).
 */
export function encodeBytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;

    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64URL_ALPHABET[(triple >>> 18) & 0x3f]!;
    out += BASE64URL_ALPHABET[(triple >>> 12) & 0x3f]!;
    if (hasB1) {
      out += BASE64URL_ALPHABET[(triple >>> 6) & 0x3f]!;
    }
    if (hasB2) {
      out += BASE64URL_ALPHABET[triple & 0x3f]!;
    }
  }
  return out;
}

/**
 * Deterministic pure-TS 128-bit digest (4x 32-bit FNV/xorshift lanes) encoded as
 * Base64URL, used solely for generating RFC 8030 Web Push `Topic` headers
 * (<= 32 chars, strictly `[A-Za-z0-9-_]`, zero `:` or `=`).
 */
function deterministicDigestBytes128(input: string): Uint8Array {
  const utf8 = utf8Encoder.encode(input);
  let h0 = 0x811c9dc5;
  let h1 = 0x9e3779b9;
  let h2 = 0x85ebca6b;
  let h3 = 0xc2b2ae35;

  for (let i = 0; i < utf8.length; i += 1) {
    const byte = utf8[i]!;
    h0 = Math.imul(h0 ^ byte, 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ (byte + i), 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ (byte ^ 0xa5), 0xc2b2ae35) >>> 0;
    h3 = Math.imul(h3 ^ ((byte << 3) | (i & 7)), 0x27d4eb2f) >>> 0;

    // Cross-lane avalanche mixing
    h0 = (h0 ^ (h1 >>> 13)) >>> 0;
    h1 = (h1 ^ (h2 >>> 15)) >>> 0;
    h2 = (h2 ^ (h3 >>> 11)) >>> 0;
    h3 = (h3 ^ (h0 >>> 16)) >>> 0;
  }

  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, h0, false);
  view.setUint32(4, h1, false);
  view.setUint32(8, h2, false);
  view.setUint32(12, h3, false);
  return out;
}

/**
 * Converts any logical topic string into a compliant Web Push `Topic` header:
 * strictly `[A-Za-z0-9-_]`, length 1..32, zero `:` or `=`.
 */
export function buildSafeWebPushTopic(rawTopic: string): string {
  const cleanedPrefix = rawTopic
    .replace(/[^A-Za-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 14);
  const digestB64Url = encodeBytesToBase64Url(
    deterministicDigestBytes128(rawTopic),
  ).slice(0, 16);

  if (cleanedPrefix.length === 0) {
    return `tng-${digestB64Url}`.slice(0, 32);
  }
  return `${cleanedPrefix}-${digestB64Url}`.slice(0, 32);
}

/**
 * Truncates text cleanly on Unicode code-point boundaries (`Array.from`)
 * appending `…` so Vietnamese characters and emoji surrogate pairs are never split.
 */
export function truncateCodePoints(value: string, maxCodePoints: number): string {
  const safeMax = Math.max(1, Math.floor(maxCodePoints));
  const codePoints = Array.from(value);
  if (codePoints.length <= safeMax) {
    return value;
  }
  if (safeMax === 1) {
    return "…";
  }
  return `${codePoints.slice(0, safeMax - 1).join("").trimEnd()}…`;
}

/* ============================================================================
 * Vietnam Timezone (`Asia/Ho_Chi_Minh`, UTC+07:00 fixed) Calendar Arithmetic
 * ========================================================================== */

export interface VnDateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dateKey: string;
  readonly dayOfWeek: DayOfWeek;
  readonly minutesOfDay: number;
}

export function getVnDateTimeParts(epochMs: number): VnDateTimeParts {
  const shifted = new Date(epochMs + VN_UTC_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const utcDay = shifted.getUTCDay(); // 0 = Sun, 1 = Mon .. 6 = Sat
  const dayOfWeek = (utcDay === 0 ? 7 : utcDay) as DayOfWeek;

  const dateKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    dateKey,
    dayOfWeek,
    minutesOfDay: hour * 60 + minute,
  };
}

export function parseHmToMinutes(hm: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hm.trim());
  if (!match) return 0;
  return Number.parseInt(match[1]!, 10) * 60 + Number.parseInt(match[2]!, 10);
}

export function formatMinutesToHm(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function parseDateKeyToUtcMidnightMs(dateKey: string): number {
  const [yStr, mStr, dStr] = dateKey.split("-");
  const year = Number.parseInt(yStr ?? "2026", 10);
  const month = Number.parseInt(mStr ?? "1", 10);
  const day = Number.parseInt(dStr ?? "1", 10);
  return Date.UTC(year, month - 1, day);
}

export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const dt = new Date(parseDateKeyToUtcMidnightMs(dateKey) + deltaDays * MS_PER_DAY);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * 1 = Thứ Hai .. 7 = Chủ Nhật
 */
export function getDayOfWeekFromDateKey(dateKey: string): DayOfWeek {
  const utcDay = new Date(parseDateKeyToUtcMidnightMs(dateKey)).getUTCDay();
  return (utcDay === 0 ? 7 : utcDay) as DayOfWeek;
}

export function getMondayWeekDateKeys(anchorDateKey: string): readonly string[] {
  const dow = getDayOfWeekFromDateKey(anchorDateKey);
  const mondayKey = addDaysToDateKey(anchorDateKey, -(dow - 1));
  return Array.from({ length: 7 }, (_, i) => addDaysToDateKey(mondayKey, i));
}

export function vnDateTimeToEpochMs(dateKey: string, timeHm: string): number {
  const midnightUtcMs = parseDateKeyToUtcMidnightMs(dateKey);
  const minutes = parseHmToMinutes(timeHm);
  return midnightUtcMs + minutes * MS_PER_MINUTE - VN_UTC_OFFSET_MS;
}

function formatShortDdMm(dateKey: string): string {
  const [, m, d] = dateKey.split("-");
  return `${d ?? "01"}/${m ?? "01"}`;
}

export function getVietnamWeekKey(nowMs = Date.now()): string {
  const todayKey = getVnDateTimeParts(nowMs).dateKey;
  const weekKeys = getMondayWeekDateKeys(todayKey);
  return weekKeys[0] ?? todayKey;
}

/* ============================================================================
 * 1. Independent Per-User Executive Digest (`computeUserExecutiveDigest`)
 * ========================================================================== */

export interface ComputeUserExecutiveDigestInput {
  readonly vault: UserVaultSnapshot;
  readonly activePushDevicesCount: number;
  readonly queueHealth: QueueHealthSummary;
  readonly nowMs?: number;
}

/**
 * Computes the authoritative weekly executive digest strictly from a single
 * user's non-deleted (`deletedAt === null`) personal ledger.
 */
export function computeUserExecutiveDigest(
  input: ComputeUserExecutiveDigestInput,
): ServerExecutiveDigest {
  const nowMs = Math.floor(input.nowMs ?? Date.now());
  const { vault } = input;
  const todayParts = getVnDateTimeParts(nowMs);
  const todayDateKey = todayParts.dateKey;
  const weekKeys = getMondayWeekDateKeys(todayDateKey);
  const weekKeySet = new Set<string>(weekKeys);

  const weekStartLabel = formatShortDdMm(weekKeys[0] ?? todayDateKey);
  const weekEndLabel = formatShortDdMm(weekKeys[6] ?? todayDateKey);
  const weekRangeLabel = `${weekStartLabel} – ${weekEndLabel}`;

  // Expenses (active only)
  let totalSpentWeek = 0;
  let spentToday = 0;
  for (const exp of vault.expenses) {
    if (exp.deletedAt !== null) continue;
    if (weekKeySet.has(exp.dateKey)) {
      totalSpentWeek += exp.amount;
    }
    if (exp.dateKey === todayDateKey) {
      spentToday += exp.amount;
    }
  }

  // Daily Vitals: weekly focus minutes + today's daily budget
  let focusMinutesWeek = 0;
  let todayDailyBudget: number | null = null;
  let latestDailyBudget: number | null = null;
  let latestVitalsDateKey = "";

  for (const vitals of vault.dailyVitals) {
    if (vitals.deletedAt !== null) continue;
    if (weekKeySet.has(vitals.dateKey)) {
      focusMinutesWeek += vitals.focusMinutes;
    }
    if (vitals.dateKey === todayDateKey) {
      todayDailyBudget = vitals.dailyBudget;
    }
    if (vitals.dateKey >= latestVitalsDateKey) {
      latestVitalsDateKey = vitals.dateKey;
      latestDailyBudget = vitals.dailyBudget;
    }
  }

  const effectiveDailyBudget =
    todayDailyBudget ?? latestDailyBudget ?? DEFAULT_DAILY_BUDGET_VND;
  const budgetRemainingToday = effectiveDailyBudget - spentToday;

  // Courses nearing absence ceiling (absentCount >= maxAllowedAbsences - 1)
  const atRiskCourses: AtRiskCourseSummary[] = [];
  for (const course of vault.courses) {
    if (course.deletedAt !== null) continue;
    if (course.absentCount >= Math.max(1, course.maxAllowedAbsences - 1)) {
      atRiskCourses.push({
        courseId: course.id,
        name: course.name,
        absentCount: course.absentCount,
        maxAllowed: course.maxAllowedAbsences,
      });
    }
  }
  atRiskCourses.sort(
    (a, b) =>
      b.absentCount / Math.max(1, b.maxAllowed) -
      a.absentCount / Math.max(1, a.maxAllowed),
  );

  // Deadlines due within the next 48 hours (active & not completed)
  const deadlineHorizonMs = nowMs + 48 * MS_PER_HOUR;
  let upcomingDeadlines48h = 0;
  for (const deadline of vault.deadlines) {
    if (deadline.deletedAt !== null) continue;
    if (deadline.status === "completed") continue;
    const dueMs = Date.parse(deadline.dueDate);
    if (!Number.isFinite(dueMs)) continue;
    if (dueMs >= nowMs && dueMs <= deadlineHorizonMs) {
      upcomingDeadlines48h += 1;
    }
  }

  // Tutoring pending tuition (active classes only)
  let pendingTuitionTotal = 0;
  let dueTuitionClassesCount = 0;
  for (const cls of vault.tutoringClasses) {
    if (cls.deletedAt !== null) continue;
    if (cls.unpaidAmount > 0) {
      pendingTuitionTotal += cls.unpaidAmount;
    }
    if (cls.unpaidAmount > 0 || cls.taughtInCycle >= cls.cycleLength) {
      dueTuitionClassesCount += 1;
    }
  }

  const recommendedAppBadge = Math.max(
    0,
    upcomingDeadlines48h + atRiskCourses.length + dueTuitionClassesCount,
  );

  return ServerExecutiveDigestSchema.parse({
    generatedAt: nowMs,
    weekRangeLabel,
    totalSpentWeek,
    budgetRemainingToday,
    focusMinutesWeek,
    atRiskCourses,
    upcomingDeadlines48h,
    pendingTuitionTotal,
    dueTuitionClassesCount,
    recommendedAppBadge,
    activePushDevicesCount: Math.max(0, Math.floor(input.activePushDevicesCount)),
    queueHealth: input.queueHealth,
  });
}

/* ============================================================================
 * 2. Recurring University Course Occurrence Resolver (`resolveNextCourseOccurrences`)
 * ========================================================================== */

export interface ResolvedCourseOccurrence {
  readonly course: CourseScheduleRecord;
  readonly occurrenceDateKey: string;
  readonly startTimeHm: string;
  readonly startEpochMs: number;
}

/**
 * Resolves a course's `startTimeHm` with safe fallback extraction from `periodLabel`
 * (e.g. `"Tiết 1–3 (07:00–09:30)"` or `"Tiết 6–8"`).
 */
export function resolveCourseStartTimeHm(course: CourseScheduleRecord): string {
  const direct = course.startTimeHm.trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(direct)) {
    return direct;
  }

  const label = course.periodLabel ?? "";
  const explicitHmMatch = /\b([01]\d|2[0-3]):([0-5]\d)\b/.exec(label);
  if (explicitHmMatch) {
    return `${explicitHmMatch[1]}:${explicitHmMatch[2]}`;
  }

  const periodMatch = /(?:tiết|tiet|ca|p)\s*(\d{1,2})/i.exec(label);
  if (periodMatch) {
    const periodNum = Number.parseInt(periodMatch[1]!, 10);
    const mapped = UNIVERSITY_PERIOD_START_HM[periodNum];
    if (mapped) return mapped;
  }

  return "07:00";
}

/**
 * Expands weekly `dayOfWeek` (1=Mon..7=Sun) courses into exact future occurrences
 * within the next `windowHours` (default 26h) in `Asia/Ho_Chi_Minh`.
 * Accurately handles Sunday 23:50 -> Monday 07:00 week rollover and ignores
 * soft-deleted courses (`deletedAt !== null`).
 */
export function resolveNextCourseOccurrences(
  courses: readonly CourseScheduleRecord[],
  nowMs: number,
  windowHours = 26,
): readonly ResolvedCourseOccurrence[] {
  const horizonMs = nowMs + Math.max(1, windowHours) * MS_PER_HOUR;
  const todayDateKey = getVnDateTimeParts(nowMs).dateKey;

  // Check today, tomorrow, and day+2 to guarantee full coverage across any 26h+ boundary
  const maxDaySpan = Math.max(2, Math.ceil(windowHours / 24) + 1);
  const candidateDateKeys: Array<{
    readonly dateKey: string;
    readonly dayOfWeek: DayOfWeek;
  }> = [];

  for (let delta = 0; delta <= maxDaySpan; delta += 1) {
    const dateKey = addDaysToDateKey(todayDateKey, delta);
    candidateDateKeys.push({
      dateKey,
      dayOfWeek: getDayOfWeekFromDateKey(dateKey),
    });
  }

  const occurrences: ResolvedCourseOccurrence[] = [];

  for (const course of courses) {
    if (course.deletedAt !== null) continue;
    const startTimeHm = resolveCourseStartTimeHm(course);

    for (const candidate of candidateDateKeys) {
      if (candidate.dayOfWeek !== course.dayOfWeek) continue;
      const startEpochMs = vnDateTimeToEpochMs(candidate.dateKey, startTimeHm);
      if (startEpochMs > nowMs && startEpochMs <= horizonMs) {
        occurrences.push({
          course,
          occurrenceDateKey: candidate.dateKey,
          startTimeHm,
          startEpochMs,
        });
      }
    }
  }

  occurrences.sort((a, b) => a.startEpochMs - b.startEpochMs);
  return occurrences;
}

/* ============================================================================
 * 3. Quiet Hours Deferral (NEVER uses `silent: true` — Defers to 06:35 VN)
 * ========================================================================== */

/**
 * Adjusts a non-urgent notification trigger timestamp if it falls within the
 * user's quiet hours in `Asia/Ho_Chi_Minh` (default 23:00 – 06:30), deferring
 * it cleanly to `endHm + 5 minutes` (06:35 AM) to protect Chromium notification
 * reputation without ever sending `silent: true`.
 */
export function adjustForQuietHours(
  triggerEpochMs: number,
  quietHours: QuietHours,
): number {
  if (!quietHours.enabled) {
    return triggerEpochMs;
  }

  const startMin = parseHmToMinutes(quietHours.startHm);
  const endMin = parseHmToMinutes(quietHours.endHm);
  if (startMin === endMin) {
    return triggerEpochMs;
  }

  const parts = getVnDateTimeParts(triggerEpochMs);
  const wakeMin = endMin + QUIET_HOURS_WAKE_BUFFER_MIN;
  const wakeDayOffset = wakeMin >= 1440 ? 1 : 0;
  const wakeHm = formatMinutesToHm(wakeMin);

  if (startMin > endMin) {
    // Overnight quiet window (e.g. 23:00 -> 06:30)
    if (parts.minutesOfDay >= startMin) {
      const nextMorningKey = addDaysToDateKey(parts.dateKey, 1 + wakeDayOffset);
      return vnDateTimeToEpochMs(nextMorningKey, wakeHm);
    }
    if (parts.minutesOfDay < endMin) {
      const sameMorningKey = addDaysToDateKey(parts.dateKey, wakeDayOffset);
      return vnDateTimeToEpochMs(sameMorningKey, wakeHm);
    }
    return triggerEpochMs;
  }

  // Same-day quiet window (e.g. 12:30 -> 13:30)
  if (parts.minutesOfDay >= startMin && parts.minutesOfDay < endMin) {
    const targetDayKey = addDaysToDateKey(parts.dateKey, wakeDayOffset);
    return vnDateTimeToEpochMs(targetDayKey, wakeHm);
  }

  return triggerEpochMs;
}

/* ============================================================================
 * 4. Stable Per-User Dedupe Keys & Reminder Orchestration Planner
 * ========================================================================== */

export function buildPomodoroAlarmDedupeKey(userId: string): string {
  return `pomo-alarm-${userId}`;
}

export function buildTutoringReminderDedupeKey(
  userId: string,
  sessionId: string,
): string {
  return `remind-tutoring-${userId}-${sessionId}`;
}

export function buildCourseReminderDedupeKey(
  userId: string,
  courseId: string,
  occurrenceDateKey: string,
): string {
  return `remind-course-${userId}-${courseId}-${occurrenceDateKey}`;
}

export function buildDeadlineAlertDedupeKey(
  userId: string,
  deadlineId: string,
): string {
  return `remind-deadline-${userId}-${deadlineId}-24h`;
}

export function buildWeeklyDigestDedupeKey(
  userId: string,
  weekKey: string,
): string {
  return `weekly-digest-${userId}-${weekKey}`;
}

export function buildTestBellDedupeKey(
  userId: string,
  requestedAtMs: number,
): string {
  return `test-bell-${userId}-${requestedAtMs}`;
}

export type PlannedOrchestrationJob<K extends TanageJobName = TanageJobName> = {
  readonly jobName: K;
  readonly dedupeKey: string;
  readonly userId: string;
  readonly runAtMs: number;
  readonly delayMs: number;
  readonly payload: TanageJobPayloadMap[K];
};

export interface PlanReminderOrchestrationInput {
  readonly userId: string;
  readonly vault: UserVaultSnapshot;
  readonly preferences: NotificationPreferences;
  readonly nowMs?: number;
  readonly courseWindowHours?: number;
  readonly tutoringWindowHours?: number;
  readonly deadlineWindowHours?: number;
}

/**
 * Generates the exact list of Stage-1 orchestration jobs for a single `userId`.
 * Uses stable keys WITHOUT `startHm` on tutoring/deadline items so rescheduling
 * automatically upserts & overwrites the prior scheduled job timestamp.
 */
export function planReminderOrchestrationJobs(
  input: PlanReminderOrchestrationInput,
): readonly PlannedOrchestrationJob[] {
  const { userId, vault, preferences } = input;
  if (!preferences.enabled) {
    return [];
  }

  const nowMs = Math.floor(input.nowMs ?? Date.now());
  const leadMs = preferences.preClassLeadMinutes * MS_PER_MINUTE;
  const courseWindowHours = input.courseWindowHours ?? 26;
  const tutoringWindowHours = input.tutoringWindowHours ?? 26;
  const deadlineWindowHours = input.deadlineWindowHours ?? 48;

  const planned: PlannedOrchestrationJob[] = [];

  // 1. University Courses (resolved across recurring dayOfWeek)
  const courseOccurrences = resolveNextCourseOccurrences(
    vault.courses,
    nowMs,
    courseWindowHours,
  );
  for (const occ of courseOccurrences) {
    const rawTriggerMs = occ.startEpochMs - leadMs;
    const effectiveTriggerMs = adjustForQuietHours(
      rawTriggerMs,
      preferences.quietHours,
    );
    if (effectiveTriggerMs >= occ.startEpochMs) continue;
    if (nowMs > effectiveTriggerMs + JIT_LATE_TOLERANCE_MS) continue;

    const runAtMs = Math.max(nowMs, effectiveTriggerMs);
    planned.push({
      jobName: "orchestrate.course_reminder",
      dedupeKey: buildCourseReminderDedupeKey(
        userId,
        occ.course.id,
        occ.occurrenceDateKey,
      ),
      userId,
      runAtMs,
      delayMs: Math.max(0, runAtMs - nowMs),
      payload: {
        userId,
        courseId: occ.course.id,
        occurrenceDateKey: occ.occurrenceDateKey,
        expectedStartEpochMs: occ.startEpochMs,
      },
    });
  }

  // 2. Tutoring Sessions (scheduled & not deleted)
  const tutoringHorizonMs = nowMs + tutoringWindowHours * MS_PER_HOUR;
  for (const session of vault.tutoringSessions) {
    if (session.deletedAt !== null) continue;
    if (session.status !== "scheduled") continue;

    const startEpochMs = vnDateTimeToEpochMs(
      session.dateKey,
      session.startTimeHm,
    );
    if (startEpochMs <= nowMs || startEpochMs > tutoringHorizonMs) continue;

    const rawTriggerMs = startEpochMs - leadMs;
    const effectiveTriggerMs = adjustForQuietHours(
      rawTriggerMs,
      preferences.quietHours,
    );
    if (effectiveTriggerMs >= startEpochMs) continue;
    if (nowMs > effectiveTriggerMs + JIT_LATE_TOLERANCE_MS) continue;

    const runAtMs = Math.max(nowMs, effectiveTriggerMs);
    planned.push({
      jobName: "orchestrate.tutoring_reminder",
      dedupeKey: buildTutoringReminderDedupeKey(userId, session.id),
      userId,
      runAtMs,
      delayMs: Math.max(0, runAtMs - nowMs),
      payload: {
        userId,
        sessionId: session.id,
        expectedStartEpochMs: startEpochMs,
      },
    });
  }

  // 3. Academic Deadlines (24h prior alert when enabled)
  if (preferences.deadlineAndTuitionAlerts) {
    const deadlineHorizonMs = nowMs + deadlineWindowHours * MS_PER_HOUR;
    for (const deadline of vault.deadlines) {
      if (deadline.deletedAt !== null) continue;
      if (deadline.status === "completed") continue;

      const dueEpochMs = Date.parse(deadline.dueDate);
      if (!Number.isFinite(dueEpochMs)) continue;
      if (dueEpochMs <= nowMs || dueEpochMs > deadlineHorizonMs) continue;

      const rawTriggerMs = dueEpochMs - 24 * MS_PER_HOUR;
      const effectiveTriggerMs = adjustForQuietHours(
        rawTriggerMs,
        preferences.quietHours,
      );
      if (effectiveTriggerMs >= dueEpochMs) continue;
      if (nowMs > effectiveTriggerMs + JIT_LATE_TOLERANCE_MS) continue;

      const runAtMs = Math.max(nowMs, effectiveTriggerMs);
      planned.push({
        jobName: "orchestrate.deadline_alert",
        dedupeKey: buildDeadlineAlertDedupeKey(userId, deadline.id),
        userId,
        runAtMs,
        delayMs: Math.max(0, runAtMs - nowMs),
        payload: {
          userId,
          deadlineId: deadline.id,
          expectedDueEpochMs: dueEpochMs,
        },
      });
    }
  }

  planned.sort((a, b) => a.runAtMs - b.runAtMs);
  return planned;
}

/* ============================================================================
 * 5. Just-In-Time Revalidation (`revalidateReminderJustInTime`)
 * Prevents ghost alarms if a record was deleted, completed, moved, or muted.
 * ========================================================================== */

export type RevalidateReminderInput =
  | {
      readonly kind: "course_reminder";
      readonly course: CourseScheduleRecord | null;
      readonly occurrenceDateKey: string;
      readonly preferences: NotificationPreferences;
      readonly nowMs: number;
    }
  | {
      readonly kind: "tutoring_reminder";
      readonly session: TutoringSessionRecord | null;
      readonly preferences: NotificationPreferences;
      readonly nowMs: number;
    }
  | {
      readonly kind: "deadline_alert";
      readonly deadline: AcademicDeadlineRecord | null;
      readonly preferences: NotificationPreferences;
      readonly nowMs: number;
    }
  | {
      readonly kind: "pomodoro_alarm";
      readonly expectedEndAtEpochMs: number;
      readonly preferences: NotificationPreferences;
      readonly nowMs: number;
    };

export type RevalidateReminderResult =
  | {
      readonly shouldSendNow: true;
      readonly effectiveTriggerMs: number;
      readonly targetStartOrDueMs: number;
    }
  | {
      readonly shouldSendNow: false;
      readonly reason:
        | "disabled_by_preferences"
        | "deleted_or_missing"
        | "status_not_scheduled"
        | "already_completed"
        | "weekday_changed"
        | "event_already_started"
        | "suppressed_by_quiet_hours"
        | "rescheduled"
        | "stale_window";
      readonly rescheduleAtMs?: number;
      readonly targetStartOrDueMs?: number;
    };

function evaluateTriggerWindow(
  effectiveTriggerMs: number,
  targetStartOrDueMs: number,
  nowMs: number,
): RevalidateReminderResult {
  // User rescheduled the item into the future -> re-enqueue silently without sending now
  if (effectiveTriggerMs > nowMs + JIT_EARLY_TOLERANCE_MS) {
    return {
      shouldSendNow: false,
      reason: "rescheduled",
      rescheduleAtMs: effectiveTriggerMs,
      targetStartOrDueMs,
    };
  }

  // Trigger window already expired (> +20m late) -> drop silently
  if (nowMs > effectiveTriggerMs + JIT_LATE_TOLERANCE_MS) {
    return {
      shouldSendNow: false,
      reason: "stale_window",
      targetStartOrDueMs,
    };
  }

  return {
    shouldSendNow: true,
    effectiveTriggerMs,
    targetStartOrDueMs,
  };
}

/**
 * Re-verifies authoritative entity state & user preferences at exact job execution time.
 * Ensures quiet-hours-deferred alerts (e.g. 06:35 AM) fire cleanly while moved/deleted
 * sessions or courses are silently cancelled or rescheduled with zero ghost alarms.
 */
export function revalidateReminderJustInTime(
  input: RevalidateReminderInput,
): RevalidateReminderResult {
  const { preferences, nowMs } = input;

  if (!preferences.enabled) {
    return { shouldSendNow: false, reason: "disabled_by_preferences" };
  }

  if (input.kind === "pomodoro_alarm") {
    if (!preferences.pomodoroPushEnabled) {
      return { shouldSendNow: false, reason: "disabled_by_preferences" };
    }
    // Pomodoro is explicitly initiated by the user — never deferred by quietHours
    return evaluateTriggerWindow(
      input.expectedEndAtEpochMs,
      input.expectedEndAtEpochMs,
      nowMs,
    );
  }

  if (input.kind === "course_reminder") {
    const course = input.course;
    if (!course || course.deletedAt !== null) {
      return { shouldSendNow: false, reason: "deleted_or_missing" };
    }
    if (getDayOfWeekFromDateKey(input.occurrenceDateKey) !== course.dayOfWeek) {
      return { shouldSendNow: false, reason: "weekday_changed" };
    }

    const startTimeHm = resolveCourseStartTimeHm(course);
    const targetStartMs = vnDateTimeToEpochMs(
      input.occurrenceDateKey,
      startTimeHm,
    );
    if (nowMs >= targetStartMs) {
      return {
        shouldSendNow: false,
        reason: "event_already_started",
        targetStartOrDueMs: targetStartMs,
      };
    }

    const rawTriggerMs =
      targetStartMs - preferences.preClassLeadMinutes * MS_PER_MINUTE;
    const effectiveTriggerMs = adjustForQuietHours(
      rawTriggerMs,
      preferences.quietHours,
    );
    if (effectiveTriggerMs >= targetStartMs) {
      return {
        shouldSendNow: false,
        reason: "suppressed_by_quiet_hours",
        targetStartOrDueMs: targetStartMs,
      };
    }

    return evaluateTriggerWindow(effectiveTriggerMs, targetStartMs, nowMs);
  }

  if (input.kind === "tutoring_reminder") {
    const session = input.session;
    if (!session || session.deletedAt !== null) {
      return { shouldSendNow: false, reason: "deleted_or_missing" };
    }
    if (session.status !== "scheduled") {
      return { shouldSendNow: false, reason: "status_not_scheduled" };
    }

    const targetStartMs = vnDateTimeToEpochMs(
      session.dateKey,
      session.startTimeHm,
    );
    if (nowMs >= targetStartMs) {
      return {
        shouldSendNow: false,
        reason: "event_already_started",
        targetStartOrDueMs: targetStartMs,
      };
    }

    const rawTriggerMs =
      targetStartMs - preferences.preClassLeadMinutes * MS_PER_MINUTE;
    const effectiveTriggerMs = adjustForQuietHours(
      rawTriggerMs,
      preferences.quietHours,
    );
    if (effectiveTriggerMs >= targetStartMs) {
      return {
        shouldSendNow: false,
        reason: "suppressed_by_quiet_hours",
        targetStartOrDueMs: targetStartMs,
      };
    }

    return evaluateTriggerWindow(effectiveTriggerMs, targetStartMs, nowMs);
  }

  // input.kind === "deadline_alert"
  if (!preferences.deadlineAndTuitionAlerts) {
    return { shouldSendNow: false, reason: "disabled_by_preferences" };
  }
  const deadline = input.deadline;
  if (!deadline || deadline.deletedAt !== null) {
    return { shouldSendNow: false, reason: "deleted_or_missing" };
  }
  if (deadline.status === "completed") {
    return { shouldSendNow: false, reason: "already_completed" };
  }

  const targetDueMs = Date.parse(deadline.dueDate);
  if (!Number.isFinite(targetDueMs) || nowMs >= targetDueMs) {
    return {
      shouldSendNow: false,
      reason: "event_already_started",
      targetStartOrDueMs: Number.isFinite(targetDueMs) ? targetDueMs : undefined,
    };
  }

  const rawTriggerMs = targetDueMs - 24 * MS_PER_HOUR;
  const effectiveTriggerMs = adjustForQuietHours(
    rawTriggerMs,
    preferences.quietHours,
  );
  if (effectiveTriggerMs >= targetDueMs) {
    return {
      shouldSendNow: false,
      reason: "suppressed_by_quiet_hours",
      targetStartOrDueMs: targetDueMs,
    };
  }

  return evaluateTriggerWindow(effectiveTriggerMs, targetDueMs, nowMs);
}

/* ============================================================================
 * 6. Declarative Web Push 8030 Envelope Composer (`composeDeclarativePushEnvelope`)
 * ========================================================================== */

export interface ComposeDeclarativePushInput {
  readonly appOrigin: string;
  readonly targetTab: PillarTabId;
  readonly targetPath?: string;
  readonly kind: DeclarativePushKind;
  readonly title: string;
  readonly body: string;
  readonly eventId: string;
  readonly entityId?: string;
  readonly tag?: string;
  readonly appBadge?: number;
  readonly topicSeed?: string;
}

export interface ComposedDeclarativePush {
  readonly envelope: DeclarativeWebPushPayload;
  readonly json: string;
  readonly byteLength: number;
  readonly topic: string;
}

function normalizeOrigin(rawOrigin: string): string {
  const parsed = new URL(rawOrigin.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("appOrigin phải sử dụng giao thức http:// hoặc https://");
  }
  return parsed.origin;
}

function normalizeRelativeTargetPath(
  targetTab: PillarTabId,
  explicitPath?: string,
): string {
  if (!explicitPath || explicitPath.trim().length === 0) {
    return `/?tab=${targetTab}`;
  }
  const trimmed = explicitPath.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const parsed = new URL(trimmed);
    return `${parsed.pathname}${parsed.search}${parsed.hash}` || `/?tab=${targetTab}`;
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * Composes an RFC 8030 Declarative Web Push envelope bound to the device's
 * verified `sub.appOrigin`:
 * - Top-level `web_push: 8030`, `mutable: false`, `app_badge`
 * - Absolute `navigate`, `icon` (`/pwa-192x192.png`), `badge` (`/pwa-monochrome-badge.png`)
 * - Strictly `silent: false` (never triggers Chromium silent-push penalties)
 * - Enforces UTF-8 JSON size strictly `< 2,800` bytes via `TextEncoder`
 * - Generates RFC-safe `topic` header (`<= 32` chars, `[A-Za-z0-9-_]`)
 */
export function composeDeclarativePushEnvelope(
  input: ComposeDeclarativePushInput,
): ComposedDeclarativePush {
  const origin = normalizeOrigin(input.appOrigin);
  const targetPath = normalizeRelativeTargetPath(
    input.targetTab,
    input.targetPath,
  );
  const navigate = `${origin}${targetPath}`;
  const icon = `${origin}/pwa-192x192.png`;
  const badge = `${origin}/pwa-monochrome-badge.png`;

  const normalizedBadge =
    typeof input.appBadge === "number" && Number.isFinite(input.appBadge)
      ? Math.max(0, Math.floor(input.appBadge))
      : undefined;

  let title = truncateCodePoints(input.title.trim() || "Tanage Personal OS", 120);
  let body = truncateCodePoints(input.body.trim() || "Bạn có một nhắc lịch mới.", 380);
  const tag = input.tag ? truncateCodePoints(input.tag.trim(), 64) : undefined;

  const buildEnvelope = (
    curTitle: string,
    curBody: string,
  ): DeclarativeWebPushPayload => ({
    web_push: 8030,
    ...(normalizedBadge !== undefined ? { app_badge: normalizedBadge } : {}),
    mutable: false,
    notification: {
      title: curTitle,
      lang: "vi-VN",
      dir: "ltr",
      body: curBody,
      navigate,
      ...(tag ? { tag } : {}),
      icon,
      badge,
      silent: false,
      ...(normalizedBadge !== undefined ? { app_badge: normalizedBadge } : {}),
      data: {
        targetPath,
        kind: input.kind,
        ...(input.entityId ? { entityId: input.entityId } : {}),
        eventId: input.eventId,
      },
    },
  });

  let envelope = buildEnvelope(title, body);
  let json = JSON.stringify(envelope);
  let byteLength = utf8ByteLength(json);

  // Trim body along Unicode code-point boundaries until strictly < 2,800 UTF-8 bytes
  while (byteLength >= MAX_DECLARATIVE_PUSH_UTF8_BYTES) {
    const bodyChars = Array.from(body);
    if (bodyChars.length > 16) {
      const nextLen = Math.max(12, Math.floor(bodyChars.length * 0.75));
      body = truncateCodePoints(body, nextLen);
    } else {
      const titleChars = Array.from(title);
      if (titleChars.length <= 12) break;
      title = truncateCodePoints(title, Math.max(12, Math.floor(titleChars.length * 0.75)));
    }
    envelope = buildEnvelope(title, body);
    json = JSON.stringify(envelope);
    byteLength = utf8ByteLength(json);
  }

  const validated = DeclarativeWebPushPayloadSchema.parse(envelope);
  const finalJson = JSON.stringify(validated);
  const finalByteLength = utf8ByteLength(finalJson);
  const topic = buildSafeWebPushTopic(
    input.topicSeed ?? `${input.kind}-${input.entityId ?? input.eventId}`,
  );

  return {
    envelope: validated,
    json: finalJson,
    byteLength: finalByteLength,
    topic,
  };
}
