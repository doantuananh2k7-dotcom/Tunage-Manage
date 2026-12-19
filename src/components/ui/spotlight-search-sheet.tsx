import {
  forwardRef,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { TouchEvent as ReactTouchEvent } from "react";
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CalendarDays,
  GraduationCap,
  Search,
  Wallet,
  X,
} from "lucide-react";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import type { TabId } from "@/app/shell/tabs";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { cn } from "@/lib/cn";
import {
  formatDateKeyShortVN,
  formatDateKeyWithWeekdayVN,
  formatVnd,
  getDayOfWeekFromDateKey,
  getDayOfWeekShortLabel,
} from "@/lib/date-vn";
import { useGestureLock } from "@/lib/gesture-arbiter";
import { haptics } from "@/lib/haptics";
import {
  formatRecurringSlotsSummary,
  getClassRecurringSlots,
  isSessionRemainingInCurrentWeek,
} from "@/lib/tutoring-schedule";
import { useVietnamClock } from "@/pwa/useVietnamClock";
import { useAcademicsOverviewQuery } from "@/queries/use-academics-queries";
import {
  useAllExpensesQuery,
  useAllTimeBlocksQuery,
} from "@/queries/use-routine-queries";
import { useTutoringOverviewQuery } from "@/queries/use-tutoring-queries";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type { DeepLinkEntityKind } from "@/stores/ui-shell-store";
import type { DayOfWeek } from "@/types/domain";

export type SpotlightFilterChip =
  | "all"
  | "today"
  | "absence_risk"
  | "unpaid_tuition";

export interface SpotlightSearchResult {
  readonly id: string;
  readonly tab: TabId;
  readonly subTab?: string;
  readonly dateKey?: string;
  readonly dayOfWeek?: DayOfWeek;
  readonly entityKind: DeepLinkEntityKind;
  readonly entityId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string;
  readonly badgeTone: "lime" | "gold" | "coral" | "muted";
}

export interface SpotlightSearchSheetHandle {
  readonly openWithSyncFocus: () => void;
  readonly close: () => void;
}

export interface SpotlightSearchSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onNavigateResult: (result: SpotlightSearchResult) => void;
}

type SpotlightGroupId =
  | "tutoring_classes"
  | "tutoring_sessions"
  | "academics"
  | "schedule"
  | "expenses";

interface SpotlightResultGroup {
  readonly id: SpotlightGroupId;
  readonly label: string;
  readonly defaultLimit: number;
  readonly items: readonly SpotlightSearchResult[];
}

const MAX_ITEMS_PER_EXPANDED_GROUP = 20;

const FILTER_CHIPS: readonly {
  readonly id: SpotlightFilterChip;
  readonly label: string;
}[] = [
  { id: "today", label: "Hôm nay" },
  { id: "absence_risk", label: "Sát trần nghỉ học" },
  { id: "unpaid_tuition", label: "Chưa thu học phí" },
] as const;

const PULL_TRIGGER_PX = 56;
const PULL_MAX_PX = 96;

export function usePullToSearch(
  scrollRef: React.RefObject<HTMLElement | null>,
  onTriggerSyncOpen: () => void,
  disabled = false,
) {
  const { lockRef, acquireLock, releaseLock, notifyGestureActivity } =
    useGestureLock();

  const [isPulling, setIsPulling] = useState(false);
  const [isPullReady, setIsPullReady] = useState(false);
  const pullIndicatorRef = useRef<HTMLDivElement | null>(null);
  const canPullRef = useRef(false);
  const startPointRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pullDistanceRef = useRef(0);
  const thresholdCrossedRef = useRef(false);
  const ownsLockRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);

  const applyIndicatorHeight = useCallback((px: number) => {
    const clamped = Math.min(52, Math.max(0, px));
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
    }
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      const el = pullIndicatorRef.current;
      if (el) {
        el.style.height = `${clamped}px`;
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  const resetPull = useCallback(() => {
    canPullRef.current = false;
    pullDistanceRef.current = 0;
    thresholdCrossedRef.current = false;
    applyIndicatorHeight(0);
    setIsPulling(false);
    setIsPullReady(false);
    if (ownsLockRef.current) {
      ownsLockRef.current = false;
      releaseLock("pull-search");
    }
  }, [applyIndicatorHeight, releaseLock]);

  const onTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      if (disabled || event.touches.length !== 1) {
        canPullRef.current = false;
        return;
      }
      const scroller = scrollRef.current;
      const atTop = scroller ? scroller.scrollTop <= 0 : false;
      if (!atTop || lockRef.current !== "idle") {
        canPullRef.current = false;
        return;
      }
      const touch = event.touches[0]!;
      canPullRef.current = true;
      startPointRef.current = { x: touch.clientX, y: touch.clientY };
      pullDistanceRef.current = 0;
      thresholdCrossedRef.current = false;
    },
    [disabled, lockRef, scrollRef],
  );

  const onTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      if (!canPullRef.current || event.touches.length !== 1) return;

      const scroller = scrollRef.current;
      if (!scroller || scroller.scrollTop > 0) {
        resetPull();
        return;
      }

      const touch = event.touches[0]!;
      const dx = touch.clientX - startPointRef.current.x;
      const dy = touch.clientY - startPointRef.current.y;

      if (dy <= 0) {
        if (pullDistanceRef.current > 0) {
          pullDistanceRef.current = 0;
          applyIndicatorHeight(0);
          setIsPulling(false);
          setIsPullReady(false);
        }
        return;
      }

      if (dy <= Math.abs(dx) * 1.5) {
        return;
      }

      if (!ownsLockRef.current) {
        if (!acquireLock("pull-search")) {
          canPullRef.current = false;
          return;
        }
        ownsLockRef.current = true;
      }

      notifyGestureActivity();
      const damped = Math.min(PULL_MAX_PX, Math.round(dy * 0.56));
      const wasPulling = pullDistanceRef.current > 0;
      pullDistanceRef.current = damped;
      applyIndicatorHeight(damped);

      if (!wasPulling && damped > 0) {
        setIsPulling(true);
      }

      if (damped >= PULL_TRIGGER_PX && !thresholdCrossedRef.current) {
        thresholdCrossedRef.current = true;
        setIsPullReady(true);
        haptics.threshold();
      } else if (damped < PULL_TRIGGER_PX && thresholdCrossedRef.current) {
        thresholdCrossedRef.current = false;
        setIsPullReady(false);
      }
    },
    [acquireLock, applyIndicatorHeight, notifyGestureActivity, resetPull, scrollRef],
  );

  const onTouchEnd = useCallback(() => {
    const triggered =
      canPullRef.current && pullDistanceRef.current >= PULL_TRIGGER_PX;
    resetPull();
    if (triggered) {
      onTriggerSyncOpen();
    }
  }, [onTriggerSyncOpen, resetPull]);

  const onTouchCancel = useCallback(() => {
    resetPull();
  }, [resetPull]);

  const pullHandlers = useMemo(
    () => ({
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel,
    }),
    [onTouchCancel, onTouchEnd, onTouchMove, onTouchStart],
  );

  return {
    pullDistance: isPullReady ? PULL_TRIGGER_PX : isPulling ? 1 : 0,
    isPulling,
    isPullReady,
    pullIndicatorRef,
    pullHandlers,
  };
}

function normalizeVietnameseSearch(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function renderSpotlightTabIcon(tab: TabId) {
  switch (tab) {
    case "routine":
      return <CalendarClock className="h-4 w-4" aria-hidden="true" />;
    case "schedule":
      return <CalendarDays className="h-4 w-4" aria-hidden="true" />;
    case "academics":
      return <BookOpen className="h-4 w-4" aria-hidden="true" />;
    case "tutoring":
      return <GraduationCap className="h-4 w-4" aria-hidden="true" />;
  }
}

interface SpotlightSearchResultsProps {
  readonly query: string;
  readonly activeFilter: SpotlightFilterChip;
  readonly onResetFilter: () => void;
  readonly onSelectResult: (result: SpotlightSearchResult) => void;
}

/**
 * Mounted strictly while Spotlight is open so closed Spotlight never subscribes
 * to all-table IndexedDB queries or recomputes Vietnamese search indexes.
 */
const SpotlightSearchResults = memo(function SpotlightSearchResults({
  query,
  activeFilter,
  onResetFilter,
  onSelectResult,
}: SpotlightSearchResultsProps) {
  const deferredQuery = useDeferredValue(query);
  const timeBlocksQuery = useAllTimeBlocksQuery(true);
  const expensesQuery = useAllExpensesQuery(true);
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const { clock } = useVietnamClock();
  const today = clock.isoDateKey;
  const [expandedGroups, setExpandedGroups] = useState<
    Partial<Record<SpotlightGroupId, boolean>>
  >({});

  const timeBlocks = timeBlocksQuery.data ?? [];
  const expenses = expensesQuery.data ?? [];
  const courses = academicsQuery.data?.courses ?? [];
  const deadlines = academicsQuery.data?.deadlines ?? [];
  const tutoringClasses = tutoringQuery.data?.tutoringClasses ?? [];
  const tutoringSessions = tutoringQuery.data?.tutoringSessions ?? [];

  useEffect(() => {
    setExpandedGroups({});
  }, [activeFilter, deferredQuery]);

  const resultGroups = useMemo<readonly SpotlightResultGroup[]>(() => {
    const todayDow = getDayOfWeekFromDateKey(today);
    const normQuery = normalizeVietnameseSearch(deferredQuery.trim());
    const matches = (haystack: string): boolean => {
      if (!normQuery) return true;
      return normalizeVietnameseSearch(haystack).includes(normQuery);
    };

    const classMap = new Map(tutoringClasses.map((c) => [c.id, c]));

    const tutoringClassItems: SpotlightSearchResult[] = [];
    const tutoringSessionItems: SpotlightSearchResult[] = [];
    const academicItems: SpotlightSearchResult[] = [];
    const scheduleItems: SpotlightSearchResult[] = [];
    const expenseItems: SpotlightSearchResult[] = [];

    // 1. Tutoring: Classes & Current-Week Remaining Sessions (Today -> Sunday ONLY)
    if (
      activeFilter === "all" ||
      activeFilter === "today" ||
      activeFilter === "unpaid_tuition"
    ) {
      for (const cls of tutoringClasses) {
        if (activeFilter === "unpaid_tuition" && cls.unpaidAmount <= 0) continue;
        if (activeFilter === "today") continue;
        const recurringSummary = formatRecurringSlotsSummary(
          getClassRecurringSlots(cls),
        );
        if (
          matches(
            `${cls.studentName} ${cls.subject} ${cls.phone} ${recurringSummary}`,
          )
        ) {
          tutoringClassItems.push({
            id: `res-cls-${cls.id}`,
            tab: "tutoring",
            subTab: activeFilter === "unpaid_tuition" ? "classes" : "schedule",
            entityKind: "tutoringClass",
            entityId: cls.id,
            title: `${cls.studentName} — ${cls.subject}`,
            subtitle: [
              recurringSummary,
              `Buổi ${cls.taughtInCycle}/${cls.cycleLength}`,
              cls.unpaidAmount > 0
                ? `Chờ thu ${formatVnd(cls.unpaidAmount)}`
                : "Đã thu",
            ]
              .filter(Boolean)
              .join(" · "),
            badge: cls.unpaidAmount > 0 ? "Chờ thu" : "Lớp dạy",
            badgeTone: cls.unpaidAmount > 0 ? "gold" : "lime",
          });
        }
      }

      if (activeFilter !== "unpaid_tuition") {
        const weeklySessions = tutoringSessions
          .filter((ses) => {
            if (!isSessionRemainingInCurrentWeek(ses, today)) return false;
            if (activeFilter === "today" && ses.dateKey !== today) return false;
            return true;
          })
          .sort((a, b) =>
            `${a.dateKey}${a.startTimeHm}`.localeCompare(
              `${b.dateKey}${b.startTimeHm}`,
            ),
          );

        for (const ses of weeklySessions) {
          const cls = classMap.get(ses.classId);
          const name = cls?.studentName ?? "Học viên";
          const subject = cls?.subject ?? "";
          if (
            matches(
              `${name} ${subject} ${ses.topic} ${ses.sessionNote} ${ses.mode} ${ses.startTimeHm}`,
            )
          ) {
            const isTodaySession = ses.dateKey === today;
            tutoringSessionItems.push({
              id: `res-ses-${ses.id}`,
              tab: "tutoring",
              subTab: "schedule",
              dateKey: ses.dateKey,
              entityKind: "tutoringSession",
              entityId: ses.id,
              title: `Ca dạy: ${name}`,
              subtitle: `${isTodaySession ? "Hôm nay" : formatDateKeyWithWeekdayVN(ses.dateKey)} · ${ses.startTimeHm} · ${ses.topic}`,
              badge:
                ses.status === "makeup_pending"
                  ? "Dạy bù"
                  : isTodaySession
                    ? "Hôm nay"
                    : "Tuần này",
              badgeTone:
                ses.status === "makeup_pending"
                  ? "coral"
                  : isTodaySession
                    ? "lime"
                    : "gold",
            });
          }
        }
      }
    }

    // 2. Academics: Courses & Deadlines
    if (
      activeFilter === "all" ||
      activeFilter === "today" ||
      activeFilter === "absence_risk"
    ) {
      for (const course of courses) {
        const isAtRisk = course.absentCount >= course.maxAllowedAbsences - 1;
        if (activeFilter === "absence_risk" && !isAtRisk) continue;
        if (activeFilter === "today" && course.dayOfWeek !== todayDow) continue;
        if (
          matches(
            `${course.name} ${course.code} ${course.room} ${course.lecturer} ${course.bringNote}`,
          )
        ) {
          academicItems.push({
            id: `res-crs-${course.id}`,
            tab: "academics",
            subTab: "schedule",
            dayOfWeek: course.dayOfWeek,
            entityKind: "course",
            entityId: course.id,
            title: `${course.code} — ${course.name}`,
            subtitle: `${getDayOfWeekShortLabel(course.dayOfWeek)} · ${course.startTimeHm} · ${course.room || "Chưa ghi phòng"} · Nghỉ ${course.absentCount}/${course.maxAllowedAbsences}`,
            badge: isAtRisk ? "Sát trần nghỉ" : "Môn học",
            badgeTone: isAtRisk ? "coral" : "lime",
          });
        }
      }

      if (activeFilter !== "absence_risk") {
        for (const dl of deadlines) {
          if (activeFilter === "today" && !dl.dueDate.startsWith(today)) {
            continue;
          }
          if (matches(`${dl.title} ${dl.courseName} ${dl.kind}`)) {
            academicItems.push({
              id: `res-dl-${dl.id}`,
              tab: "academics",
              subTab: "deadlines",
              entityKind: "deadline",
              entityId: dl.id,
              title: dl.title,
              subtitle: `${dl.courseName} · Hạn ${formatDateKeyShortVN(dl.dueDate.slice(0, 10))}`,
              badge: dl.kind === "exam" ? "Lịch thi" : "Deadline",
              badgeTone: dl.kind === "exam" ? "coral" : "gold",
            });
          }
        }
      }
    }

    // 3. Schedule (TimeBlocks) & Routine (Expenses)
    if (activeFilter === "all" || activeFilter === "today") {
      const sortedBlocks = timeBlocks
        .filter((block) =>
          activeFilter === "today" ? block.dateKey === today : true,
        )
        .slice()
        .sort((a, b) => {
          const aUpcoming = a.dateKey >= today ? 0 : 1;
          const bUpcoming = b.dateKey >= today ? 0 : 1;
          if (aUpcoming !== bUpcoming) return aUpcoming - bUpcoming;
          if (aUpcoming === 0) {
            return `${a.dateKey}${a.startTimeHm}`.localeCompare(
              `${b.dateKey}${b.startTimeHm}`,
            );
          }
          return `${b.dateKey}${b.startTimeHm}`.localeCompare(
            `${a.dateKey}${a.startTimeHm}`,
          );
        });

      for (const block of sortedBlocks) {
        if (
          matches(
            `${block.title} ${block.startTimeHm} ${block.note ?? ""} ${block.dateKey}`,
          )
        ) {
          scheduleItems.push({
            id: `res-tb-${block.id}`,
            tab: "schedule",
            subTab: "day",
            dateKey: block.dateKey,
            entityKind: "timeBlock",
            entityId: block.id,
            title: block.title,
            subtitle: `${block.startTimeHm} · ${block.durationMin}p · ${formatDateKeyShortVN(block.dateKey)}`,
            badge: block.completed ? "Đã xong" : "Lịch trình",
            badgeTone: block.completed ? "lime" : "muted",
          });
        }
      }

      const sortedExpenses = expenses
        .filter((exp) =>
          activeFilter === "today" ? exp.dateKey === today : true,
        )
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt);

      for (const exp of sortedExpenses) {
        if (matches(`${exp.note} ${exp.category} ${exp.amount}`)) {
          expenseItems.push({
            id: `res-exp-${exp.id}`,
            tab: "routine",
            dateKey: exp.dateKey,
            entityKind: "expense",
            entityId: exp.id,
            title: `${exp.note} (${formatVnd(exp.amount)})`,
            subtitle: `${exp.category} · ${formatDateKeyShortVN(exp.dateKey)}`,
            badge: "Chi tiêu",
            badgeTone: "gold",
          });
        }
      }
    }

    const groups: SpotlightResultGroup[] = [
      {
        id: "tutoring_classes",
        label: "Lớp dạy thêm",
        defaultLimit: 4,
        items: tutoringClassItems.slice(0, MAX_ITEMS_PER_EXPANDED_GROUP),
      },
      {
        id: "tutoring_sessions",
        label:
          activeFilter === "today" ? "Ca dạy hôm nay" : "Ca dạy tuần này",
        defaultLimit: 4,
        items: tutoringSessionItems.slice(0, MAX_ITEMS_PER_EXPANDED_GROUP),
      },
      {
        id: "academics",
        label: "Học vụ & Deadline",
        defaultLimit: 4,
        items: academicItems.slice(0, MAX_ITEMS_PER_EXPANDED_GROUP),
      },
      {
        id: "schedule",
        label: "Lịch trình",
        defaultLimit: 4,
        items: scheduleItems.slice(0, MAX_ITEMS_PER_EXPANDED_GROUP),
      },
      {
        id: "expenses",
        label: "Chi tiêu",
        defaultLimit: 3,
        items: expenseItems.slice(0, MAX_ITEMS_PER_EXPANDED_GROUP),
      },
    ];

    return groups.filter((g) => g.items.length > 0);
  }, [
    activeFilter,
    courses,
    deadlines,
    deferredQuery,
    expenses,
    timeBlocks,
    today,
    tutoringClasses,
    tutoringSessions,
  ]);

  const totalResultCount = useMemo(
    () => resultGroups.reduce((sum, g) => sum + g.items.length, 0),
    [resultGroups],
  );

  return (
    <div
      data-tanage-scroll="true"
      className="tanage-scroll-region min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 pb-8"
    >
      <div className="flex items-center justify-between px-1">
        <span className="text-[12px] font-semibold text-text-muted">
          {activeFilter === "all" && !deferredQuery.trim()
            ? "Tổng quan nhanh tuần này"
            : `${totalResultCount} kết quả`}
        </span>
        {activeFilter !== "all" && (
          <button
            type="button"
            onClick={onResetFilter}
            className="text-[12px] font-semibold text-primary dark:text-accent-lime"
          >
            Xem tất cả
          </button>
        )}
      </div>

      {resultGroups.length === 0 ? (
        <div className="tanage-glass-card rounded-3xl px-4 py-8 text-center">
          <p className="text-[14px] font-semibold text-text-main">
            Chưa có kết quả phù hợp
          </p>
          <p className="mt-1 text-[13px] text-text-muted">
            Thử nhập tên môn học, học viên, lịch trình hoặc khoản chi tiêu.
          </p>
        </div>
      ) : (
        resultGroups.map((group) => {
          const isExpanded = Boolean(expandedGroups[group.id]);
          const hasMore = group.items.length > group.defaultLimit;
          const visibleItems = isExpanded
            ? group.items
            : group.items.slice(0, group.defaultLimit);
          const hiddenCount = group.items.length - visibleItems.length;

          return (
            <section key={group.id} className="space-y-2">
              <div className="flex items-center justify-between gap-2 px-1">
                <h3 className="text-[11px] font-bold tracking-wide text-text-muted uppercase">
                  {group.label} ({group.items.length})
                </h3>
                {hasMore && (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setExpandedGroups((prev) => ({
                        ...prev,
                        [group.id]: !prev[group.id],
                      }));
                    }}
                    className="text-[11px] font-bold text-primary dark:text-accent-lime"
                  >
                    {isExpanded ? "Thu gọn" : `Xem thêm (${hiddenCount})`}
                  </button>
                )}
              </div>

              <div className="space-y-2">
                {visibleItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      onSelectResult(item);
                    }}
                    className="tanage-glass-card tanage-chrome flex w-full items-start gap-3 rounded-2xl p-3 text-left transition-transform active:scale-[0.98]"
                  >
                    <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-surface-subtle text-primary dark:text-accent-lime">
                      {renderSpotlightTabIcon(item.tab)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="line-clamp-2 text-[14px] leading-snug font-bold text-text-main">
                        {item.title}
                      </p>
                      <p className="mt-0.5 text-[12px] leading-snug text-text-muted">
                        {item.subtitle}
                      </p>
                    </div>
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold",
                        item.badgeTone === "lime" &&
                          "bg-accent-lime/20 text-primary dark:text-accent-lime",
                        item.badgeTone === "gold" &&
                          "bg-highlight-gold/15 text-highlight-gold",
                        item.badgeTone === "coral" &&
                          "bg-alert-coral/15 text-alert-coral",
                        item.badgeTone === "muted" &&
                          "bg-surface-subtle text-text-muted",
                      )}
                    >
                      {item.badge}
                    </span>
                  </button>
                ))}
              </div>

              {hasMore && !isExpanded && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setExpandedGroups((prev) => ({
                      ...prev,
                      [group.id]: true,
                    }));
                  }}
                  className="tanage-chrome flex min-h-[36px] w-full items-center justify-center rounded-xl border border-border-glass bg-surface-subtle/60 text-[12px] font-semibold text-primary dark:text-accent-lime"
                >
                  Xem thêm {hiddenCount} mục trong {group.label}
                </button>
              )}
            </section>
          );
        })
      )}
    </div>
  );
});

export const SpotlightSearchSheet = forwardRef<
  SpotlightSearchSheetHandle,
  SpotlightSearchSheetProps
>(function SpotlightSearchSheet({ open, onOpenChange, onNavigateResult }, ref) {
  const overlayId = useId();
  const { registerOverlay, unregisterOverlay } = useShellPortal();

  const query = useUIShellStore((s) => s.spotlightQuery);
  const setQuery = useUIShellStore((s) => s.setSpotlightQuery);
  const rawChip = useUIShellStore((s) => s.spotlightChip);
  const setChip = useUIShellStore((s) => s.setSpotlightChip);
  const activeFilter: SpotlightFilterChip =
    rawChip === "today" ||
    rawChip === "absence_risk" ||
    rawChip === "unpaid_tuition"
      ? rawChip
      : "all";

  const inputRef = useRef<HTMLInputElement | null>(null);

  const closeSpotlight = useCallback(() => {
    const input = inputRef.current;
    if (input) {
      input.blur();
      input.readOnly = true;
      input.tabIndex = -1;
      input.setAttribute("aria-hidden", "true");
    }
    onOpenChange(false);
  }, [onOpenChange]);

  const openWithSyncFocus = useCallback(() => {
    const input = inputRef.current;
    if (input) {
      input.readOnly = false;
      input.tabIndex = 0;
      input.setAttribute("aria-hidden", "false");
      input.focus({ preventScroll: true });
    }
    onOpenChange(true);
  }, [onOpenChange]);

  useImperativeHandle(
    ref,
    () => ({
      openWithSyncFocus,
      close: closeSpotlight,
    }),
    [openWithSyncFocus, closeSpotlight],
  );

  useOverlayBackBridge(open, closeSpotlight);

  // Support Escape key cleanly
  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSpotlight();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeSpotlight, open]);

  useEffect(() => {
    if (open) {
      registerOverlay(overlayId);
      const input = inputRef.current;
      if (input) {
        input.readOnly = false;
        input.tabIndex = 0;
        input.setAttribute("aria-hidden", "false");
      }
      return () => {
        unregisterOverlay(overlayId);
      };
    }

    unregisterOverlay(overlayId);
    const input = inputRef.current;
    if (input) {
      input.readOnly = true;
      input.tabIndex = -1;
      input.setAttribute("aria-hidden", "true");
    }
    return undefined;
  }, [open, overlayId, registerOverlay, unregisterOverlay]);

  const handleResetFilter = useCallback(() => {
    setChip("all");
  }, [setChip]);

  const handleSelectResult = useCallback(
    (item: SpotlightSearchResult) => {
      closeSpotlight();
      onNavigateResult(item);
    },
    [closeSpotlight, onNavigateResult],
  );

  return (
    <div
      role="dialog"
      aria-modal={open ? "true" : undefined}
      aria-label="Tìm kiếm nhanh"
      aria-hidden={!open}
      className={cn(
        "tanage-fullscreen-overlay absolute z-70 flex flex-col bg-canvas/98 transition-[transform,opacity] duration-150 ease-out",
        open
          ? "pointer-events-auto translate-y-0 opacity-100"
          : "pointer-events-none -translate-y-4 opacity-0",
      )}
    >
      <div className="tanage-safe-top border-b border-border-glass bg-surface-solid px-4 pt-3 pb-3">
        <div className="flex items-center gap-2">
          <div className="flex min-h-[46px] flex-1 items-center gap-2 rounded-2xl border border-border-glass bg-canvas px-3 focus-within:border-accent-lime">
            <Search
              className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime"
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="search"
              inputMode="search"
              enterKeyHint="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              readOnly={!open}
              tabIndex={open ? 0 : -1}
              aria-hidden={!open}
              placeholder="Tìm lịch, môn học, học viên, chi tiêu..."
              className="w-full min-w-0 bg-transparent text-base text-text-main placeholder:text-text-muted/65 focus:outline-none"
            />
            {query.length > 0 && open && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus({ preventScroll: true });
                }}
                aria-label="Xóa từ khóa"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-subtle text-text-muted"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            tabIndex={open ? 0 : -1}
            onClick={() => {
              haptics.tick();
              closeSpotlight();
            }}
            className="tanage-chrome flex min-h-[44px] shrink-0 items-center justify-center rounded-2xl border border-border-glass bg-surface-subtle px-3.5 text-[13px] font-semibold text-text-main"
          >
            Đóng
          </button>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {FILTER_CHIPS.map((chip) => {
            const active = activeFilter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                tabIndex={open ? 0 : -1}
                onClick={() => {
                  haptics.tick();
                  setChip(activeFilter === chip.id ? "all" : chip.id);
                }}
                className={cn(
                  "tanage-chrome inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-full border px-3 text-[12px] font-semibold transition-colors",
                  active
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle text-text-muted hover:text-text-main",
                )}
              >
                {chip.id === "absence_risk" && (
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {chip.id === "unpaid_tuition" && (
                  <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{chip.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {open && (
        <SpotlightSearchResults
          query={query}
          activeFilter={activeFilter}
          onResetFilter={handleResetFilter}
          onSelectResult={handleSelectResult}
        />
      )}
    </div>
  );
});

export { SpotlightSearchSheet as MobileSpotlightSheet };
