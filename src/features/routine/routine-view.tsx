import { memo, useEffect, useMemo, useState } from "react";
import NumberFlow from "@number-flow/react";
import {
  ArrowRight,
  CalendarClock,
  Check,
  Coffee,
  Droplets,
  Dumbbell,
  History,
  Minus,
  Moon,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Timer,
  Trash2,
  Utensils,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import {
  DateTimePickerRow,
  buildDefaultDateChips,
} from "@/components/ui/date-time-picker-row";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { ShimmerSkeleton } from "@/components/ui/shimmer-skeleton";
import { HomeReminderBanner } from "@/features/routine/home-reminder-banner";
import { WeeklyDigestCard } from "@/features/routine/weekly-digest-card";
import { createDefaultDailyVitalsRecord } from "@/db/seed";
import { cn } from "@/lib/cn";
import {
  formatDateKeyShortVN,
  formatShortVnd,
  formatVnd,
  getCurrentTimeMinutesVN,
  getDayOfWeekFromDateKey,
  getMonthKeyFromDateKey,
  getTodayDateKeyVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { useAcademicsOverviewQuery } from "@/queries/use-academics-queries";
import {
  useAddExpenseMutation,
  useAddWaterMutation,
  useAdjustSleepMutation,
  useDeleteExpenseMutation,
  useRoutineOverviewQuery,
  useToggleWorkoutMutation,
  useUpdateBudgetsMutation,
  useUpdateExpenseMutation,
} from "@/queries/use-routine-queries";
import { useTutoringOverviewQuery } from "@/queries/use-tutoring-queries";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import type { NotificationTargetLink } from "@/stores/notification-center-store";
import { usePomodoroStore } from "@/stores/pomodoro-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import { EXPENSE_CATEGORIES } from "@/types/domain";
import type { ExpenseItem, QuickCaptureMode } from "@/types/domain";

export interface RoutineViewProps {
  readonly onOpenQuickCapture?: (mode: QuickCaptureMode) => void;
  readonly onOpenScheduleTab?: () => void;
  readonly onNavigateNotification?: (target: NotificationTargetLink) => void;
}

const WATER_GOAL_PRESETS = [1500, 2000, 2500, 3000] as const;

/**
 * Isolated Pomodoro Focus Bar: keeps the 500ms/1s countdown timer self-contained
 * so running Pomodoro never re-renders the entire 988-line RoutineView tree.
 */
const RoutinePomodoroCard = memo(function RoutinePomodoroCard({
  focusMinutes,
}: {
  readonly focusMinutes: number;
}) {
  const pomoStatus = usePomodoroStore((s) => s.status);
  const startPomo = usePomodoroStore((s) => s.startSession);
  const pausePomo = usePomodoroStore((s) => s.pauseSession);
  const resumePomo = usePomodoroStore((s) => s.resumeSession);
  const resetPomo = usePomodoroStore((s) => s.resetSession);
  const completePomoEarly = usePomodoroStore((s) => s.completeSessionEarly);
  const getRemainingSec = usePomodoroStore((s) => s.getRemainingSec);
  const [pomoRemainingSec, setPomoRemainingSec] = useState<number>(() =>
    pomoStatus === "idle" ? 25 * 60 : getRemainingSec(),
  );

  useEffect(() => {
    if (pomoStatus === "idle") {
      setPomoRemainingSec(25 * 60);
      return undefined;
    }
    const tick = () => {
      const next = getRemainingSec();
      setPomoRemainingSec((prev) => (prev === next ? prev : next));
    };
    tick();
    if (pomoStatus !== "running") return undefined;
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [getRemainingSec, pomoStatus]);

  const pomoMin = Math.floor(pomoRemainingSec / 60);
  const pomoSec = pomoRemainingSec % 60;

  return (
    <div className="space-y-2.5 rounded-2xl border border-border-glass bg-surface-subtle/50 p-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="flex items-center gap-1.5 text-[13px] font-bold text-text-main">
            <Timer className="h-4 w-4 text-primary dark:text-accent-lime" />
            <span>Tập trung (Pomodoro)</span>
          </p>
          <p className="tanage-tabular mt-0.5 text-[12px] text-text-muted">
            Hôm nay: <strong className="text-text-main">{focusMinutes}</strong> phút
          </p>
        </div>
        <span className="tanage-tabular rounded-xl bg-surface-solid px-3 py-1 font-mono text-[18px] font-extrabold text-primary dark:text-accent-lime">
          {String(pomoMin).padStart(2, "0")}:{String(pomoSec).padStart(2, "0")}
        </span>
      </div>

      {pomoStatus === "idle" ? (
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              haptics.success();
              startPomo(25, "Tập trung 25p");
            }}
            className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-95"
          >
            <Play className="h-4 w-4 fill-current" />
            <span>Bắt đầu 25p</span>
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.success();
              startPomo(50, "Tập trung 50p");
            }}
            className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl border border-border-glass bg-surface-solid text-[13px] font-semibold text-text-main active:scale-95"
          >
            <Play className="h-4 w-4" />
            <span>Bắt đầu 50p</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              if (pomoStatus === "running") pausePomo();
              else resumePomo();
            }}
            className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-95"
          >
            {pomoStatus === "running" ? (
              <>
                <Pause className="h-4 w-4" />
                <span>Dừng</span>
              </>
            ) : (
              <>
                <Play className="h-4 w-4 fill-current" />
                <span>Tiếp</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.success();
              void completePomoEarly().then((res) => {
                toast.success(
                  res.minutesCredited > 0
                    ? `Đã cộng +${res.minutesCredited} phút tập trung`
                    : "Đã chốt phiên tập trung",
                );
              });
            }}
            className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-xl bg-primary text-[13px] font-bold text-primary-foreground active:scale-95"
          >
            <Check className="h-4 w-4" />
            <span>Xong</span>
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              resetPomo();
            }}
            className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-xl border border-border-glass bg-surface-solid text-[13px] font-semibold text-text-muted active:scale-95"
          >
            <RotateCcw className="h-4 w-4" />
            <span>Hủy</span>
          </button>
        </div>
      )}
    </div>
  );
});

export function RoutineView({
  onOpenQuickCapture,
  onOpenScheduleTab,
  onNavigateNotification,
}: RoutineViewProps) {
  const today = getTodayDateKeyVN();
  const todayDow = getDayOfWeekFromDateKey(today);
  const currentMonthKey = getMonthKeyFromDateKey(today);

  const routineQuery = useRoutineOverviewQuery(today);
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const waterGoalMl = useDeviceSettingsStore((s) => s.waterGoalMl);
  const setWaterGoalMl = useDeviceSettingsStore((s) => s.setWaterGoalMl);
  const pendingDeepLink = useUIShellStore((s) => s.pendingDeepLink);
  const clearDeepLink = useUIShellStore((s) => s.clearDeepLink);

  const addExpenseMutation = useAddExpenseMutation();
  const updateExpenseMutation = useUpdateExpenseMutation();
  const deleteExpenseMutation = useDeleteExpenseMutation();
  const updateBudgetsMutation = useUpdateBudgetsMutation();
  const addWaterMutation = useAddWaterMutation();
  const adjustSleepMutation = useAdjustSleepMutation();
  const toggleWorkoutMutation = useToggleWorkoutMutation();

  // Sheets
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState<"today" | "month">("today");
  const [editingExpense, setEditingExpense] = useState<ExpenseItem | null>(
    null,
  );
  const [expAmount, setExpAmount] = useState("");
  const [expCategory, setExpCategory] = useState<string>(EXPENSE_CATEGORIES[0]);
  const [expNote, setExpNote] = useState("");
  const [expDateKey, setExpDateKey] = useState(today);

  const [budgetSheetOpen, setBudgetSheetOpen] = useState(false);
  const [dailyBudgetDraft, setDailyBudgetDraft] = useState("");
  const [monthlyBudgetDraft, setMonthlyBudgetDraft] = useState("");

  const [waterGoalSheetOpen, setWaterGoalSheetOpen] = useState(false);

  const expenses = routineQuery.data?.expenses ?? [];
  const vitals =
    routineQuery.data?.vitals ?? createDefaultDailyVitalsRecord(today);

  // Consume deep-link for expenses from Spotlight Search
  useEffect(() => {
    if (!pendingDeepLink || pendingDeepLink.tab !== "routine") return;
    if (pendingDeepLink.entityKind === "expense") {
      const target = expenses.find((e) => e.id === pendingDeepLink.entityId);
      if (target) {
        setHistoryScope(target.dateKey === today ? "today" : "month");
        setHistoryOpen(true);
        openExpenseEditor(target);
        clearDeepLink(pendingDeepLink.nonce);
      }
    } else {
      clearDeepLink(pendingDeepLink.nonce);
    }
  }, [clearDeepLink, expenses, pendingDeepLink, today]);

  const todayExpenses = useMemo(
    () => expenses.filter((e) => e.dateKey === today),
    [expenses, today],
  );
  const monthExpenses = useMemo(
    () => expenses.filter((e) => e.monthKey === currentMonthKey),
    [currentMonthKey, expenses],
  );

  const todaySpent = useMemo(
    () => todayExpenses.reduce((sum, e) => sum + e.amount, 0),
    [todayExpenses],
  );
  const monthSpent = useMemo(
    () => monthExpenses.reduce((sum, e) => sum + e.amount, 0),
    [monthExpenses],
  );

  // Next 2 upcoming items today from unified schedule
  const nextUpItems = useMemo(() => {
    const nowMin = getCurrentTimeMinutesVN();
    const list: Array<{
      readonly id: string;
      readonly timeHm: string;
      readonly title: string;
      readonly tag: string;
    }> = [];

    for (const c of academicsQuery.data?.courses ?? []) {
      if (c.dayOfWeek === todayDow) {
        list.push({
          id: `nu-c-${c.id}`,
          timeHm: c.startTimeHm,
          title: `${c.code} · ${c.name}`,
          tag: c.room ? `P.${c.room}` : "Học vụ",
        });
      }
    }
    const clsMap = new Map(
      (tutoringQuery.data?.tutoringClasses ?? []).map((c) => [c.id, c]),
    );
    for (const s of tutoringQuery.data?.tutoringSessions ?? []) {
      if (s.dateKey === today && s.status !== "completed") {
        const cls = clsMap.get(s.classId);
        list.push({
          id: `nu-s-${s.id}`,
          timeHm: s.startTimeHm,
          title: cls ? `Dạy ${cls.studentName}` : s.topic,
          tag: "Dạy thêm",
        });
      }
    }
    for (const b of routineQuery.data?.timeBlocks ?? []) {
      if (!b.completed) {
        list.push({
          id: `nu-b-${b.id}`,
          timeHm: b.startTimeHm,
          title: b.title,
          tag: "Lịch trình",
        });
      }
    }

    const sorted = list.sort((a, b) => a.timeHm.localeCompare(b.timeHm));
    const upcoming = sorted.filter(
      (item) => parseHmToMinutes(item.timeHm) >= nowMin - 30,
    );
    return (upcoming.length > 0 ? upcoming : sorted).slice(0, 2);
  }, [
    academicsQuery.data?.courses,
    routineQuery.data?.timeBlocks,
    today,
    todayDow,
    tutoringQuery.data?.tutoringClasses,
    tutoringQuery.data?.tutoringSessions,
  ]);

  const openExpenseEditor = (item: ExpenseItem) => {
    setEditingExpense(item);
    setExpAmount(String(item.amount));
    setExpCategory(item.category);
    setExpNote(item.note);
    setExpDateKey(item.dateKey);
  };

  const handleSaveEditedExpense = async () => {
    if (!editingExpense) return;
    const numeric = Number.parseInt(expAmount.replace(/\D/g, ""), 10);
    if (!Number.isFinite(numeric) || numeric < 1_000) {
      toast.error("Số tiền tối thiểu 1.000đ");
      return;
    }
    await updateExpenseMutation.mutateAsync({
      expenseId: editingExpense.id,
      patch: {
        amount: numeric,
        category: expCategory,
        note: expNote,
        dateKey: expDateKey,
      },
    });
    haptics.success();
    toast.success("Đã cập nhật khoản chi");
    setEditingExpense(null);
  };

  const handleQuickExpense = (amount: number, category: string, note: string) => {
    haptics.tick();
    addExpenseMutation.mutate({
      dateKey: today,
      amount,
      category,
      note,
    });
  };

  const handleOpenBudgetSheet = () => {
    haptics.tick();
    setDailyBudgetDraft(String(vitals.dailyBudget));
    setMonthlyBudgetDraft(String(vitals.monthlyBudget));
    setBudgetSheetOpen(true);
  };

  const handleSaveBudgets = async () => {
    const daily = Number.parseInt(dailyBudgetDraft.replace(/\D/g, ""), 10);
    const monthly = Number.parseInt(monthlyBudgetDraft.replace(/\D/g, ""), 10);
    if (!Number.isFinite(daily) || daily < 10_000) {
      toast.error("Hạn mức ngày tối thiểu 10.000đ");
      return;
    }
    if (!Number.isFinite(monthly) || monthly < daily) {
      toast.error("Hạn mức tháng phải lớn hơn hoặc bằng hạn mức ngày");
      return;
    }
    await updateBudgetsMutation.mutateAsync({
      dateKey: today,
      input: { dailyBudget: daily, monthlyBudget: monthly },
    });
    haptics.success();
    toast.success("Đã cập nhật hạn mức chi tiêu");
    setBudgetSheetOpen(false);
  };

  if (routineQuery.isLoading) {
    return <ShimmerSkeleton rows={3} />;
  }

  const dailyPct = Math.min(
    100,
    vitals.dailyBudget > 0
      ? Math.round((todaySpent / vitals.dailyBudget) * 100)
      : 0,
  );
  const dailyRemaining = vitals.dailyBudget - todaySpent;
  const waterPct = Math.min(100, Math.round((vitals.waterMl / waterGoalMl) * 100));
  const historyList = historyScope === "today" ? todayExpenses : monthExpenses;

  return (
    <div className="space-y-4 pb-6">
      {/* 0. Smart Urgent Reminder Banner (auto-hidden when nothing imminent/overdue) */}
      <HomeReminderBanner onNavigateTarget={onNavigateNotification} />

      {/* 1. Compact Next-Up Strip -> Links directly to Schedule Tab */}
      <section className="tanage-glass-card rounded-3xl p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[13px] font-bold text-text-main">
            <CalendarClock className="h-4 w-4 text-primary dark:text-accent-lime" />
            <span>Sắp tới hôm nay</span>
          </span>
          {onOpenScheduleTab && (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onOpenScheduleTab();
              }}
              className="tanage-chrome inline-flex items-center gap-1 text-[12px] font-bold text-primary dark:text-accent-lime"
            >
              <span>Bảng thời gian</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {nextUpItems.length === 0 ? (
          <p className="mt-2 text-[13px] text-text-muted">
            Chưa có lịch nào trong hôm nay. Chạm{" "}
            <strong className="text-text-main">Bảng thời gian</strong> để điền lịch.
          </p>
        ) : (
          <div className="mt-2.5 space-y-1.5">
            {nextUpItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={onOpenScheduleTab}
                className="flex w-full items-start gap-2.5 rounded-2xl bg-surface-subtle/70 px-3 py-2 text-left"
              >
                <span className="tanage-tabular shrink-0 font-mono text-[13px] font-bold text-primary dark:text-accent-lime">
                  {item.timeHm}
                </span>
                <span className="min-w-0 flex-1 text-[13px] leading-snug font-semibold text-text-main break-words">
                  {item.title}
                </span>
                <span className="shrink-0 rounded-full bg-surface-solid px-2 py-0.5 text-[11px] font-semibold text-text-muted">
                  {item.tag}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 2. Expense Wallet Card */}
      <section className="tanage-glass-card space-y-3.5 rounded-3xl p-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-1.5 text-[13px] font-bold text-text-muted">
              <Wallet className="h-4 w-4 text-primary dark:text-accent-lime" />
              <span>Chi tiêu hôm nay</span>
            </div>
            <p className="tanage-tabular mt-1 font-mono text-2xl font-extrabold text-text-main">
              <NumberFlow value={todaySpent} locales="vi-VN" />
              <span className="text-base font-bold">đ</span>
            </p>
            <p className="tanage-tabular mt-0.5 text-[12px] text-text-muted">
              {dailyRemaining >= 0 ? (
                <>
                  Còn{" "}
                  <strong className="text-primary dark:text-accent-lime">
                    {formatShortVnd(dailyRemaining)}
                  </strong>
                </>
              ) : (
                <>
                  Vượt{" "}
                  <strong className="text-alert-coral">
                    {formatShortVnd(Math.abs(dailyRemaining))}
                  </strong>
                </>
              )}{" "}
              / {formatShortVnd(vitals.dailyBudget)} · Tháng{" "}
              <strong className="text-text-main">
                {formatShortVnd(monthSpent)}
              </strong>
              /{formatShortVnd(vitals.monthlyBudget)}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={handleOpenBudgetSheet}
              aria-label="Chỉnh hạn mức chi tiêu"
              className="tanage-chrome inline-flex min-h-[36px] items-center gap-1 rounded-xl border border-border-glass bg-surface-subtle px-2.5 text-[12px] font-semibold text-text-main active:scale-95"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Hạn mức</span>
            </button>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setHistoryOpen(true);
              }}
              className="tanage-chrome inline-flex min-h-[36px] items-center gap-1 rounded-xl border border-border-glass bg-surface-subtle px-2.5 text-[12px] font-semibold text-text-main active:scale-95"
            >
              <History className="h-3.5 w-3.5" />
              <span>Lịch sử ({monthExpenses.length})</span>
            </button>
          </div>
        </div>

        {/* Daily Progress Bar */}
        <div className="h-2 w-full overflow-hidden rounded-full bg-surface-subtle">
          <div
            className={cn(
              "h-full rounded-full transition-all duration-300",
              dailyRemaining < 0 ? "bg-alert-coral" : "bg-accent-lime",
            )}
            style={{ width: `${dailyPct}%` }}
          />
        </div>

        {/* Quick Expense Chips */}
        <div className="grid grid-cols-4 gap-2">
          <button
            type="button"
            onClick={() => handleQuickExpense(35_000, "Ăn uống", "Ăn trưa")}
            className="tanage-chrome flex min-h-[54px] flex-col items-center justify-center gap-0.5 rounded-2xl border border-border-glass bg-surface-subtle px-1 text-center active:scale-95"
          >
            <Utensils className="h-4 w-4 text-primary dark:text-accent-lime" />
            <span className="text-[11px] font-semibold text-text-main">
              Ăn 35k
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleQuickExpense(25_000, "Cà phê", "Cà phê")}
            className="tanage-chrome flex min-h-[54px] flex-col items-center justify-center gap-0.5 rounded-2xl border border-border-glass bg-surface-subtle px-1 text-center active:scale-95"
          >
            <Coffee className="h-4 w-4 text-highlight-gold" />
            <span className="text-[11px] font-semibold text-text-main">
              Cà phê 25k
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleQuickExpense(50_000, "Xăng/Xe", "Đổ xăng")}
            className="tanage-chrome flex min-h-[54px] flex-col items-center justify-center gap-0.5 rounded-2xl border border-border-glass bg-surface-subtle px-1 text-center active:scale-95"
          >
            <Wallet className="h-4 w-4 text-text-muted" />
            <span className="text-[11px] font-semibold text-text-main">
              Xăng 50k
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              onOpenQuickCapture?.("expense");
            }}
            className="tanage-chrome flex min-h-[54px] flex-col items-center justify-center gap-0.5 rounded-2xl bg-accent-lime px-1 text-center text-accent-lime-foreground active:scale-95"
          >
            <Plus className="h-4 w-4" />
            <span className="text-[11px] font-bold">Ghi khác</span>
          </button>
        </div>
      </section>

      {/* 3. Health Vitals & Pomodoro Card */}
      <section className="tanage-glass-card space-y-3.5 rounded-3xl p-4">
        <p className="text-[14px] font-bold text-text-main">
          Sức khỏe &amp; Tập trung
        </p>

        {/* Water Row with both -250ml and +250ml + Goal Picker */}
        <div className="space-y-2 rounded-2xl bg-surface-subtle/70 p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Droplets className="h-4 w-4 text-sky-500" />
              <span className="text-[13px] font-bold text-text-main">
                Nước uống
              </span>
              <button
                type="button"
                onClick={() => setWaterGoalSheetOpen(true)}
                className="tanage-tabular rounded-full bg-surface-solid px-2 py-0.5 font-mono text-[11px] font-semibold text-text-muted"
              >
                {vitals.waterMl}/{waterGoalMl}ml
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={vitals.waterMl <= 0}
                onClick={() => {
                  haptics.tick();
                  addWaterMutation.mutate({
                    dateKey: today,
                    deltaMl: -250,
                  });
                }}
                aria-label="Giảm 250ml nước"
                className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95 disabled:opacity-40"
              >
                <Minus className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  addWaterMutation.mutate({
                    dateKey: today,
                    deltaMl: 250,
                  });
                }}
                aria-label="Thêm 250ml nước"
                className="tanage-chrome inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-accent-lime px-3 text-[12px] font-bold text-accent-lime-foreground active:scale-95"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>250ml</span>
              </button>
            </div>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-solid">
            <div
              className="h-full rounded-full bg-sky-500 transition-all duration-300"
              style={{ width: `${waterPct}%` }}
            />
          </div>
        </div>

        {/* Sleep & Workout 2-column Row */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="flex flex-col justify-between rounded-2xl bg-surface-subtle/70 p-3">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-muted">
              <Moon className="h-3.5 w-3.5 text-indigo-400" />
              <span>Giấc ngủ</span>
            </div>
            <div className="mt-2 flex items-center justify-between gap-1">
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  adjustSleepMutation.mutate({
                    dateKey: today,
                    deltaHours: -0.5,
                  });
                }}
                aria-label="Giảm 0.5 giờ ngủ"
                className="tanage-chrome flex h-8 w-8 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="tanage-tabular font-mono text-[16px] font-extrabold text-text-main">
                {vitals.sleepHours}h
              </span>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  adjustSleepMutation.mutate({
                    dateKey: today,
                    deltaHours: 0.5,
                  });
                }}
                aria-label="Tăng 0.5 giờ ngủ"
                className="tanage-chrome flex h-8 w-8 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              haptics.success();
              toggleWorkoutMutation.mutate({ dateKey: today });
            }}
            className={cn(
              "tanage-chrome flex flex-col justify-between rounded-2xl border p-3 text-left transition-colors active:scale-97",
              vitals.workoutDone
                ? "border-accent-lime bg-accent-lime/15"
                : "border-transparent bg-surface-subtle/70",
            )}
          >
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[12px] font-semibold text-text-muted">
                <Dumbbell className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
                <span>Vận động</span>
              </span>
              {vitals.workoutDone && (
                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent-lime text-accent-lime-foreground">
                  <Check className="h-3 w-3" />
                </span>
              )}
            </div>
            <p className="mt-2 text-[14px] font-bold text-text-main">
              {vitals.workoutDone ? "Đã tập hôm nay" : "Chưa tập"}
            </p>
          </button>
        </div>

        {/* Pomodoro Focus Bar */}
        <RoutinePomodoroCard focusMinutes={vitals.focusMinutes} />
      </section>

      {/* 4. Compact Weekly Digest Trigger (Only in Live Authenticated Mode) */}
      <WeeklyDigestCard />

      {/* Expense History Sheet (Today / Month + Edit & Delete) */}
      <MobileBottomSheet
        open={historyOpen}
        onOpenChange={(open) => {
          setHistoryOpen(open);
          if (!open) setEditingExpense(null);
        }}
        title="Lịch sử chi tiêu"
        description={
          historyScope === "today"
            ? `Hôm nay: ${formatVnd(todaySpent)}`
            : `Tháng này: ${formatVnd(monthSpent)}`
        }
        footer={
          <button
            type="button"
            onClick={() => {
              setHistoryOpen(false);
              onOpenQuickCapture?.("expense");
            }}
            className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-1.5 rounded-2xl bg-accent-lime text-[14px] font-bold text-accent-lime-foreground"
          >
            <Plus className="h-4 w-4" />
            <span>Thêm khoản chi mới</span>
          </button>
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: "today", label: `Hôm nay (${todayExpenses.length})` },
                { id: "month", label: `Tháng này (${monthExpenses.length})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setHistoryScope(tab.id);
                }}
                className={cn(
                  "tanage-chrome min-h-[40px] rounded-xl border text-[13px] font-bold",
                  historyScope === tab.id
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle text-text-main",
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {historyList.length === 0 ? (
            <p className="py-8 text-center text-[13px] text-text-muted">
              Chưa có khoản chi nào trong mục này.
            </p>
          ) : (
            <div className="space-y-2">
              {historyList.map((exp) => (
                <div
                  key={exp.id}
                  className="flex items-center justify-between gap-2 rounded-2xl border border-border-glass bg-surface-subtle/60 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] leading-snug font-semibold text-text-main break-words">
                      {exp.note}
                    </p>
                    <p className="mt-0.5 text-[12px] text-text-muted">
                      {exp.category} · {formatDateKeyShortVN(exp.dateKey)}
                    </p>
                  </div>
                  <span className="tanage-tabular shrink-0 font-mono text-[14px] font-bold text-text-main">
                    {formatVnd(exp.amount)}
                  </span>
                  <button
                    type="button"
                    onClick={() => openExpenseEditor(exp)}
                    aria-label={`Sửa ${exp.note}`}
                    className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-surface-solid text-text-muted hover:text-text-main"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      deleteExpenseMutation.mutate({ expenseId: exp.id })
                    }
                    aria-label={`Xóa ${exp.note}`}
                    className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-alert-coral/10 text-alert-coral"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </MobileBottomSheet>

      {/* Edit Expense Sheet */}
      <MobileBottomSheet
        open={editingExpense !== null}
        onOpenChange={(open) => {
          if (!open) setEditingExpense(null);
        }}
        title="Sửa khoản chi tiêu"
        footer={
          <button
            type="button"
            onClick={() => void handleSaveEditedExpense()}
            className="tanage-chrome min-h-[48px] w-full rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground"
          >
            Lưu thay đổi
          </button>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Số tiền (VND)
            </label>
            <input
              type="text"
              inputMode="numeric"
              value={expAmount}
              onChange={(e) => setExpAmount(e.target.value.replace(/\D/g, ""))}
              className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Danh mục
            </label>
            <div className="flex flex-wrap gap-1.5">
              {EXPENSE_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setExpCategory(cat)}
                  className={cn(
                    "tanage-chrome min-h-[36px] rounded-xl border px-3 text-[12px] font-semibold",
                    expCategory === cat
                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                      : "border-border-glass bg-surface-subtle text-text-main",
                  )}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Ghi chú
            </label>
            <input
              type="text"
              value={expNote}
              onChange={(e) => setExpNote(e.target.value)}
              className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>

          <DateTimePickerRow
            dateKey={expDateKey}
            onDateKeyChange={setExpDateKey}
            dateLabel="Ngày chi"
            dateQuickChips={buildDefaultDateChips(today).slice(0, 2)}
          />
        </div>
      </MobileBottomSheet>

      {/* Edit Daily & Monthly Budget Sheet */}
      <MobileBottomSheet
        open={budgetSheetOpen}
        onOpenChange={setBudgetSheetOpen}
        title="Hạn mức chi tiêu"
        footer={
          <button
            type="button"
            onClick={() => void handleSaveBudgets()}
            className="tanage-chrome min-h-[48px] w-full rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground"
          >
            Lưu hạn mức
          </button>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Hạn mức mỗi ngày (VND)
            </label>
            <input
              type="text"
              inputMode="numeric"
              value={dailyBudgetDraft}
              onChange={(e) =>
                setDailyBudgetDraft(e.target.value.replace(/\D/g, ""))
              }
              placeholder="150000"
              className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Hạn mức cả tháng (VND)
            </label>
            <input
              type="text"
              inputMode="numeric"
              value={monthlyBudgetDraft}
              onChange={(e) =>
                setMonthlyBudgetDraft(e.target.value.replace(/\D/g, ""))
              }
              placeholder="3500000"
              className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>
        </div>
      </MobileBottomSheet>

      {/* Water Goal Picker Sheet */}
      <MobileBottomSheet
        open={waterGoalSheetOpen}
        onOpenChange={setWaterGoalSheetOpen}
        title="Mục tiêu nước mỗi ngày"
      >
        <div className="grid grid-cols-2 gap-2.5 pb-2">
          {WATER_GOAL_PRESETS.map((goal) => (
            <button
              key={goal}
              type="button"
              onClick={() => {
                setWaterGoalMl(goal);
                setWaterGoalSheetOpen(false);
                haptics.success();
                toast.success(`Đã đặt mục tiêu ${goal}ml/ngày`);
              }}
              className={cn(
                "tanage-chrome tanage-tabular min-h-[50px] rounded-2xl border font-mono text-[15px] font-bold",
                waterGoalMl === goal
                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                  : "border-border-glass bg-surface-subtle text-text-main",
              )}
            >
              {(goal / 1000).toFixed(1)} Lít ({goal}ml)
            </button>
          ))}
        </div>
      </MobileBottomSheet>
    </div>
  );
}
