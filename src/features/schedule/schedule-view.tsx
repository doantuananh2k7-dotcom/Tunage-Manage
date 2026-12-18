import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  GraduationCap,
  MapPin,
  Plus,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  DateTimePickerRow,
  buildDefaultDateChips,
} from "@/components/ui/date-time-picker-row";
import { ExpandableSection } from "@/components/ui/expandable-section";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { ShimmerSkeleton } from "@/components/ui/shimmer-skeleton";
import { SwipeActionCard } from "@/components/ui/swipe-action-card";
import { cn } from "@/lib/cn";
import {
  addDaysToDateKey,
  formatDateKeyShortVN,
  formatDateKeyWithWeekdayVN,
  formatMinutesToHm,
  formatTimeRange,
  getDayOfWeekFromDateKey,
  getDayOfWeekShortLabel,
  getMondayWeekDateKeys,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { buildProjectedTutoringSessionsForDates } from "@/lib/tutoring-schedule";
import type { ProjectedTutoringSession } from "@/lib/tutoring-schedule";
import { useVietnamClock } from "@/pwa/useVietnamClock";
import {
  useAcademicsOverviewQuery,
  useCheckInCourseMutation,
  useRecordCourseAbsenceMutation,
} from "@/queries/use-academics-queries";
import {
  useAddTimeBlockMutation,
  useDeleteTimeBlockMutation,
  useRescheduleTimeBlockMutation,
  useRoutineOverviewQuery,
  useToggleTimeBlockMutation,
  useUpdateTimeBlockMutation,
} from "@/queries/use-routine-queries";
import {
  useCompleteTutoringSessionMutation,
  useTutoringOverviewQuery,
} from "@/queries/use-tutoring-queries";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type {
  CourseScheduleItem,
  TimeBlockCategory,
  TimeBlockItem,
  TutoringClassItem,
  TutoringSessionItem,
} from "@/types/domain";

export interface ScheduleViewProps {
  readonly onOpenAcademicsTab?: () => void;
  readonly onOpenTutoringTab?: () => void;
}

type ScheduleMode = "day" | "week";

type UnifiedScheduleEntry =
  | {
      readonly kind: "timeBlock";
      readonly id: string;
      readonly startTimeHm: string;
      readonly endTimeHm: string;
      readonly title: string;
      readonly subtitle: string;
      readonly badge: string;
      readonly accentBarClass: string;
      readonly badgeClass: string;
      readonly completed: boolean;
      readonly raw: TimeBlockItem;
    }
  | {
      readonly kind: "course";
      readonly id: string;
      readonly startTimeHm: string;
      readonly endTimeHm: string;
      readonly title: string;
      readonly subtitle: string;
      readonly badge: string;
      readonly accentBarClass: string;
      readonly badgeClass: string;
      readonly completed: boolean;
      readonly raw: CourseScheduleItem;
    }
  | {
      readonly kind: "tutoring";
      readonly id: string;
      readonly startTimeHm: string;
      readonly endTimeHm: string;
      readonly title: string;
      readonly subtitle: string;
      readonly badge: string;
      readonly accentBarClass: string;
      readonly badgeClass: string;
      readonly completed: boolean;
      readonly raw: TutoringSessionItem;
      readonly tutoringClass?: TutoringClassItem;
    }
  | {
      readonly kind: "tutoringProjected";
      readonly id: string;
      readonly startTimeHm: string;
      readonly endTimeHm: string;
      readonly title: string;
      readonly subtitle: string;
      readonly badge: string;
      readonly accentBarClass: string;
      readonly badgeClass: string;
      readonly completed: false;
      readonly raw: ProjectedTutoringSession;
      readonly tutoringClass?: TutoringClassItem;
    };

const CATEGORY_OPTIONS: readonly {
  readonly value: TimeBlockCategory;
  readonly label: string;
}[] = [
  { value: "life", label: "Cá nhân" },
  { value: "study", label: "Học tập" },
  { value: "code", label: "Tự học" },
  { value: "tutoring", label: "Dạy thêm" },
] as const;

const CATEGORY_LABELS: Record<TimeBlockCategory, string> = {
  study: "Học tập",
  code: "Tự học",
  tutoring: "Dạy thêm",
  life: "Cá nhân",
};

const QUICK_TIMES = ["07:00", "08:30", "13:30", "16:00", "19:00", "21:00"];

function computeDurationMinutes(startHm: string, endHm: string): number {
  const start = parseHmToMinutes(startHm);
  const end = parseHmToMinutes(endHm);
  const diff = end - start;
  if (diff >= 15 && diff <= 720) return diff;
  return 60;
}

function getPeriodBucket(startTimeHm: string): "morning" | "afternoon" | "evening" {
  const mins = parseHmToMinutes(startTimeHm);
  if (mins < 12 * 60) return "morning";
  if (mins < 18 * 60) return "afternoon";
  return "evening";
}

const PERIOD_LABELS = {
  morning: "Buổi sáng",
  afternoon: "Buổi chiều",
  evening: "Buổi tối",
} as const;

export function ScheduleView({
  onOpenAcademicsTab,
  onOpenTutoringTab,
}: ScheduleViewProps) {
  const { clock } = useVietnamClock();
  const today = clock.isoDateKey;
  const selectedDateKey = useUIShellStore((s) => s.selectedRoutineDateKey);
  const setSelectedDateKey = useUIShellStore(
    (s) => s.setSelectedRoutineDateKey,
  );
  const setSelectedTutoringClassId = useUIShellStore(
    (s) => s.setSelectedTutoringClassId,
  );
  const rawSubTab = useUIShellStore((s) => s.activeSubTabs.schedule);
  const setSubTab = useUIShellStore((s) => s.setSubTab);
  const pendingDeepLink = useUIShellStore((s) => s.pendingDeepLink);
  const clearDeepLink = useUIShellStore((s) => s.clearDeepLink);

  const viewMode: ScheduleMode = rawSubTab === "week" ? "week" : "day";

  const routineQuery = useRoutineOverviewQuery(selectedDateKey);
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const addBlockMutation = useAddTimeBlockMutation();
  const updateBlockMutation = useUpdateTimeBlockMutation();
  const deleteBlockMutation = useDeleteTimeBlockMutation();
  const toggleBlockMutation = useToggleTimeBlockMutation();
  const rescheduleBlockMutation = useRescheduleTimeBlockMutation();
  const checkInCourseMutation = useCheckInCourseMutation();
  const absenceCourseMutation = useRecordCourseAbsenceMutation();
  const completeTutoringMutation = useCompleteTutoringSessionMutation();

  // Add/Edit TimeBlock Form Sheet
  const [blockSheetOpen, setBlockSheetOpen] = useState(false);
  const [editingBlock, setEditingBlock] = useState<TimeBlockItem | null>(null);
  const [formTitle, setFormTitle] = useState("");
  const [formDateKey, setFormDateKey] = useState(selectedDateKey);
  const [formStartHm, setFormStartHm] = useState("09:00");
  const [formEndHm, setFormEndHm] = useState("10:30");
  const [formCategory, setFormCategory] = useState<TimeBlockCategory>("life");
  const [formNote, setFormNote] = useState("");

  // Inspect sheets for Course & Tutoring items from the unified schedule
  const [inspectedCourseId, setInspectedCourseId] = useState<string | null>(
    null,
  );
  const [inspectedSessionId, setInspectedSessionId] = useState<string | null>(
    null,
  );
  const [inspectedProjected, setInspectedProjected] =
    useState<ProjectedTutoringSession | null>(null);

  const allTimeBlocks = routineQuery.data?.allTimeBlocks ?? [];
  const courses = academicsQuery.data?.courses ?? [];
  const tutoringClasses = tutoringQuery.data?.tutoringClasses ?? [];
  const tutoringSessions = tutoringQuery.data?.tutoringSessions ?? [];

  const weekDateKeys = useMemo(
    () => getMondayWeekDateKeys(selectedDateKey),
    [selectedDateKey],
  );

  const openCreateBlockSheet = (dateKey = selectedDateKey) => {
    setEditingBlock(null);
    setFormTitle("");
    setFormDateKey(dateKey);
    setFormStartHm("09:00");
    setFormEndHm("10:30");
    setFormCategory("life");
    setFormNote("");
    setBlockSheetOpen(true);
  };

  const openEditBlockSheet = (block: TimeBlockItem) => {
    setEditingBlock(block);
    setFormTitle(block.title);
    setFormDateKey(block.dateKey);
    setFormStartHm(block.startTimeHm);
    setFormEndHm(
      formatMinutesToHm(parseHmToMinutes(block.startTimeHm) + block.durationMin),
    );
    setFormCategory(block.category);
    setFormNote(block.note ?? "");
    setBlockSheetOpen(true);
  };

  // Deep-link from Spotlight Search
  useEffect(() => {
    if (!pendingDeepLink || pendingDeepLink.tab !== "schedule") return;
    if (pendingDeepLink.dateKey) {
      setSelectedDateKey(pendingDeepLink.dateKey);
    }
    if (pendingDeepLink.entityKind === "timeBlock") {
      const target = allTimeBlocks.find(
        (b) => b.id === pendingDeepLink.entityId,
      );
      if (target) {
        openEditBlockSheet(target);
        clearDeepLink(pendingDeepLink.nonce);
      }
    } else {
      clearDeepLink(pendingDeepLink.nonce);
    }
  }, [allTimeBlocks, clearDeepLink, pendingDeepLink, setSelectedDateKey]);

  const buildEntriesForDate = useMemo(() => {
    const classMap = new Map(tutoringClasses.map((c) => [c.id, c]));

    return (dateKey: string): readonly UnifiedScheduleEntry[] => {
      const dow = getDayOfWeekFromDateKey(dateKey);
      const list: UnifiedScheduleEntry[] = [];

      // 1. University Courses matching day of week
      for (const course of courses) {
        if (course.dayOfWeek !== dow) continue;
        const checkedToday = course.lastCheckInDateKey === dateKey;
        const details = [
          course.room ? `Phòng ${course.room}` : "",
          course.periodLabel,
          course.lecturer,
        ]
          .filter(Boolean)
          .join(" · ");
        list.push({
          kind: "course",
          id: `course-${course.id}`,
          startTimeHm: course.startTimeHm,
          endTimeHm: course.endTimeHm,
          title: `${course.code} — ${course.name}`,
          subtitle: details || `${course.credits} tín chỉ`,
          badge: "Học vụ",
          accentBarClass: "bg-primary dark:bg-emerald-400",
          badgeClass:
            "bg-primary/15 text-primary dark:bg-emerald-400/15 dark:text-emerald-300",
          completed: checkedToday,
          raw: course,
        });
      }

      // 2. Tutoring Sessions on dateKey
      for (const session of tutoringSessions) {
        if (session.dateKey !== dateKey) continue;
        const cls = classMap.get(session.classId);
        const endHm = formatMinutesToHm(
          parseHmToMinutes(session.startTimeHm) + session.durationMin,
        );
        list.push({
          kind: "tutoring",
          id: `session-${session.id}`,
          startTimeHm: session.startTimeHm,
          endTimeHm: endHm,
          title: cls ? `Dạy ${cls.studentName} (${cls.subject})` : session.topic,
          subtitle: `${session.mode} · ${session.topic}`,
          badge: session.status === "makeup_pending" ? "Dạy bù" : "Dạy thêm",
          accentBarClass: "bg-highlight-gold",
          badgeClass: "bg-highlight-gold/15 text-highlight-gold",
          completed: session.status === "completed",
          raw: session,
          tutoringClass: cls,
        });
      }

      // 2b. Projected future-week recurring Tutoring slots (read-only preview)
      const projectedTutoring = buildProjectedTutoringSessionsForDates(
        tutoringClasses,
        tutoringSessions,
        [dateKey],
        today,
      );
      for (const proj of projectedTutoring) {
        const cls = classMap.get(proj.classId);
        const endHm = formatMinutesToHm(
          parseHmToMinutes(proj.startTimeHm) + proj.durationMin,
        );
        list.push({
          kind: "tutoringProjected",
          id: proj.id,
          startTimeHm: proj.startTimeHm,
          endTimeHm: endHm,
          title: cls ? `Dạy ${cls.studentName} (${cls.subject})` : proj.topic,
          subtitle: `${proj.mode} · Lịch cố định dự kiến`,
          badge: "Dự kiến · Dạy thêm",
          accentBarClass: "bg-highlight-gold/55",
          badgeClass: "bg-surface-subtle text-text-muted",
          completed: false,
          raw: proj,
          tutoringClass: cls,
        });
      }

      // 3. Personal TimeBlocks on dateKey
      for (const block of allTimeBlocks) {
        if (block.dateKey !== dateKey) continue;
        const endHm = formatMinutesToHm(
          parseHmToMinutes(block.startTimeHm) + block.durationMin,
        );
        list.push({
          kind: "timeBlock",
          id: `tb-${block.id}`,
          startTimeHm: block.startTimeHm,
          endTimeHm: endHm,
          title: block.title,
          subtitle: block.note ?? "",
          badge: CATEGORY_LABELS[block.category],
          accentBarClass: "bg-accent-lime",
          badgeClass:
            "bg-accent-lime/20 text-primary dark:text-accent-lime",
          completed: block.completed,
          raw: block,
        });
      }

      return list.sort((a, b) => a.startTimeHm.localeCompare(b.startTimeHm));
    };
  }, [allTimeBlocks, courses, today, tutoringClasses, tutoringSessions]);

  const selectedDayEntries = useMemo(
    () => buildEntriesForDate(selectedDateKey),
    [buildEntriesForDate, selectedDateKey],
  );

  const groupedByPeriod = useMemo(() => {
    const groups: Record<
      "morning" | "afternoon" | "evening",
      UnifiedScheduleEntry[]
    > = {
      morning: [],
      afternoon: [],
      evening: [],
    };
    for (const entry of selectedDayEntries) {
      groups[getPeriodBucket(entry.startTimeHm)].push(entry);
    }
    return groups;
  }, [selectedDayEntries]);

  const weekSummaryMap = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly entries: readonly UnifiedScheduleEntry[];
        readonly hasCourse: boolean;
        readonly hasTutoring: boolean;
        readonly hasBlock: boolean;
      }
    >();
    for (const key of weekDateKeys) {
      const entries = buildEntriesForDate(key);
      map.set(key, {
        entries,
        hasCourse: entries.some((e) => e.kind === "course"),
        hasTutoring: entries.some(
          (e) => e.kind === "tutoring" || e.kind === "tutoringProjected",
        ),
        hasBlock: entries.some((e) => e.kind === "timeBlock"),
      });
    }
    return map;
  }, [buildEntriesForDate, weekDateKeys]);

  const handleSaveBlock = async () => {
    const title = formTitle.trim();
    if (!title) {
      haptics.warning();
      toast.error("Vui lòng nhập nội dung lịch trình");
      return;
    }

    const durationMin = computeDurationMinutes(formStartHm, formEndHm);

    if (editingBlock) {
      await updateBlockMutation.mutateAsync({
        blockId: editingBlock.id,
        patch: {
          dateKey: formDateKey,
          startTimeHm: formStartHm,
          durationMin,
          title,
          category: formCategory,
          note: formNote,
        },
      });
      haptics.success();
      toast.success("Đã cập nhật lịch trình");
    } else {
      await addBlockMutation.mutateAsync({
        dateKey: formDateKey,
        startTimeHm: formStartHm,
        durationMin,
        title,
        category: formCategory,
        note: formNote,
      });
      setSelectedDateKey(formDateKey);
    }
    setBlockSheetOpen(false);
  };

  const handleDeleteEditingBlock = async () => {
    if (!editingBlock) return;
    await deleteBlockMutation.mutateAsync({ blockId: editingBlock.id });
    setBlockSheetOpen(false);
  };

  const inspectedCourse = inspectedCourseId
    ? courses.find((c) => c.id === inspectedCourseId) ?? null
    : null;
  const inspectedSession = inspectedSessionId
    ? tutoringSessions.find((s) => s.id === inspectedSessionId) ?? null
    : null;
  const inspectedSessionClass = inspectedSession
    ? tutoringClasses.find((c) => c.id === inspectedSession.classId) ?? null
    : null;
  const inspectedProjectedClass = inspectedProjected
    ? tutoringClasses.find((c) => c.id === inspectedProjected.classId) ?? null
    : null;

  const isLoading =
    routineQuery.isLoading &&
    academicsQuery.isLoading &&
    tutoringQuery.isLoading;

  if (isLoading) {
    return <ShimmerSkeleton rows={4} />;
  }

  const weekStartShort = formatDateKeyShortVN(weekDateKeys[0] ?? today);
  const weekEndShort = formatDateKeyShortVN(weekDateKeys[6] ?? today);

  return (
    <div className="space-y-4 pb-6">
      {/* Top Bar: Week Navigation + Day/Week Toggle + Add Button */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setSelectedDateKey(addDaysToDateKey(selectedDateKey, -7));
            }}
            aria-label="Tuần trước"
            className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setSelectedDateKey(today);
            }}
            className="tanage-chrome tanage-tabular min-h-[34px] shrink-0 whitespace-nowrap rounded-xl border border-border-glass bg-surface-solid px-2 text-[12px] font-bold text-text-main active:scale-95"
          >
            {weekStartShort}–{weekEndShort}
          </button>

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setSelectedDateKey(addDaysToDateKey(selectedDateKey, 7));
            }}
            aria-label="Tuần sau"
            className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="flex rounded-xl border border-border-glass bg-surface-subtle p-0.5">
            {(["day", "week"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setSubTab("schedule", mode);
                }}
                className={cn(
                  "tanage-chrome min-h-[30px] rounded-lg px-2 text-[12px] font-bold transition-colors",
                  viewMode === mode
                    ? "bg-surface-solid text-text-main shadow-xs"
                    : "text-text-muted",
                )}
              >
                {mode === "day" ? "Ngày" : "Tuần"}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              openCreateBlockSheet(selectedDateKey);
            }}
            className="tanage-chrome inline-flex min-h-[34px] items-center gap-1 rounded-xl bg-accent-lime px-2.5 text-[12px] font-bold text-accent-lime-foreground active:scale-95"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Thêm</span>
          </button>
        </div>
      </div>

      {/* 7-Day Week Strip (Fits 100% Width — Never Clips CN) */}
      <div className="grid grid-cols-7 gap-1">
        {weekDateKeys.map((dateKey) => {
          const dow = getDayOfWeekFromDateKey(dateKey);
          const dayNum = dateKey.slice(8, 10);
          const isSelected = dateKey === selectedDateKey;
          const isToday = dateKey === today;
          const summary = weekSummaryMap.get(dateKey);

          return (
            <button
              key={dateKey}
              type="button"
              onClick={() => {
                haptics.tick();
                setSelectedDateKey(dateKey);
                if (viewMode === "week") {
                  setSubTab("schedule", "day");
                }
              }}
              className={cn(
                "tanage-chrome flex min-h-[60px] flex-col items-center justify-center rounded-2xl border py-1.5 transition-all active:scale-95",
                isSelected
                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground shadow-sm"
                  : isToday
                    ? "border-primary/45 bg-primary/10 text-text-main dark:border-accent-lime/45"
                    : "border-border-glass bg-surface-glass text-text-main",
              )}
            >
              <span
                className={cn(
                  "text-[11px] font-semibold",
                  isSelected ? "opacity-90" : "text-text-muted",
                )}
              >
                {getDayOfWeekShortLabel(dow)}
              </span>
              <span className="tanage-tabular mt-0.5 font-mono text-[14px] font-extrabold">
                {dayNum}
              </span>
              <div className="mt-1 flex h-1.5 items-center gap-0.5">
                {summary?.hasCourse && (
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      isSelected
                        ? "bg-accent-lime-foreground/80"
                        : "bg-primary dark:bg-emerald-400",
                    )}
                  />
                )}
                {summary?.hasTutoring && (
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      isSelected
                        ? "bg-accent-lime-foreground/80"
                        : "bg-highlight-gold",
                    )}
                  />
                )}
                {summary?.hasBlock && (
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      isSelected
                        ? "bg-accent-lime-foreground"
                        : "bg-accent-lime",
                    )}
                  />
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* MODE 1: Day Timeline View */}
      {viewMode === "day" ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <h2 className="text-[15px] font-bold text-text-main">
              {selectedDateKey === today
                ? `Hôm nay · ${formatDateKeyWithWeekdayVN(selectedDateKey)}`
                : formatDateKeyWithWeekdayVN(selectedDateKey)}
            </h2>
            <span className="text-[12px] font-semibold text-text-muted">
              {selectedDayEntries.length} mục
            </span>
          </div>

          {selectedDayEntries.length === 0 ? (
            <div className="tanage-glass-card rounded-3xl px-5 py-8 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-subtle text-primary dark:text-accent-lime">
                <CalendarDays className="h-6 w-6" />
              </div>
              <p className="mt-3 text-[15px] font-bold text-text-main">
                Chưa có lịch trình nào
              </p>
              <p className="mt-1 text-[13px] leading-relaxed text-text-muted">
                Điền khung giờ cá nhân tại đây hoặc thêm môn học / ca dạy để tự
                động hiện lên bảng thời gian.
              </p>
              <button
                type="button"
                onClick={() => openCreateBlockSheet(selectedDateKey)}
                className="tanage-chrome mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-2xl bg-accent-lime px-4 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
              >
                <Plus className="h-4 w-4" />
                <span>Thêm khung giờ cho ngày này</span>
              </button>
            </div>
          ) : (
            (["morning", "afternoon", "evening"] as const).map((period) => {
              const items = groupedByPeriod[period];
              if (items.length === 0) return null;
              return (
                <section key={period} className="space-y-2">
                  <h3 className="px-0.5 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                    {PERIOD_LABELS[period]}
                  </h3>

                  <div className="space-y-2.5">
                    {items.map((entry) => {
                      const handlePrimaryAction = () => {
                        if (entry.kind === "timeBlock") {
                          haptics.tick();
                          toggleBlockMutation.mutate({ blockId: entry.raw.id });
                        } else if (entry.kind === "course") {
                          if (entry.completed) return;
                          haptics.success();
                          checkInCourseMutation.mutate({
                            courseId: entry.raw.id,
                            todayDateKey: selectedDateKey,
                          });
                        } else if (entry.kind === "tutoring") {
                          if (entry.completed) return;
                          haptics.success();
                          completeTutoringMutation.mutate({
                            sessionId: entry.raw.id,
                          });
                        }
                      };

                      const handleInspect = () => {
                        haptics.tick();
                        if (entry.kind === "timeBlock") {
                          openEditBlockSheet(entry.raw);
                        } else if (entry.kind === "course") {
                          setInspectedCourseId(entry.raw.id);
                        } else if (entry.kind === "tutoring") {
                          setInspectedSessionId(entry.raw.id);
                        } else {
                          setInspectedProjected(entry.raw);
                        }
                      };

                      const card = (
                        <article
                          className={cn(
                            "relative flex items-stretch gap-3 overflow-hidden rounded-3xl p-3.5 transition-opacity",
                            entry.kind === "tutoringProjected"
                              ? "border border-dashed border-border-glass bg-surface-subtle/35"
                              : "tanage-glass-card",
                            entry.completed && "opacity-70",
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              "w-1 shrink-0 rounded-full",
                              entry.accentBarClass,
                            )}
                          />

                          <button
                            type="button"
                            onClick={handleInspect}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="tanage-tabular font-mono text-[13px] font-bold text-primary dark:text-accent-lime">
                                {entry.startTimeHm} – {entry.endTimeHm}
                              </span>
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[11px] font-bold",
                                  entry.badgeClass,
                                )}
                              >
                                {entry.badge}
                              </span>
                            </div>

                            <h4
                              className={cn(
                                "mt-1.5 text-[15px] leading-snug font-bold text-text-main break-words",
                                entry.completed &&
                                  "line-through text-text-muted",
                              )}
                            >
                              {entry.title}
                            </h4>

                            {entry.subtitle && (
                              <p className="mt-1 text-[13px] leading-snug text-text-muted break-words">
                                {entry.subtitle}
                              </p>
                            )}
                          </button>

                          {entry.kind !== "tutoringProjected" && (
                            <button
                              type="button"
                              onClick={handlePrimaryAction}
                              aria-label={
                                entry.completed
                                  ? `Đã hoàn thành ${entry.title}`
                                  : `Đánh dấu xong ${entry.title}`
                              }
                              className={cn(
                                "tanage-chrome my-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border transition-colors active:scale-95",
                                entry.completed
                                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                                  : "border-border-glass bg-surface-subtle text-text-muted hover:text-text-main",
                              )}
                            >
                              <Check className="h-4 w-4" />
                            </button>
                          )}
                        </article>
                      );

                      if (entry.kind === "timeBlock") {
                        return (
                          <SwipeActionCard
                            key={entry.id}
                            leftAction={{
                              label: entry.completed ? "Mở lại" : "Xong",
                              icon: <Check className="h-4 w-4" />,
                              tone: "lime",
                              onTrigger: handlePrimaryAction,
                            }}
                            rightAction={{
                              label: "Sửa",
                              icon: <Clock3 className="h-4 w-4" />,
                              tone: "gold",
                              onTrigger: handleInspect,
                            }}
                          >
                            {card}
                          </SwipeActionCard>
                        );
                      }

                      return <div key={entry.id}>{card}</div>;
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>
      ) : (
        /* MODE 2: Week Overview (7 Stacked Day Cards) */
        <div className="space-y-2.5">
          {weekDateKeys.map((dateKey) => {
            const summary = weekSummaryMap.get(dateKey);
            const entries = summary?.entries ?? [];
            const isToday = dateKey === today;

            return (
              <section
                key={dateKey}
                className={cn(
                  "tanage-glass-card rounded-3xl p-3.5",
                  isToday && "border-primary/45 dark:border-accent-lime/45",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setSelectedDateKey(dateKey);
                      setSubTab("schedule", "day");
                    }}
                    className="flex min-w-0 items-center gap-2 text-left"
                  >
                    <span className="text-[14px] font-bold text-text-main">
                      {formatDateKeyWithWeekdayVN(dateKey)}
                    </span>
                    {isToday && (
                      <span className="rounded-full bg-accent-lime/20 px-2 py-0.5 text-[11px] font-bold text-primary dark:text-accent-lime">
                        Hôm nay
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      openCreateBlockSheet(dateKey);
                    }}
                    aria-label={`Thêm lịch ngày ${formatDateKeyShortVN(dateKey)}`}
                    className="tanage-chrome flex h-8 w-8 items-center justify-center rounded-xl bg-surface-subtle text-text-main active:scale-95"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>

                {entries.length === 0 ? (
                  <p className="mt-2 text-[13px] text-text-muted">Trống</p>
                ) : (
                  <div className="mt-2.5 space-y-1.5">
                    {entries.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => {
                          haptics.tick();
                          setSelectedDateKey(dateKey);
                          if (entry.kind === "timeBlock") {
                            openEditBlockSheet(entry.raw);
                          } else {
                            setSubTab("schedule", "day");
                          }
                        }}
                        className="flex w-full items-start gap-2 rounded-xl bg-surface-subtle/60 px-2.5 py-2 text-left"
                      >
                        <span
                          className={cn(
                            "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                            entry.accentBarClass,
                          )}
                        />
                        <span className="tanage-tabular shrink-0 font-mono text-[12px] font-bold text-primary dark:text-accent-lime">
                          {entry.startTimeHm}
                        </span>
                        <span
                          className={cn(
                            "min-w-0 flex-1 text-[13px] leading-snug font-medium text-text-main break-words",
                            entry.completed && "line-through text-text-muted",
                          )}
                        >
                          {entry.title}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* 2-Tier Form Sheet: Add / Edit Personal TimeBlock */}
      <MobileBottomSheet
        open={blockSheetOpen}
        onOpenChange={setBlockSheetOpen}
        title={editingBlock ? "Chi tiết & Sửa lịch trình" : "Thêm vào lịch trình"}
        description={
          editingBlock
            ? formatTimeRange(editingBlock.startTimeHm, editingBlock.durationMin)
            : "Điền khung giờ cho ngày bạn chọn"
        }
        footer={
          <div className="flex items-center gap-2">
            {editingBlock && (
              <button
                type="button"
                onClick={() => void handleDeleteEditingBlock()}
                aria-label="Xóa khung giờ"
                className="tanage-chrome flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-alert-coral active:scale-95"
              >
                <Trash2 className="h-5 w-5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSaveBlock()}
              disabled={
                addBlockMutation.isPending || updateBlockMutation.isPending
              }
              className="tanage-chrome min-h-[48px] flex-1 rounded-2xl bg-accent-lime px-4 text-[15px] font-bold text-accent-lime-foreground active:scale-98 disabled:opacity-50"
            >
              {editingBlock ? "Lưu thay đổi" : "Lưu vào lịch trình"}
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Nội dung công việc *
            </label>
            <input
              type="text"
              value={formTitle}
              onChange={(e) => setFormTitle(e.target.value)}
              placeholder="Ví dụ: Làm bài tập lớn, đi thư viện, tập thể dục..."
              className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
            />
          </div>

          <DateTimePickerRow
            dateKey={formDateKey}
            onDateKeyChange={setFormDateKey}
            dateQuickChips={buildDefaultDateChips(today)}
            timeHm={formStartHm}
            onTimeHmChange={(nextStart) => {
              const prevDur = computeDurationMinutes(formStartHm, formEndHm);
              setFormStartHm(nextStart);
              setFormEndHm(
                formatMinutesToHm(parseHmToMinutes(nextStart) + prevDur),
              );
            }}
            endTimeHm={formEndHm}
            onEndTimeHmChange={setFormEndHm}
            timeQuickChips={QUICK_TIMES}
          />

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Phân loại
            </label>
            <div className="grid grid-cols-4 gap-1.5">
              {CATEGORY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setFormCategory(opt.value);
                  }}
                  className={cn(
                    "tanage-chrome min-h-[40px] rounded-xl border text-[12px] font-bold transition-colors",
                    formCategory === opt.value
                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                      : "border-border-glass bg-surface-subtle text-text-main",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <ExpandableSection
            label="Chi tiết thêm (Ghi chú)"
            summary={formNote ? formNote : "Địa điểm, đồ cần chuẩn bị..."}
            defaultOpen={Boolean(editingBlock)}
          >
            <textarea
              rows={3}
              value={formNote}
              onChange={(e) => setFormNote(e.target.value)}
              placeholder="Ghi chú thêm cho khung giờ này..."
              className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2.5 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
            />
          </ExpandableSection>

          {editingBlock && (
            <div className="space-y-2 rounded-2xl border border-border-glass bg-surface-subtle/50 p-3">
              <p className="text-[12px] font-bold text-text-muted">Dời nhanh</p>
              <div className="grid grid-cols-4 gap-1.5">
                {(
                  [
                    { mode: "plus15", label: "+15p" },
                    { mode: "plus30", label: "+30p" },
                    { mode: "evening", label: "Tối nay" },
                    { mode: "tomorrow", label: "Ngày mai" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.mode}
                    type="button"
                    onClick={async () => {
                      await rescheduleBlockMutation.mutateAsync({
                        blockId: editingBlock.id,
                        mode: item.mode,
                      });
                      setBlockSheetOpen(false);
                    }}
                    className="tanage-chrome min-h-[38px] rounded-xl border border-border-glass bg-surface-solid text-[12px] font-semibold text-text-main active:scale-95"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </MobileBottomSheet>

      {/* Course Quick Inspect Sheet */}
      <MobileBottomSheet
        open={inspectedCourse !== null}
        onOpenChange={(open) => {
          if (!open) setInspectedCourseId(null);
        }}
        title={
          inspectedCourse
            ? `${inspectedCourse.code} — ${inspectedCourse.name}`
            : ""
        }
        description={
          inspectedCourse
            ? `${inspectedCourse.startTimeHm} – ${inspectedCourse.endTimeHm} · ${inspectedCourse.credits} tín chỉ`
            : undefined
        }
      >
        {inspectedCourse && (
          <div className="space-y-3.5 pb-2">
            <div className="space-y-2 rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5 text-[13px]">
              {inspectedCourse.room && (
                <p className="flex items-center gap-2 text-text-main">
                  <MapPin className="h-4 w-4 text-primary dark:text-accent-lime" />
                  <span>Phòng {inspectedCourse.room}</span>
                </p>
              )}
              {inspectedCourse.lecturer && (
                <p className="flex items-center gap-2 text-text-main">
                  <BookOpen className="h-4 w-4 text-text-muted" />
                  <span>{inspectedCourse.lecturer}</span>
                </p>
              )}
              <p className="text-text-muted">
                Chuyên cần: Có mặt{" "}
                <strong className="text-text-main">
                  {inspectedCourse.attendedCount}
                </strong>{" "}
                · Nghỉ{" "}
                <strong className="text-text-main">
                  {inspectedCourse.absentCount}/{inspectedCourse.maxAllowedAbsences}
                </strong>
              </p>
              {inspectedCourse.bringNote && (
                <p className="text-text-main">
                  <strong>Cần mang:</strong> {inspectedCourse.bringNote}
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={inspectedCourse.lastCheckInDateKey === selectedDateKey}
                onClick={() => {
                  checkInCourseMutation.mutate({
                    courseId: inspectedCourse.id,
                    todayDateKey: selectedDateKey,
                  });
                  setInspectedCourseId(null);
                }}
                className="tanage-chrome min-h-[46px] rounded-2xl bg-accent-lime text-[14px] font-bold text-accent-lime-foreground disabled:opacity-45"
              >
                {inspectedCourse.lastCheckInDateKey === selectedDateKey
                  ? "Đã điểm danh"
                  : "Có mặt"}
              </button>
              <button
                type="button"
                disabled={inspectedCourse.lastCheckInDateKey === selectedDateKey}
                onClick={() => {
                  absenceCourseMutation.mutate({
                    courseId: inspectedCourse.id,
                    todayDateKey: selectedDateKey,
                  });
                  setInspectedCourseId(null);
                }}
                className="tanage-chrome min-h-[46px] rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-[14px] font-bold text-alert-coral disabled:opacity-45"
              >
                Báo nghỉ (+1)
              </button>
            </div>

            {onOpenAcademicsTab && (
              <button
                type="button"
                onClick={() => {
                  setInspectedCourseId(null);
                  onOpenAcademicsTab();
                }}
                className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle text-[13px] font-semibold text-text-main"
              >
                <span>Mở &amp; Sửa trong mục Học vụ</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </MobileBottomSheet>

      {/* Tutoring Session Quick Inspect Sheet */}
      <MobileBottomSheet
        open={inspectedSession !== null}
        onOpenChange={(open) => {
          if (!open) setInspectedSessionId(null);
        }}
        title={
          inspectedSessionClass
            ? `Ca dạy: ${inspectedSessionClass.studentName}`
            : "Chi tiết ca dạy"
        }
        description={
          inspectedSession
            ? `${formatDateKeyWithWeekdayVN(inspectedSession.dateKey)} · ${formatTimeRange(inspectedSession.startTimeHm, inspectedSession.durationMin)}`
            : undefined
        }
      >
        {inspectedSession && (
          <div className="space-y-3.5 pb-2">
            <div className="space-y-1.5 rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5 text-[13px]">
              <p className="flex items-center gap-2 font-semibold text-text-main">
                <GraduationCap className="h-4 w-4 text-highlight-gold" />
                <span>{inspectedSession.topic}</span>
              </p>
              <p className="text-text-muted">Hình thức: {inspectedSession.mode}</p>
              {inspectedSession.sessionNote && (
                <p className="text-text-main">{inspectedSession.sessionNote}</p>
              )}
            </div>

            {inspectedSession.status !== "completed" && (
              <button
                type="button"
                onClick={() => {
                  completeTutoringMutation.mutate({
                    sessionId: inspectedSession.id,
                  });
                  setInspectedSessionId(null);
                }}
                className="tanage-chrome min-h-[46px] w-full rounded-2xl bg-accent-lime text-[14px] font-bold text-accent-lime-foreground"
              >
                Chốt đã dạy xong
              </button>
            )}

            {onOpenTutoringTab && (
              <button
                type="button"
                onClick={() => {
                  setInspectedSessionId(null);
                  onOpenTutoringTab();
                }}
                className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle text-[13px] font-semibold text-text-main"
              >
                <span>Quản lý trong mục Dạy thêm</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </MobileBottomSheet>
      {/* Projected Future Tutoring Slot Preview Sheet */}
      <MobileBottomSheet
        open={inspectedProjected !== null}
        onOpenChange={(open) => {
          if (!open) setInspectedProjected(null);
        }}
        title={
          inspectedProjectedClass
            ? `Dự kiến: ${inspectedProjectedClass.studentName}`
            : "Ca dạy dự kiến"
        }
        description={
          inspectedProjected
            ? `${formatDateKeyWithWeekdayVN(inspectedProjected.dateKey)} · ${formatTimeRange(inspectedProjected.startTimeHm, inspectedProjected.durationMin)}`
            : undefined
        }
      >
        {inspectedProjected && (
          <div className="space-y-3.5 pb-2">
            <div className="space-y-1.5 rounded-2xl border border-dashed border-border-glass bg-surface-subtle/50 p-3.5 text-[13px]">
              <p className="flex items-center gap-2 font-semibold text-text-main">
                <GraduationCap className="h-4 w-4 text-highlight-gold" />
                <span>{inspectedProjected.topic}</span>
              </p>
              <p className="text-text-muted">
                Hình thức: {inspectedProjected.mode}
              </p>
              <p className="text-[12px] text-text-muted">
                Đây là lịch xem trước từ cài đặt cố định hàng tuần — ca dạy thật
                sẽ tự tạo khi bước sang tuần đó.
              </p>
            </div>

            {onOpenTutoringTab && (
              <button
                type="button"
                onClick={() => {
                  setSelectedTutoringClassId(inspectedProjected.classId);
                  setInspectedProjected(null);
                  onOpenTutoringTab();
                }}
                className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-2xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground"
              >
                <span>Mở lớp trong mục Dạy thêm</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </MobileBottomSheet>
    </div>
  );
}
