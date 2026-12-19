import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  diffDaysFromTodayVN,
  formatDateKeyShortVN,
  formatShortVnd,
  getCurrentTimeMinutesVN,
  getDayOfWeekFromDateKey,
  getTodayDateKeyVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { useAcademicsOverviewQuery } from "@/queries/use-academics-queries";
import { useRoutineOverviewQuery } from "@/queries/use-routine-queries";
import { useTutoringOverviewQuery } from "@/queries/use-tutoring-queries";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import {
  useNotificationCenterStore,
  type NotificationTargetLink,
  type StoredNotificationCategory,
} from "@/stores/notification-center-store";
import { usePomodoroStore } from "@/stores/pomodoro-store";
import type { QuietHours } from "../../shared/contracts";

export type NotificationBucket = "urgent" | "today" | "activity";

export type NotificationItemKind =
  | "course"
  | "tutoring"
  | "schedule"
  | "deadline"
  | "tuition"
  | "absence"
  | "pomodoro"
  | "system";

export interface NotificationCenterItem {
  readonly id: string;
  readonly bucket: NotificationBucket;
  readonly kind: NotificationItemKind;
  readonly title: string;
  readonly subtitle: string;
  readonly timeLabel: string;
  readonly tag: string;
  readonly tone: "coral" | "gold" | "lime" | "neutral";
  readonly isUrgentForHomeBanner: boolean;
  readonly isRead: boolean;
  readonly sortRank: number;
  readonly target?: NotificationTargetLink;
}

export function getBrowserNotificationPermission():
  | NotificationPermission
  | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

export function isInsideQuietHoursVN(
  nowMin: number,
  quietHours: QuietHours,
): boolean {
  if (!quietHours.enabled) return false;
  const startMin = parseHmToMinutes(quietHours.startHm);
  const endMin = parseHmToMinutes(quietHours.endHm);
  if (startMin === endMin) return false;
  if (startMin > endMin) {
    // Overnight window, e.g. 23:00 -> 06:30
    return nowMin >= startMin || nowMin < endMin;
  }
  return nowMin >= startMin && nowMin < endMin;
}

function formatRelativeTimeAgoVN(epochMs: number, nowMs: number): string {
  const diffMin = Math.max(0, Math.round((nowMs - epochMs) / 60_000));
  if (diffMin < 1) return "Vừa xong";
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return `${diffHours} giờ trước`;
  return "Hôm qua";
}

function formatDueHmFromIso(iso: string): string {
  const match = /T(\d{2}:\d{2})/.exec(iso);
  return match?.[1] ?? "23:59";
}

function formatCountdownLabel(
  startMin: number,
  endMin: number,
  nowMin: number,
  rangeText: string,
): {
  readonly label: string;
  readonly isLive: boolean;
  readonly isSoon60: boolean;
  readonly isPastLong: boolean;
} {
  const minsUntil = startMin - nowMin;
  if (nowMin >= startMin && nowMin <= endMin) {
    return {
      label: `Đang diễn ra · ${rangeText}`,
      isLive: true,
      isSoon60: true,
      isPastLong: false,
    };
  }
  if (minsUntil > 0 && minsUntil <= 60) {
    return {
      label: `Còn ${minsUntil} phút · ${rangeText}`,
      isLive: false,
      isSoon60: true,
      isPastLong: false,
    };
  }
  if (nowMin > endMin + 20) {
    return {
      label: rangeText,
      isLive: false,
      isSoon60: false,
      isPastLong: true,
    };
  }
  return {
    label: rangeText,
    isLive: false,
    isSoon60: false,
    isPastLong: false,
  };
}

export interface DeliverDeviceNotificationInput {
  readonly id?: string;
  readonly title: string;
  readonly body: string;
  readonly category: StoredNotificationCategory;
  readonly tag?: string;
  readonly target?: NotificationTargetLink;
  readonly onNavigate?: (target: NotificationTargetLink) => void;
  readonly skipQuietHours?: boolean;
}

/**
 * Delivers an instant OS notification (via ServiceWorker or Notification API if granted),
 * shows a crisp in-app toast with quick-open action, and records the item in Notification Center.
 */
export async function deliverDeviceNotification(
  input: DeliverDeviceNotificationInput,
): Promise<{ readonly osDelivered: boolean; readonly historyId: string }> {
  const store = useNotificationCenterStore.getState();

  if (!input.skipQuietHours) {
    const nowMin = getCurrentTimeMinutesVN();
    if (isInsideQuietHoursVN(nowMin, store.localPreferences.quietHours)) {
      return { osDelivered: false, historyId: "" };
    }
  }

  const historyId = store.appendHistory({
    id: input.id,
    title: input.title,
    body: input.body,
    category: input.category,
    target: input.target,
  });

  haptics.threshold();

  toast(input.title, {
    description: input.body,
    duration: 6000,
    ...(input.target && input.onNavigate
      ? {
          action: {
            label: "Mở ngay",
            onClick: () => {
              useNotificationCenterStore.getState().markRead(historyId);
              input.onNavigate?.(input.target!);
            },
          },
        }
      : {}),
  });

  let osDelivered = false;
  if (
    typeof window !== "undefined" &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    const targetPath = input.target ? `/?tab=${input.target.tab}` : "/?tab=routine";
    const options: NotificationOptions = {
      body: input.body,
      icon: `${window.location.origin}/pwa-192x192.png`,
      badge: `${window.location.origin}/pwa-monochrome-badge.png`,
      ...(input.tag ? { tag: input.tag } : {}),
      data: { targetPath },
    };

    try {
      if ("serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg?.active) {
          await reg.showNotification(input.title, options);
          osDelivered = true;
        }
      }
      if (!osDelivered) {
        const notif = new Notification(input.title, options);
        notif.onclick = () => {
          window.focus();
          notif.close();
          if (input.target) {
            input.onNavigate?.(input.target);
          }
        };
        osDelivered = true;
      }
    } catch {
      osDelivered = false;
    }
  }

  return { osDelivered, historyId };
}

export async function enableLocalNotifications(): Promise<{
  readonly ok: boolean;
  readonly permission: NotificationPermission | "unsupported";
  readonly message: string;
}> {
  let permission = getBrowserNotificationPermission();
  if (permission === "default" && typeof Notification !== "undefined") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = Notification.permission;
    }
  }

  useNotificationCenterStore.getState().updateLocalPreferences({ enabled: true });

  if (permission === "granted") {
    return {
      ok: true,
      permission,
      message: "Đã bật thông báo nhắc lịch trên thiết bị này",
    };
  }
  if (permission === "denied") {
    return {
      ok: true,
      permission,
      message:
        "Đã bật nhắc trong ứng dụng (trình duyệt đang chặn thông báo ngoài màn hình)",
    };
  }
  return {
    ok: true,
    permission,
    message: "Đã bật nhắc lịch trong ứng dụng",
  };
}

export function disableLocalNotifications(): void {
  useNotificationCenterStore.getState().updateLocalPreferences({ enabled: false });
}

export async function sendLocalTestNotification(
  onNavigate?: (target: NotificationTargetLink) => void,
): Promise<{ readonly osDelivered: boolean }> {
  if (
    typeof Notification !== "undefined" &&
    Notification.permission === "default"
  ) {
    try {
      await Notification.requestPermission();
    } catch {
      // Ignore permission prompt error
    }
  }

  const res = await deliverDeviceNotification({
    title: "Chuông thông báo Tanage hoạt động!",
    body: "Các nhắc lịch học, ca dạy, deadline và Pomodoro sẽ hiển thị ngay tại đây.",
    category: "system",
    tag: "tanage-local-test",
    target: { tab: "schedule" },
    onNavigate,
    skipQuietHours: true,
  });

  return { osDelivered: res.osDelivered };
}

export interface NotificationCenterViewModel {
  readonly items: readonly NotificationCenterItem[];
  readonly urgentItems: readonly NotificationCenterItem[];
  readonly todayItems: readonly NotificationCenterItem[];
  readonly activityItems: readonly NotificationCenterItem[];
  readonly urgentBannerItems: readonly NotificationCenterItem[];
  readonly unreadCount: number;
  readonly dismissedCount: number;
  readonly hasHistory: boolean;
  readonly markRead: (id: string) => void;
  readonly markAllRead: () => void;
  readonly dismissItem: (id: string) => void;
  readonly restoreDismissed: () => void;
  readonly clearHistory: () => void;
}

/**
 * Reactive unified Notification Center model shared by:
 * - Header Bell unread badge (`AppShell`)
 * - 2-Tab Notification Center drawer (`PushNotificationDrawer`)
 * - Home Screen Smart Reminder Banner (`RoutineView`)
 */
const EMPTY_NOTIFICATION_COMPUTED = {
  items: [] as readonly NotificationCenterItem[],
  urgentItems: [] as readonly NotificationCenterItem[],
  todayItems: [] as readonly NotificationCenterItem[],
  activityItems: [] as readonly NotificationCenterItem[],
  urgentBannerItems: [] as readonly NotificationCenterItem[],
  unreadCount: 0,
  dismissedCount: 0,
};

export function useNotificationCenter(
  enabled = true,
): NotificationCenterViewModel {
  const [minuteTick, setMinuteTick] = useState(() =>
    Math.floor(Date.now() / 60_000),
  );

  useEffect(() => {
    if (!enabled) return undefined;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setMinuteTick(Math.floor(Date.now() / 60_000));
      }
    }, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setMinuteTick(Math.floor(Date.now() / 60_000));
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled]);

  const today = getTodayDateKeyVN();
  const todayDow = getDayOfWeekFromDateKey(today);

  const routineQuery = useRoutineOverviewQuery(today);
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const readIds = useNotificationCenterStore((s) => s.readIds);
  const dismissedIds = useNotificationCenterStore((s) => s.dismissedIds);
  const historyLog = useNotificationCenterStore((s) => s.historyLog);
  const markRead = useNotificationCenterStore((s) => s.markRead);
  const markManyRead = useNotificationCenterStore((s) => s.markManyRead);
  const dismissNotification = useNotificationCenterStore(
    (s) => s.dismissNotification,
  );
  const restoreDismissed = useNotificationCenterStore((s) => s.restoreDismissed);
  const clearHistory = useNotificationCenterStore((s) => s.clearHistory);

  const computed = useMemo(() => {
    if (!enabled) return EMPTY_NOTIFICATION_COMPUTED;
    // Touch minuteTick so memo refreshes every 60s cleanly
    const nowMs = minuteTick > 0 ? Date.now() : Date.now();
    const nowMin = getCurrentTimeMinutesVN(new Date(nowMs));
    const allRaw: NotificationCenterItem[] = [];

    // 1. University Courses today
    const courses = academicsQuery.data?.courses ?? [];
    for (const c of courses) {
      if (c.dayOfWeek !== todayDow) continue;
      const startMin = parseHmToMinutes(c.startTimeHm);
      const endMin = Math.max(startMin + 45, parseHmToMinutes(c.endTimeHm));
      const range = `${c.startTimeHm} – ${c.endTimeHm}`;
      const status = formatCountdownLabel(startMin, endMin, nowMin, range);
      const checkedToday = c.lastCheckInDateKey === today;
      if (status.isPastLong || (checkedToday && nowMin > endMin)) continue;

      const id = `notif:course:${today}:${c.id}`;
      const isUrgent = status.isSoon60;
      allRaw.push({
        id,
        bucket: isUrgent ? "urgent" : "today",
        kind: "course",
        title: `${c.code} · ${c.name}`,
        subtitle: c.room
          ? `Phòng ${c.room}${c.bringNote ? ` · Mang: ${c.bringNote}` : ""}`
          : c.bringNote || "Lịch học hôm nay",
        timeLabel: status.label,
        tag: status.isLive ? "Đang học" : "Môn học",
        tone: isUrgent ? "lime" : "neutral",
        isUrgentForHomeBanner: isUrgent,
        isRead: readIds[id] !== undefined,
        sortRank: isUrgent ? 100 + Math.max(0, startMin - nowMin) : 400 + startMin,
        target: {
          tab: "academics",
          subTab: "schedule",
          dayOfWeek: c.dayOfWeek,
          entityKind: "course",
          entityId: c.id,
        },
      });
    }

    // 2. Tutoring Sessions today (not completed)
    const sessions = tutoringQuery.data?.tutoringSessions ?? [];
    const classes = tutoringQuery.data?.tutoringClasses ?? [];
    const classMap = new Map(classes.map((c) => [c.id, c]));

    for (const s of sessions) {
      if (s.dateKey !== today || s.status === "completed") continue;
      const cls = classMap.get(s.classId);
      const startMin = parseHmToMinutes(s.startTimeHm);
      const endMin = startMin + Math.max(30, s.durationMin);
      const status = formatCountdownLabel(startMin, endMin, nowMin, s.startTimeHm);
      if (status.isPastLong) continue;

      const id = `notif:tutoring:${today}:${s.id}`;
      const isUrgent = status.isSoon60;
      allRaw.push({
        id,
        bucket: isUrgent ? "urgent" : "today",
        kind: "tutoring",
        title: cls ? `Dạy ${cls.studentName}` : s.topic,
        subtitle: [cls?.subject, s.topic, s.mode].filter(Boolean).join(" · "),
        timeLabel: status.label,
        tag: s.status === "makeup_pending" ? "Dạy bù" : "Ca dạy",
        tone: isUrgent ? "gold" : "neutral",
        isUrgentForHomeBanner: isUrgent,
        isRead: readIds[id] !== undefined,
        sortRank: isUrgent ? 90 + Math.max(0, startMin - nowMin) : 420 + startMin,
        target: {
          tab: "tutoring",
          subTab: "schedule",
          dateKey: s.dateKey,
          entityKind: "tutoringSession",
          entityId: s.id,
        },
      });
    }

    // 3. Personal TimeBlocks today (not completed)
    const blocks = routineQuery.data?.timeBlocks ?? [];
    for (const b of blocks) {
      if (b.completed) continue;
      const startMin = parseHmToMinutes(b.startTimeHm);
      const endMin = startMin + Math.max(15, b.durationMin);
      const status = formatCountdownLabel(startMin, endMin, nowMin, b.startTimeHm);
      if (status.isPastLong) continue;

      const id = `notif:block:${today}:${b.id}`;
      const isUrgent = status.isSoon60;
      allRaw.push({
        id,
        bucket: isUrgent ? "urgent" : "today",
        kind: "schedule",
        title: b.title,
        subtitle: b.note || "Khung giờ lịch trình hôm nay",
        timeLabel: status.label,
        tag: status.isLive ? "Đang làm" : "Lịch trình",
        tone: isUrgent ? "lime" : "neutral",
        isUrgentForHomeBanner: isUrgent,
        isRead: readIds[id] !== undefined,
        sortRank: isUrgent ? 110 + Math.max(0, startMin - nowMin) : 450 + startMin,
        target: {
          tab: "schedule",
          subTab: "day",
          dateKey: b.dateKey,
          entityKind: "timeBlock",
          entityId: b.id,
        },
      });
    }

    // 4. Deadlines & Exams (overdue, due today, or within 3 days)
    const deadlines = academicsQuery.data?.deadlines ?? [];
    for (const d of deadlines) {
      if (d.status === "completed") continue;
      const diff = diffDaysFromTodayVN(d.dueDate, today);
      if (diff > 3) continue;

      const id = `notif:deadline:${d.id}:${d.dueDate.slice(0, 10)}`;
      const isOverdueOrToday = diff <= 0;
      const dueHm = formatDueHmFromIso(d.dueDate);
      const timeLabel =
        diff < 0
          ? `Quá hạn ${Math.abs(diff)} ngày`
          : diff === 0
            ? `Hạn hôm nay · ${dueHm}`
            : `Còn ${diff} ngày (${formatDateKeyShortVN(d.dueDate.slice(0, 10))})`;

      allRaw.push({
        id,
        bucket: isOverdueOrToday ? "urgent" : "today",
        kind: "deadline",
        title: d.title,
        subtitle: d.courseName || "Học vụ",
        timeLabel,
        tag: d.kind === "exam" ? "Kỳ thi" : "Deadline",
        tone: isOverdueOrToday ? "coral" : "gold",
        isUrgentForHomeBanner: isOverdueOrToday,
        isRead: readIds[id] !== undefined,
        sortRank: isOverdueOrToday ? 20 + diff : 600 + diff,
        target: {
          tab: "academics",
          subTab: "deadlines",
          entityKind: "deadline",
          entityId: d.id,
        },
      });
    }

    // 5. Unpaid Tuition / Completed Tutoring Cycle
    for (const cls of classes) {
      const hasUnpaid = cls.unpaidAmount > 0;
      const cycleDone = cls.cycleLength > 0 && cls.taughtInCycle >= cls.cycleLength;
      if (!hasUnpaid && !cycleDone) continue;

      const id = `notif:tuition:${cls.id}:${cls.unpaidAmount}:${cls.taughtInCycle}`;
      allRaw.push({
        id,
        bucket: "urgent",
        kind: "tuition",
        title: `Thu học phí · ${cls.studentName}`,
        subtitle: `${cls.subject} · Đã dạy ${cls.taughtInCycle}/${cls.cycleLength} buổi`,
        timeLabel: hasUnpaid
          ? `Chờ thu ${formatShortVnd(cls.unpaidAmount)}`
          : "Đã đủ chu kỳ buổi dạy",
        tag: "Học phí",
        tone: "gold",
        isUrgentForHomeBanner: false,
        isRead: readIds[id] !== undefined,
        sortRank: 240,
        target: {
          tab: "tutoring",
          subTab: "classes",
          entityKind: "tutoringClass",
          entityId: cls.id,
        },
      });
    }

    // 6. Course Absence Ceiling Warnings
    for (const c of courses) {
      const threshold = Math.max(1, c.maxAllowedAbsences - 1);
      if (c.absentCount < threshold) continue;
      const exceeded = c.absentCount >= c.maxAllowedAbsences;
      const id = `notif:absence:${c.id}:${c.absentCount}`;
      allRaw.push({
        id,
        bucket: "urgent",
        kind: "absence",
        title: exceeded
          ? `Chạm trần nghỉ · ${c.name}`
          : `Sát giới hạn nghỉ · ${c.name}`,
        subtitle: `${c.code} · Đã nghỉ ${c.absentCount}/${c.maxAllowedAbsences} buổi cho phép`,
        timeLabel: exceeded ? "Không nên nghỉ thêm" : "Còn tối đa 1 buổi",
        tag: "Chuyên cần",
        tone: "coral",
        isUrgentForHomeBanner: false,
        isRead: readIds[id] !== undefined,
        sortRank: 220,
        target: {
          tab: "academics",
          subTab: "schedule",
          dayOfWeek: c.dayOfWeek,
          entityKind: "course",
          entityId: c.id,
        },
      });
    }

    // 7. Recent Delivered Local / Pomodoro / Test Notifications (last 48h)
    const activityCutoff = nowMs - 48 * 60 * 60 * 1000;
    for (const entry of historyLog) {
      if (entry.createdAtMs < activityCutoff) continue;
      allRaw.push({
        id: entry.id,
        bucket: "activity",
        kind: entry.category,
        title: entry.title,
        subtitle: entry.body,
        timeLabel: formatRelativeTimeAgoVN(entry.createdAtMs, nowMs),
        tag:
          entry.category === "pomodoro"
            ? "Pomodoro"
            : entry.category === "system"
              ? "Hệ thống"
              : "Đã nhắc",
        tone: entry.category === "pomodoro" ? "lime" : "neutral",
        isUrgentForHomeBanner: false,
        isRead: readIds[entry.id] !== undefined,
        sortRank: 900 + Math.round((nowMs - entry.createdAtMs) / 60_000),
        target: entry.target,
      });
    }

    let dismissedCount = 0;
    const visible: NotificationCenterItem[] = [];
    for (const item of allRaw) {
      if (dismissedIds[item.id] !== undefined) {
        dismissedCount += 1;
        continue;
      }
      visible.push(item);
    }

    visible.sort((a, b) => a.sortRank - b.sortRank);

    const urgentItems = visible.filter((i) => i.bucket === "urgent");
    const todayItems = visible.filter((i) => i.bucket === "today");
    const activityItems = visible.filter((i) => i.bucket === "activity");
    const urgentBannerItems = visible.filter((i) => i.isUrgentForHomeBanner);
    const unreadCount = visible.reduce((acc, i) => acc + (i.isRead ? 0 : 1), 0);

    return {
      items: visible,
      urgentItems,
      todayItems,
      activityItems,
      urgentBannerItems,
      unreadCount,
      dismissedCount,
    };
  }, [
    academicsQuery.data?.courses,
    academicsQuery.data?.deadlines,
    dismissedIds,
    enabled,
    historyLog,
    minuteTick,
    readIds,
    routineQuery.data?.timeBlocks,
    today,
    todayDow,
    tutoringQuery.data?.tutoringClasses,
    tutoringQuery.data?.tutoringSessions,
  ]);

  const markAllRead = useCallback(() => {
    const unreadIds = computed.items
      .filter((item) => !item.isRead)
      .map((item) => item.id);
    markManyRead(unreadIds);
  }, [computed.items, markManyRead]);

  return useMemo(
    () => ({
      ...computed,
      hasHistory: historyLog.length > 0,
      markRead,
      markAllRead,
      dismissItem: dismissNotification,
      restoreDismissed,
      clearHistory,
    }),
    [
      clearHistory,
      computed,
      dismissNotification,
      historyLog.length,
      markAllRead,
      markRead,
      restoreDismissed,
    ],
  );
}

/**
 * Foreground Local Reminder Scheduler (mounted once in AppShell):
 * - In Local mode ("loopback") when local notifications are enabled, checks every 30s
 *   and delivers OS + in-app alerts for upcoming classes, tutoring sessions, time blocks,
 *   imminent deadlines, and completed Pomodoro sessions (respecting Quiet Hours & dedupe).
 */
export function useLocalNotificationScheduler(
  onNavigate?: (target: NotificationTargetLink) => void,
): void {
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const localPrefs = useNotificationCenterStore((s) => s.localPreferences);
  const lastCreditedPomoId = usePomodoroStore((s) => s.lastCreditedSessionId);
  const pomoFocusLabel = usePomodoroStore((s) => s.focusLabel);

  const today = getTodayDateKeyVN();
  const todayDow = getDayOfWeekFromDateKey(today);
  const routineQuery = useRoutineOverviewQuery(today);
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;

  // Track Pomodoro completion transitions so we notify once per finished session
  const prevCreditedPomoRef = useRef<string | null>(lastCreditedPomoId);
  useEffect(() => {
    if (
      lastCreditedPomoId &&
      prevCreditedPomoRef.current !== null &&
      lastCreditedPomoId !== prevCreditedPomoRef.current
    ) {
      const store = useNotificationCenterStore.getState();
      const shouldFireLocal =
        syncTransportMode === "loopback" &&
        store.localPreferences.enabled &&
        store.localPreferences.pomodoroPushEnabled;

      if (shouldFireLocal) {
        void deliverDeviceNotification({
          id: `notif:pomo:${lastCreditedPomoId}`,
          title: "Hoàn thành phiên tập trung Pomodoro!",
          body: `Bạn vừa hoàn tất phiên "${pomoFocusLabel || "Tập trung sâu"}". Hãy nghỉ ngắn vài phút nhé.`,
          category: "pomodoro",
          tag: `pomo-${lastCreditedPomoId}`,
          target: { tab: "routine" },
          onNavigate: onNavigateRef.current,
          skipQuietHours: true,
        });
      }
    }
    prevCreditedPomoRef.current = lastCreditedPomoId;
  }, [lastCreditedPomoId, pomoFocusLabel, syncTransportMode]);

  useEffect(() => {
    if (syncTransportMode !== "loopback" || !localPrefs.enabled) {
      return undefined;
    }

    const evaluateNow = () => {
      const store = useNotificationCenterStore.getState();
      const prefs = store.localPreferences;
      if (!prefs.enabled) return;

      const now = new Date();
      const todayKey = getTodayDateKeyVN(now);
      const nowMin = getCurrentTimeMinutesVN(now);
      if (isInsideQuietHoursVN(nowMin, prefs.quietHours)) {
        return;
      }

      const leadMin = prefs.preClassLeadMinutes;

      // 1. Courses today
      const courses = academicsQuery.data?.courses ?? [];
      for (const c of courses) {
        if (c.dayOfWeek !== todayDow) continue;
        const startMin = parseHmToMinutes(c.startTimeHm);
        const minsUntil = startMin - nowMin;
        if (minsUntil >= -2 && minsUntil <= leadMin) {
          const dedupeKey = `local:course:${todayKey}:${c.id}:${c.startTimeHm}`;
          if (store.hasReminderFired(dedupeKey)) continue;
          store.markReminderFired(dedupeKey);
          void deliverDeviceNotification({
            title:
              minsUntil <= 0
                ? `Đến giờ học: ${c.name}`
                : `Sắp học (${minsUntil}p): ${c.name}`,
            body: `${c.code} · ${c.startTimeHm}${c.room ? ` · Phòng ${c.room}` : ""}`,
            category: "course",
            tag: dedupeKey,
            target: {
              tab: "academics",
              subTab: "schedule",
              dayOfWeek: c.dayOfWeek,
              entityKind: "course",
              entityId: c.id,
            },
            onNavigate: onNavigateRef.current,
          });
        }
      }

      // 2. Tutoring sessions today
      const sessions = tutoringQuery.data?.tutoringSessions ?? [];
      const classes = tutoringQuery.data?.tutoringClasses ?? [];
      const clsMap = new Map(classes.map((c) => [c.id, c]));
      for (const s of sessions) {
        if (s.dateKey !== todayKey || s.status === "completed") continue;
        const startMin = parseHmToMinutes(s.startTimeHm);
        const minsUntil = startMin - nowMin;
        if (minsUntil >= -2 && minsUntil <= leadMin) {
          const dedupeKey = `local:tutoring:${todayKey}:${s.id}:${s.startTimeHm}`;
          if (store.hasReminderFired(dedupeKey)) continue;
          store.markReminderFired(dedupeKey);
          const cls = clsMap.get(s.classId);
          void deliverDeviceNotification({
            title:
              minsUntil <= 0
                ? `Đến giờ dạy: ${cls?.studentName ?? s.topic}`
                : `Sắp dạy (${minsUntil}p): ${cls?.studentName ?? s.topic}`,
            body: `${s.startTimeHm} · ${s.mode} · ${s.topic}`,
            category: "tutoring",
            tag: dedupeKey,
            target: {
              tab: "tutoring",
              subTab: "schedule",
              dateKey: s.dateKey,
              entityKind: "tutoringSession",
              entityId: s.id,
            },
            onNavigate: onNavigateRef.current,
          });
        }
      }

      // 3. Personal time blocks today
      const blocks = routineQuery.data?.timeBlocks ?? [];
      for (const b of blocks) {
        if (b.completed) continue;
        const startMin = parseHmToMinutes(b.startTimeHm);
        const minsUntil = startMin - nowMin;
        if (minsUntil >= -2 && minsUntil <= leadMin) {
          const dedupeKey = `local:block:${todayKey}:${b.id}:${b.startTimeHm}`;
          if (store.hasReminderFired(dedupeKey)) continue;
          store.markReminderFired(dedupeKey);
          void deliverDeviceNotification({
            title:
              minsUntil <= 0
                ? `Đến giờ: ${b.title}`
                : `Sắp tới (${minsUntil}p): ${b.title}`,
            body: `${b.startTimeHm}${b.note ? ` · ${b.note}` : ""}`,
            category: "schedule",
            tag: dedupeKey,
            target: {
              tab: "schedule",
              subTab: "day",
              dateKey: b.dateKey,
              entityKind: "timeBlock",
              entityId: b.id,
            },
            onNavigate: onNavigateRef.current,
          });
        }
      }

      // 4. Deadlines due today (notify once per day when alerts enabled)
      if (prefs.deadlineAndTuitionAlerts) {
        const deadlines = academicsQuery.data?.deadlines ?? [];
        for (const d of deadlines) {
          if (d.status === "completed") continue;
          const diff = diffDaysFromTodayVN(d.dueDate, todayKey);
          if (diff === 0 || diff < 0) {
            const dedupeKey = `local:deadline:${todayKey}:${d.id}`;
            if (store.hasReminderFired(dedupeKey)) continue;
            store.markReminderFired(dedupeKey);
            void deliverDeviceNotification({
              title:
                diff < 0
                  ? `Quá hạn: ${d.title}`
                  : `Hạn hôm nay: ${d.title}`,
              body: `${d.courseName} · Hạn lúc ${formatDueHmFromIso(d.dueDate)}`,
              category: "deadline",
              tag: dedupeKey,
              target: {
                tab: "academics",
                subTab: "deadlines",
                entityKind: "deadline",
                entityId: d.id,
              },
              onNavigate: onNavigateRef.current,
            });
          }
        }
      }
    };

    evaluateNow();
    const timer = window.setInterval(evaluateNow, 30_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        evaluateNow();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    academicsQuery.data?.courses,
    academicsQuery.data?.deadlines,
    localPrefs.enabled,
    routineQuery.data?.timeBlocks,
    syncTransportMode,
    todayDow,
    tutoringQuery.data?.tutoringClasses,
    tutoringQuery.data?.tutoringSessions,
  ]);
}
