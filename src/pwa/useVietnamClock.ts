import { useCallback, useEffect, useState } from "react";

export const VIETNAM_TIMEZONE = "Asia/Ho_Chi_Minh";

export type DayPeriod = "morning" | "afternoon" | "evening" | "late_night";

export interface VietnamClockSnapshot {
  readonly greeting: string;
  readonly period: DayPeriod;
  readonly weekdayLabel: string;
  readonly shortDateLabel: string;
  readonly fullDateLabel: string;
  readonly isoDateKey: string;
  readonly timeLabel: string;
  readonly weekStartsOnMondayIndex: number;
  readonly computedAt: number;
}

interface VietnamTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekdayShort: string;
}

const partsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: VIETNAM_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  weekday: "short",
  hourCycle: "h23",
});

const viWeekdayFormatter = new Intl.DateTimeFormat("vi-VN", {
  timeZone: VIETNAM_TIMEZONE,
  weekday: "long",
});

const viShortDateFormatter = new Intl.DateTimeFormat("vi-VN", {
  timeZone: VIETNAM_TIMEZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

const WEEKDAY_MONDAY_INDEX: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const BOUNDARY_SECONDS_IN_DAY = [
  1, // 00:00:01 (midnight rollover)
  5 * 3600, // 05:00:00 (Sáng)
  12 * 3600, // 12:00:00 (Chiều)
  18 * 3600, // 18:00:00 (Tối)
  22 * 3600, // 22:00:00 (Khuya)
] as const;

function extractVietnamParts(now: Date): VietnamTimeParts {
  const parts = partsFormatter.formatToParts(now);
  let year = 2026;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekdayShort = "Mon";

  for (const part of parts) {
    if (part.type === "year") year = Number.parseInt(part.value, 10);
    else if (part.type === "month") month = Number.parseInt(part.value, 10);
    else if (part.type === "day") day = Number.parseInt(part.value, 10);
    else if (part.type === "hour") hour = Number.parseInt(part.value, 10);
    else if (part.type === "minute") minute = Number.parseInt(part.value, 10);
    else if (part.type === "second") second = Number.parseInt(part.value, 10);
    else if (part.type === "weekday") weekdayShort = part.value;
  }

  return { year, month, day, hour, minute, second, weekdayShort };
}

function getGreetingForHour(hour: number): {
  readonly greeting: string;
  readonly period: DayPeriod;
} {
  if (hour >= 5 && hour < 12) {
    return { greeting: "Chào buổi sáng", period: "morning" };
  }
  if (hour >= 12 && hour < 18) {
    return { greeting: "Chào buổi chiều", period: "afternoon" };
  }
  if (hour >= 18 && hour < 22) {
    return { greeting: "Chào buổi tối", period: "evening" };
  }
  return { greeting: "Làm việc khuya", period: "late_night" };
}

function capitalizeFirst(value: string): string {
  if (value.length === 0) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function buildVietnamClockSnapshot(now = new Date()): VietnamClockSnapshot {
  const parts = extractVietnamParts(now);
  const { greeting, period } = getGreetingForHour(parts.hour);
  const weekdayLabel = capitalizeFirst(viWeekdayFormatter.format(now));
  const shortDateLabel = viShortDateFormatter.format(now);
  const pad2 = (n: number) => String(n).padStart(2, "0");

  return {
    greeting,
    period,
    weekdayLabel,
    shortDateLabel,
    fullDateLabel: `${weekdayLabel}, ${shortDateLabel}`,
    isoDateKey: `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`,
    timeLabel: `${pad2(parts.hour)}:${pad2(parts.minute)}`,
    weekStartsOnMondayIndex: WEEKDAY_MONDAY_INDEX[parts.weekdayShort] ?? 1,
    computedAt: now.getTime(),
  };
}

/**
 * Computes exact milliseconds remaining until the next Vietnam day-period
 * boundary (00:00:01, 05:00, 12:00, 18:00, 22:00) so an always-on screen
 * automatically rolls over weekday/date and greeting past midnight.
 */
export function msUntilNextVietnamBoundary(now = new Date()): number {
  const parts = extractVietnamParts(now);
  const currentSec = parts.hour * 3600 + parts.minute * 60 + parts.second;
  const currentMsInSec = now.getMilliseconds();

  let nextBoundarySec: number | null = null;
  for (const boundary of BOUNDARY_SECONDS_IN_DAY) {
    if (boundary > currentSec) {
      nextBoundarySec = boundary;
      break;
    }
  }

  const secondsDelta =
    nextBoundarySec !== null
      ? nextBoundarySec - currentSec
      : 86_400 - currentSec + BOUNDARY_SECONDS_IN_DAY[0];

  return Math.max(1_000, secondsDelta * 1_000 - currentMsInSec + 150);
}

export function useVietnamClock(): {
  readonly clock: VietnamClockSnapshot;
  readonly refreshClock: () => void;
} {
  const [clock, setClock] = useState<VietnamClockSnapshot>(() =>
    buildVietnamClockSnapshot(),
  );

  const refreshClock = useCallback(() => {
    setClock(buildVietnamClockSnapshot());
  }, []);

  useEffect(() => {
    let timerId = 0;

    const scheduleNextBoundary = () => {
      const delayMs = msUntilNextVietnamBoundary(new Date());
      timerId = window.setTimeout(() => {
        setClock(buildVietnamClockSnapshot());
        scheduleNextBoundary();
      }, delayMs);
    };

    scheduleNextBoundary();
    return () => {
      window.clearTimeout(timerId);
    };
  }, []);

  return { clock, refreshClock };
}
