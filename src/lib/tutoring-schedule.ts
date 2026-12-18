import {
  getDayOfWeekFromDateKey,
  getDayOfWeekShortLabel,
  getMondayWeekDateKeys,
} from "@/lib/date-vn";
import type {
  DayOfWeek,
  TutoringClassItem,
  TutoringRecurringSlot,
  TutoringSessionItem,
  TutoringSessionMode,
} from "@/types/domain";

export interface WeekBoundsVN {
  readonly weekDateKeys: readonly string[];
  readonly mondayKey: string;
  readonly sundayKey: string;
}

export interface ProjectedTutoringSession {
  readonly id: string;
  readonly classId: string;
  readonly dateKey: string;
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly mode: TutoringSessionMode;
  readonly topic: string;
  readonly isProjected: true;
}

const VALID_MODES = new Set<TutoringSessionMode>(["Offline", "Online"]);

export function getWeekBoundsVN(anchorDateKey: string): WeekBoundsVN {
  const weekDateKeys = getMondayWeekDateKeys(anchorDateKey);
  return {
    weekDateKeys,
    mondayKey: weekDateKeys[0]!,
    sundayKey: weekDateKeys[6]!,
  };
}

export function isDateKeyInRange(
  dateKey: string,
  startKey: string,
  endKey: string,
): boolean {
  return dateKey >= startKey && dateKey <= endKey;
}

export function getClassRecurringSlots(
  cls: Pick<TutoringClassItem, "recurringSlots">,
): readonly TutoringRecurringSlot[] {
  return cls.recurringSlots ?? [];
}

/**
 * Normalizes, deduplicates (by weekday + startTime), and sorts recurring weekly slots.
 */
export function normalizeRecurringSlots(
  slots: readonly TutoringRecurringSlot[],
): readonly TutoringRecurringSlot[] {
  const deduped = new Map<string, TutoringRecurringSlot>();
  for (const raw of slots) {
    const dow = Math.max(1, Math.min(7, Math.round(raw.dayOfWeek))) as DayOfWeek;
    const startTimeHm = /^\d{2}:\d{2}$/.test(raw.startTimeHm)
      ? raw.startTimeHm
      : "18:30";
    const durationMin = Math.max(
      30,
      Math.min(240, Math.round(raw.durationMin || 90)),
    );
    const mode: TutoringSessionMode = VALID_MODES.has(raw.mode)
      ? raw.mode
      : "Offline";
    const key = `${dow}@${startTimeHm}`;
    deduped.set(key, {
      dayOfWeek: dow,
      startTimeHm,
      durationMin,
      mode,
    });
  }

  return Array.from(deduped.values()).sort((a, b) => {
    if (a.dayOfWeek !== b.dayOfWeek) return a.dayOfWeek - b.dayOfWeek;
    return a.startTimeHm.localeCompare(b.startTimeHm);
  });
}

/**
 * Returns true if the session is an active (not yet completed) session occurring
 * from today through the Sunday of the current week.
 */
export function isSessionRemainingInCurrentWeek(
  session: Pick<TutoringSessionItem, "dateKey" | "status">,
  todayDateKey: string,
): boolean {
  if (session.status === "completed") return false;
  const { sundayKey } = getWeekBoundsVN(todayDateKey);
  return session.dateKey >= todayDateKey && session.dateKey <= sundayKey;
}

/**
 * Returns true if the session is from a past calendar day (< today) and has NOT been completed.
 */
export function isSessionUncompletedPast(
  session: Pick<TutoringSessionItem, "dateKey" | "status">,
  todayDateKey: string,
): boolean {
  return session.status !== "completed" && session.dateKey < todayDateKey;
}

/**
 * Projects lightweight read-only recurring tutoring slots for dates strictly beyond
 * the current week (so future-week peeks in TutoringView & ScheduleView show expected
 * classes without materializing extra DB rows or polluting Spotlight Search).
 */
export function buildProjectedTutoringSessionsForDates(
  classes: readonly TutoringClassItem[],
  existingSessions: readonly TutoringSessionItem[],
  targetDateKeys: readonly string[],
  todayDateKey: string,
): readonly ProjectedTutoringSession[] {
  const { sundayKey: currentWeekSunday } = getWeekBoundsVN(todayDateKey);
  const futureDateKeys = targetDateKeys.filter((dk) => dk > currentWeekSunday);
  if (futureDateKeys.length === 0 || classes.length === 0) return [];

  const occupiedClassDates = new Set<string>();
  const occupiedClassSlots = new Set<string>();
  for (const s of existingSessions) {
    occupiedClassDates.add(`${s.classId}@${s.dateKey}`);
    occupiedClassSlots.add(`${s.classId}@${s.dateKey}@${s.startTimeHm}`);
    if (s.rescheduledFromDateKey) {
      occupiedClassDates.add(`${s.classId}@${s.rescheduledFromDateKey}`);
    }
  }

  const projected: ProjectedTutoringSession[] = [];
  for (const dateKey of futureDateKeys) {
    const dow = getDayOfWeekFromDateKey(dateKey);
    for (const cls of classes) {
      const slots = getClassRecurringSlots(cls);
      for (const slot of slots) {
        if (slot.dayOfWeek !== dow) continue;
        if (
          occupiedClassSlots.has(`${cls.id}@${dateKey}@${slot.startTimeHm}`) ||
          occupiedClassDates.has(`${cls.id}@${dateKey}`)
        ) {
          continue;
        }
        projected.push({
          id: `proj:${cls.id}:${dateKey}:${slot.startTimeHm}`,
          classId: cls.id,
          dateKey,
          startTimeHm: slot.startTimeHm,
          durationMin: slot.durationMin,
          mode: slot.mode,
          topic: `Buổi học ${cls.subject}`,
          isProjected: true,
        });
      }
    }
  }

  return projected.sort((a, b) =>
    `${a.dateKey}${a.startTimeHm}`.localeCompare(`${b.dateKey}${b.startTimeHm}`),
  );
}

/**
 * Formats a class's weekly recurring slots into a compact Vietnamese summary.
 * E.g. "T3, T5 · 18:30 · Offline" when uniform, or "T3 18:30 · T7 09:00" when per-day.
 */
export function formatRecurringSlotsSummary(
  slots: readonly TutoringRecurringSlot[],
): string {
  const normalized = normalizeRecurringSlots(slots);
  if (normalized.length === 0) return "";

  const first = normalized[0]!;
  const allSameTime = normalized.every(
    (s) => s.startTimeHm === first.startTimeHm,
  );
  const allSameMode = normalized.every((s) => s.mode === first.mode);

  if (allSameTime && allSameMode) {
    const days = normalized
      .map((s) => getDayOfWeekShortLabel(s.dayOfWeek))
      .join(", ");
    return `${days} · ${first.startTimeHm} · ${first.mode}`;
  }

  return normalized
    .map((s) => `${getDayOfWeekShortLabel(s.dayOfWeek)} ${s.startTimeHm}`)
    .join(" · ");
}
