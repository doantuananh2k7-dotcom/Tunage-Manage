import type { DayOfWeek } from "@/types/domain";
import { VIETNAM_TIMEZONE } from "@/pwa/useVietnamClock";

const vnDatePartsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: VIETNAM_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function getTodayDateKeyVN(now = new Date()): string {
  const parts = vnDatePartsFormatter.formatToParts(now);
  let y = "2026";
  let m = "01";
  let d = "01";
  for (const p of parts) {
    if (p.type === "year") y = p.value;
    else if (p.type === "month") m = p.value;
    else if (p.type === "day") d = p.value;
  }
  return `${y}-${m}-${d}`;
}

export function getCurrentTimeMinutesVN(now = new Date()): number {
  const parts = vnDatePartsFormatter.formatToParts(now);
  let h = 0;
  let min = 0;
  for (const p of parts) {
    if (p.type === "hour") h = Number.parseInt(p.value, 10);
    else if (p.type === "minute") min = Number.parseInt(p.value, 10);
  }
  return h * 60 + min;
}

export function getMonthKeyFromDateKey(dateKey: string): string {
  return dateKey.slice(0, 7);
}

function parseDateKeyUtc(dateKey: string): Date {
  const [yStr, mStr, dStr] = dateKey.split("-");
  const y = Number.parseInt(yStr ?? "2026", 10);
  const m = Number.parseInt(mStr ?? "1", 10);
  const d = Number.parseInt(dStr ?? "1", 10);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatUtcDateKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const dt = parseDateKeyUtc(dateKey);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return formatUtcDateKey(dt);
}

/**
 * 1 = Thứ Hai .. 7 = Chủ Nhật
 */
export function getDayOfWeekFromDateKey(dateKey: string): DayOfWeek {
  const utcDay = parseDateKeyUtc(dateKey).getUTCDay(); // 0 = Sun, 1 = Mon .. 6 = Sat
  return (utcDay === 0 ? 7 : utcDay) as DayOfWeek;
}

export function getMondayWeekDateKeys(anchorDateKey: string): readonly string[] {
  const dow = getDayOfWeekFromDateKey(anchorDateKey);
  const mondayKey = addDaysToDateKey(anchorDateKey, -(dow - 1));
  return Array.from({ length: 7 }, (_, i) => addDaysToDateKey(mondayKey, i));
}

export function getNextWeekdayDateKey(
  fromDateKey: string,
  targetDayOfWeek: DayOfWeek,
): string {
  const currentDow = getDayOfWeekFromDateKey(fromDateKey);
  let delta = targetDayOfWeek - currentDow;
  if (delta <= 0) {
    delta += 7;
  }
  return addDaysToDateKey(fromDateKey, delta);
}

export function extractDateKeyFromIsoVN(isoOrDateKey: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDateKey)) {
    return isoOrDateKey;
  }
  const parsed = new Date(isoOrDateKey);
  if (Number.isNaN(parsed.getTime())) {
    return isoOrDateKey.slice(0, 10);
  }
  return getTodayDateKeyVN(parsed);
}

/**
 * Exact calendar day difference between target ISO/dateKey and todayDateKey
 * anchored at Vietnam midnight (Asia/Ho_Chi_Minh).
 */
export function diffDaysFromTodayVN(
  isoOrDateKey: string,
  todayDateKey: string,
): number {
  const targetKey = extractDateKeyFromIsoVN(isoOrDateKey);
  const targetUtc = parseDateKeyUtc(targetKey).getTime();
  const todayUtc = parseDateKeyUtc(todayDateKey).getTime();
  return Math.round((targetUtc - todayUtc) / 86_400_000);
}

export function parseHmToMinutes(hm: string): number {
  const [hStr, mStr] = hm.split(":");
  const h = Number.parseInt(hStr ?? "0", 10);
  const m = Number.parseInt(mStr ?? "0", 10);
  const safeH = Number.isFinite(h) ? Math.max(0, Math.min(23, h)) : 0;
  const safeM = Number.isFinite(m) ? Math.max(0, Math.min(59, m)) : 0;
  return safeH * 60 + safeM;
}

export function formatMinutesToHm(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatTimeRange(startTimeHm: string, durationMin: number): string {
  const startMin = parseHmToMinutes(startTimeHm);
  const endMin = startMin + durationMin;
  return `${formatMinutesToHm(startMin)} – ${formatMinutesToHm(endMin)}`;
}

const DAY_OF_WEEK_SHORT: Record<DayOfWeek, string> = {
  1: "T2",
  2: "T3",
  3: "T4",
  4: "T5",
  5: "T6",
  6: "T7",
  7: "CN",
};

const DAY_OF_WEEK_FULL: Record<DayOfWeek, string> = {
  1: "Thứ Hai",
  2: "Thứ Ba",
  3: "Thứ Tư",
  4: "Thứ Năm",
  5: "Thứ Sáu",
  6: "Thứ Bảy",
  7: "Chủ Nhật",
};

export function getDayOfWeekShortLabel(dow: DayOfWeek): string {
  return DAY_OF_WEEK_SHORT[dow];
}

export function getDayOfWeekFullLabel(dow: DayOfWeek): string {
  return DAY_OF_WEEK_FULL[dow];
}

export function formatDateKeyShortVN(dateKey: string): string {
  const [, m, d] = dateKey.split("-");
  return `${d ?? "01"}/${m ?? "01"}`;
}

export function formatDateKeyWithWeekdayVN(dateKey: string): string {
  const dow = getDayOfWeekFromDateKey(dateKey);
  return `${DAY_OF_WEEK_SHORT[dow]}, ${formatDateKeyShortVN(dateKey)}`;
}

const vndFormatter = new Intl.NumberFormat("vi-VN");

export function formatVnd(amount: number): string {
  return `${vndFormatter.format(Math.max(0, Math.round(amount)))}đ`;
}

export function formatShortVnd(amount: number): string {
  const safe = Math.max(0, Math.round(amount));
  if (safe >= 1_000_000) {
    const tr = safe / 1_000_000;
    return `${tr % 1 === 0 ? tr.toFixed(0) : tr.toFixed(2).replace(/0$/, "")}tr`;
  }
  if (safe >= 1_000) {
    return `${Math.round(safe / 1_000)}k`;
  }
  return `${safe}đ`;
}

/**
 * Strips non-digit characters and normalizes leading +84 / 84 Vietnam country code to 0.
 */
export function sanitizeVNPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 0) return "";
  if (digits.startsWith("84") && digits.length >= 10) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

/**
 * Strict URL validator for external reading links.
 * Prepends https:// when protocol is omitted, then permits ONLY http: or https:.
 * Rejects javascript:, data:, blob:, file:, vbscript:, etc.
 */
export function normalizeSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (!parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
