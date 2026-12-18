import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  CalendarClock,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  GraduationCap,
  Phone,
  Plus,
  Star,
  Trash2,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import { AttachmentGalleryStrip } from "@/components/media/AttachmentGalleryStrip";
import {
  DateTimePickerRow,
  buildDefaultDateChips,
} from "@/components/ui/date-time-picker-row";
import { ExpandableSection } from "@/components/ui/expandable-section";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ShimmerSkeleton } from "@/components/ui/shimmer-skeleton";
import { SwipeActionCard } from "@/components/ui/swipe-action-card";
import { RecurringScheduleEditor } from "@/features/tutoring/recurring-schedule-editor";
import { cn } from "@/lib/cn";
import {
  addDaysToDateKey,
  diffDaysFromTodayVN,
  formatDateKeyShortVN,
  formatDateKeyWithWeekdayVN,
  formatShortVnd,
  formatTimeRange,
  formatVnd,
  getMonthKeyFromDateKey,
  getNextWeekdayDateKey,
  sanitizeVNPhone,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  buildProjectedTutoringSessionsForDates,
  formatRecurringSlotsSummary,
  getClassRecurringSlots,
  getWeekBoundsVN,
  isSessionRemainingInCurrentWeek,
  isSessionUncompletedPast,
  normalizeRecurringSlots,
} from "@/lib/tutoring-schedule";
import type { ProjectedTutoringSession } from "@/lib/tutoring-schedule";
import { useVietnamClock } from "@/pwa/useVietnamClock";
import {
  useAddTutoringClassMutation,
  useAddTutoringSessionMutation,
  useCollectTuitionMutation,
  useCompleteTutoringSessionMutation,
  useDeleteLessonLogMutation,
  useDeleteTutoringClassMutation,
  useDeleteTutoringSessionMutation,
  useEnsureCurrentWeekTutoringSync,
  useRescheduleTutoringSessionMutation,
  useSaveLessonLogMutation,
  useTutoringOverviewQuery,
  useUpdateTutoringClassProfileMutation,
  useUpdateTutoringSessionMutation,
} from "@/queries/use-tutoring-queries";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type {
  TutoringClassItem,
  TutoringRecurringSlot,
  TutoringSessionItem,
  TutoringSessionMode,
  UnderstandingLevel,
} from "@/types/domain";

export interface TutoringViewProps {
  readonly openCreateClassSignal?: number;
}

type TutoringSubTab = "schedule" | "classes";
type ClassDetailTab = "summary" | "lesson" | "edit";

type DayTimelineItem =
  | { readonly kind: "real"; readonly session: TutoringSessionItem }
  | { readonly kind: "projected"; readonly projected: ProjectedTutoringSession };

interface DayScheduleGroup {
  readonly dateKey: string;
  readonly items: readonly DayTimelineItem[];
}

const SUB_TABS: readonly {
  readonly value: TutoringSubTab;
  readonly label: string;
}[] = [
  { value: "schedule", label: "Lịch dạy" },
  { value: "classes", label: "Lớp & Học phí" },
] as const;

const CLASS_DETAIL_TABS: readonly {
  readonly value: ClassDetailTab;
  readonly label: string;
}[] = [
  { value: "summary", label: "Tóm tắt" },
  { value: "lesson", label: "Giáo án" },
  { value: "edit", label: "Sửa lớp" },
] as const;

const DURATION_OPTIONS = [60, 90, 120] as const;

function computeWeekOffsetFromToday(
  targetDateKey: string,
  todayDateKey: string,
): number {
  const { mondayKey: todayMonday } = getWeekBoundsVN(todayDateKey);
  const { mondayKey: targetMonday } = getWeekBoundsVN(targetDateKey);
  return Math.round(diffDaysFromTodayVN(targetMonday, todayMonday) / 7);
}

export function TutoringView({ openCreateClassSignal = 0 }: TutoringViewProps) {
  const { clock } = useVietnamClock();
  const today = clock.isoDateKey;
  const tomorrow = useMemo(() => addDaysToDateKey(today, 1), [today]);
  const currentMonthKey = getMonthKeyFromDateKey(today);

  useEnsureCurrentWeekTutoringSync(today, true);

  const tutoringQuery = useTutoringOverviewQuery();
  const addClassMutation = useAddTutoringClassMutation();
  const updateClassMutation = useUpdateTutoringClassProfileMutation();
  const deleteClassMutation = useDeleteTutoringClassMutation();
  const addSessionMutation = useAddTutoringSessionMutation();
  const updateSessionMutation = useUpdateTutoringSessionMutation();
  const deleteSessionMutation = useDeleteTutoringSessionMutation();
  const completeSessionMutation = useCompleteTutoringSessionMutation();
  const rescheduleSessionMutation = useRescheduleTutoringSessionMutation();
  const collectTuitionMutation = useCollectTuitionMutation();
  const saveLessonLogMutation = useSaveLessonLogMutation();
  const deleteLessonLogMutation = useDeleteLessonLogMutation();

  const rawSubTab = useUIShellStore((s) => s.activeSubTabs.tutoring);
  const setSubTabStore = useUIShellStore((s) => s.setSubTab);
  const selectedClassIdStore = useUIShellStore((s) => s.selectedTutoringClassId);
  const setSelectedClassId = useUIShellStore(
    (s) => s.setSelectedTutoringClassId,
  );
  const pendingDeepLink = useUIShellStore((s) => s.pendingDeepLink);
  const clearDeepLink = useUIShellStore((s) => s.clearDeepLink);

  const subTab: TutoringSubTab =
    rawSubTab === "classes" ? "classes" : "schedule";
  const setSubTab = (next: TutoringSubTab) => setSubTabStore("tutoring", next);

  const classes = tutoringQuery.data?.tutoringClasses ?? [];
  const sessions = tutoringQuery.data?.tutoringSessions ?? [];

  // Weekly navigation (0 = current week, -1 = last week, +1 = next week)
  const [weekOffset, setWeekOffset] = useState(0);
  // Overdue / uncompleted past sessions quick-checkin drawer
  const [overdueSheetOpen, setOverdueSheetOpen] = useState(false);

  // Create Class Sheet
  const [createClassOpen, setCreateClassOpen] = useState(false);
  const [clsName, setClsName] = useState("");
  const [clsSubject, setClsSubject] = useState("");
  const [clsPhone, setClsPhone] = useState("");
  const [clsFee, setClsFee] = useState("250000");
  const [clsCycle, setClsCycle] = useState("8");
  const [clsInitialTaught, setClsInitialTaught] = useState("0");
  const [clsHomework, setClsHomework] = useState("");
  const [clsRecurringSlots, setClsRecurringSlots] = useState<
    readonly TutoringRecurringSlot[]
  >([]);
  const [clsAutoGenerate, setClsAutoGenerate] = useState(true);

  // Add/Edit Session Sheet
  const [sessionSheetOpen, setSessionSheetOpen] = useState(false);
  const [editingSession, setEditingSession] =
    useState<TutoringSessionItem | null>(null);
  const [sesClassId, setSesClassId] = useState("");
  const [sesDateKey, setSesDateKey] = useState(today);
  const [sesStartHm, setSesStartHm] = useState("18:30");
  const [sesDuration, setSesDuration] = useState(90);
  const [sesMode, setSesMode] = useState<TutoringSessionMode>("Offline");
  const [sesTopic, setSesTopic] = useState("");
  const [sesNote, setSesNote] = useState("");

  // Flexible Makeup Reschedule Sheet
  const [makeupSession, setMakeupSession] =
    useState<TutoringSessionItem | null>(null);
  const [makeupDateKey, setMakeupDateKey] = useState(
    addDaysToDateKey(today, 1),
  );
  const [makeupTimeHm, setMakeupTimeHm] = useState("19:00");

  // Clean 3-Tab Class Detail Sheet
  const [activeClassId, setActiveClassId] = useState<string | null>(null);
  const [classDetailTab, setClassDetailTab] =
    useState<ClassDetailTab>("summary");

  // Lesson log form state
  const [logTopic, setLogTopic] = useState("");
  const [logUnderstanding, setLogUnderstanding] =
    useState<UnderstandingLevel>(4);
  const [logHomework, setLogHomework] = useState("");

  // Edit Class form state
  const [editStudentName, setEditStudentName] = useState("");
  const [editSubject, setEditSubject] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editFee, setEditFee] = useState("");
  const [editCycle, setEditCycle] = useState("");
  const [editTaught, setEditTaught] = useState("");
  const [editUnpaid, setEditUnpaid] = useState("");
  const [editHomework, setEditHomework] = useState("");
  const [editRecurringSlots, setEditRecurringSlots] = useState<
    readonly TutoringRecurringSlot[]
  >([]);

  const classMap = useMemo(
    () => new Map(classes.map((c) => [c.id, c])),
    [classes],
  );

  // Guard against stale selectedClassId if that class was deleted
  const effectiveSelectedClassId =
    selectedClassIdStore && classMap.has(selectedClassIdStore)
      ? selectedClassIdStore
      : null;

  useEffect(() => {
    if (selectedClassIdStore && classes.length > 0 && !classMap.has(selectedClassIdStore)) {
      setSelectedClassId(null);
    }
  }, [classMap, classes.length, selectedClassIdStore, setSelectedClassId]);

  useEffect(() => {
    if (openCreateClassSignal > 0) {
      openCreateClassForm();
    }
  }, [openCreateClassSignal]);

  const openCreateClassForm = () => {
    setClsName("");
    setClsSubject("");
    setClsPhone("");
    setClsFee("250000");
    setClsCycle("8");
    setClsInitialTaught("0");
    setClsHomework("");
    setClsRecurringSlots([]);
    setClsAutoGenerate(true);
    setCreateClassOpen(true);
  };

  const openCreateSessionForm = (defaultClassId?: string) => {
    if (classes.length === 0) {
      toast.info("Hãy tạo lớp dạy thêm trước khi xếp ca dạy");
      openCreateClassForm();
      return;
    }
    const targetClassId =
      defaultClassId ?? effectiveSelectedClassId ?? classes[0]!.id;
    const targetClass = classMap.get(targetClassId);
    const defaultSlot = targetClass
      ? getClassRecurringSlots(targetClass)[0]
      : undefined;

    setEditingSession(null);
    setSesClassId(targetClassId);
    setSesDateKey(today);
    setSesStartHm(defaultSlot?.startTimeHm ?? "18:30");
    setSesDuration(defaultSlot?.durationMin ?? 90);
    setSesMode(defaultSlot?.mode ?? "Offline");
    setSesTopic("");
    setSesNote("");
    setSessionSheetOpen(true);
  };

  const openEditSessionForm = (session: TutoringSessionItem) => {
    setEditingSession(session);
    setSesClassId(session.classId);
    setSesDateKey(session.dateKey);
    setSesStartHm(session.startTimeHm);
    setSesDuration(session.durationMin);
    setSesMode(session.mode);
    setSesTopic(session.topic);
    setSesNote(session.sessionNote);
    setSessionSheetOpen(true);
  };

  const openClassDetail = (
    cls: TutoringClassItem,
    tab: ClassDetailTab = "summary",
  ) => {
    setActiveClassId(cls.id);
    setClassDetailTab(tab);
    setLogTopic("");
    setLogUnderstanding(cls.understanding);
    setLogHomework("");
    setEditStudentName(cls.studentName);
    setEditSubject(cls.subject);
    setEditPhone(cls.phone);
    setEditFee(String(cls.feePerSession));
    setEditCycle(String(cls.cycleLength));
    setEditTaught(String(cls.taughtInCycle));
    setEditUnpaid(String(cls.unpaidAmount));
    setEditHomework(cls.nextHomework);
    setEditRecurringSlots(normalizeRecurringSlots(getClassRecurringSlots(cls)));
  };

  // Spotlight & Notification deep-link handler
  useEffect(() => {
    if (!pendingDeepLink || pendingDeepLink.tab !== "tutoring") return;
    if (pendingDeepLink.entityKind === "tutoringClass") {
      const target = classes.find((c) => c.id === pendingDeepLink.entityId);
      if (target) {
        setSelectedClassId(target.id);
        setWeekOffset(0);
        if (pendingDeepLink.subTab === "classes") {
          setSubTabStore("tutoring", "classes");
          openClassDetail(target, "summary");
        } else {
          setSubTabStore("tutoring", "schedule");
          setActiveClassId(null);
        }
        clearDeepLink(pendingDeepLink.nonce);
      }
    } else if (pendingDeepLink.entityKind === "tutoringSession") {
      const target = sessions.find((s) => s.id === pendingDeepLink.entityId);
      if (target) {
        setSubTabStore("tutoring", "schedule");
        setSelectedClassId(target.classId);
        setWeekOffset(computeWeekOffsetFromToday(target.dateKey, today));
        openEditSessionForm(target);
        clearDeepLink(pendingDeepLink.nonce);
      }
    } else {
      clearDeepLink(pendingDeepLink.nonce);
    }
  }, [
    classes,
    clearDeepLink,
    pendingDeepLink,
    sessions,
    setSelectedClassId,
    setSubTabStore,
    today,
  ]);

  // Remaining-this-week session counts (for class tabs & top metric strip)
  const { remainingThisWeekAllCount, remainingCountByClassId } = useMemo(() => {
    const byClass = new Map<string, number>();
    let total = 0;
    for (const s of sessions) {
      if (!isSessionRemainingInCurrentWeek(s, today)) continue;
      total += 1;
      byClass.set(s.classId, (byClass.get(s.classId) ?? 0) + 1);
    }
    return { remainingThisWeekAllCount: total, remainingCountByClassId: byClass };
  }, [sessions, today]);

  // Filtered classes & sessions based on selected class tab
  const filteredClasses = useMemo(() => {
    if (!effectiveSelectedClassId) return classes;
    return classes.filter((c) => c.id === effectiveSelectedClassId);
  }, [classes, effectiveSelectedClassId]);

  const filteredSessions = useMemo(() => {
    if (!effectiveSelectedClassId) return sessions;
    return sessions.filter((s) => s.classId === effectiveSelectedClassId);
  }, [effectiveSelectedClassId, sessions]);

  // Selected week bounds (Mon–Sun)
  const selectedWeekBounds = useMemo(() => {
    const anchor = addDaysToDateKey(today, weekOffset * 7);
    return getWeekBoundsVN(anchor);
  }, [today, weekOffset]);

  // Uncompleted sessions from past calendar days (< today), scoped to selected class tab
  const filteredUncompletedPast = useMemo(
    () =>
      filteredSessions
        .filter((s) => isSessionUncompletedPast(s, today))
        .slice()
        .sort((a, b) =>
          `${b.dateKey}${b.startTimeHm}`.localeCompare(
            `${a.dateKey}${a.startTimeHm}`,
          ),
        ),
    [filteredSessions, today],
  );

  // Completed sessions within the selected week (used for compact collapsed section in current week)
  const completedInSelectedWeek = useMemo(
    () =>
      filteredSessions
        .filter(
          (s) =>
            s.status === "completed" &&
            s.dateKey >= selectedWeekBounds.mondayKey &&
            s.dateKey <= selectedWeekBounds.sundayKey,
        )
        .slice()
        .reverse(),
    [filteredSessions, selectedWeekBounds],
  );

  // Build day-grouped timeline for selected week:
  // - weekOffset === 0 (Current week): Today pinned first -> Sunday, strictly hiding past days (< today)
  // - weekOffset < 0 (Past week): Full Mon–Sun history (completed + uncompleted)
  // - weekOffset > 0 (Future week): Real sessions (makeup/manual) + read-only projected recurring slots
  const dayGroups = useMemo<readonly DayScheduleGroup[]>(() => {
    const { weekDateKeys, mondayKey, sundayKey } = selectedWeekBounds;

    if (weekOffset === 0) {
      const remainingDays = weekDateKeys.filter((dk) => dk >= today);
      const groups: DayScheduleGroup[] = [];
      for (const dateKey of remainingDays) {
        const items: DayTimelineItem[] = filteredSessions
          .filter((s) => s.dateKey === dateKey && s.status !== "completed")
          .map((session) => ({ kind: "real", session }));
        if (items.length > 0) {
          groups.push({ dateKey, items });
        }
      }
      return groups;
    }

    if (weekOffset < 0) {
      const groups: DayScheduleGroup[] = [];
      for (const dateKey of weekDateKeys) {
        const items: DayTimelineItem[] = filteredSessions
          .filter((s) => s.dateKey === dateKey)
          .map((session) => ({ kind: "real", session }));
        if (items.length > 0) {
          groups.push({ dateKey, items });
        }
      }
      return groups;
    }

    // weekOffset > 0: Real sessions in future week + projected recurring slots
    const realInWeek = filteredSessions.filter(
      (s) => s.dateKey >= mondayKey && s.dateKey <= sundayKey,
    );
    const projectedInWeek = buildProjectedTutoringSessionsForDates(
      filteredClasses,
      sessions,
      weekDateKeys,
      today,
    );

    const groups: DayScheduleGroup[] = [];
    for (const dateKey of weekDateKeys) {
      const items: DayTimelineItem[] = [
        ...realInWeek
          .filter((s) => s.dateKey === dateKey)
          .map<DayTimelineItem>((session) => ({ kind: "real", session })),
        ...projectedInWeek
          .filter((p) => p.dateKey === dateKey)
          .map<DayTimelineItem>((projected) => ({
            kind: "projected",
            projected,
          })),
      ].sort((a, b) => {
        const timeA =
          a.kind === "real" ? a.session.startTimeHm : a.projected.startTimeHm;
        const timeB =
          b.kind === "real" ? b.session.startTimeHm : b.projected.startTimeHm;
        return timeA.localeCompare(timeB);
      });
      if (items.length > 0) {
        groups.push({ dateKey, items });
      }
    }
    return groups;
  }, [
    filteredClasses,
    filteredSessions,
    selectedWeekBounds,
    sessions,
    today,
    weekOffset,
  ]);

  const totalVisibleItemsInWeek = useMemo(
    () => dayGroups.reduce((sum, g) => sum + g.items.length, 0),
    [dayGroups],
  );

  const totalUnpaid = useMemo(
    () => classes.reduce((sum, c) => sum + c.unpaidAmount, 0),
    [classes],
  );
  const totalCollectedThisMonth = useMemo(
    () =>
      classes.reduce(
        (sum, c) => sum + (c.collectedByMonth[currentMonthKey] ?? 0),
        0,
      ),
    [classes, currentMonthKey],
  );

  const activeClass = activeClassId ? classMap.get(activeClassId) ?? null : null;

  const weekLabel = useMemo(() => {
    const range = `${formatDateKeyShortVN(selectedWeekBounds.mondayKey)}–${formatDateKeyShortVN(selectedWeekBounds.sundayKey)}`;
    if (weekOffset === 0) return `Tuần này · ${range}`;
    if (weekOffset === -1) return `Tuần trước · ${range}`;
    if (weekOffset === 1) return `Tuần sau · ${range}`;
    return range;
  }, [selectedWeekBounds, weekOffset]);

  const formatDayGroupHeading = (dateKey: string): string => {
    if (dateKey === today) {
      return `Hôm nay · ${formatDateKeyWithWeekdayVN(dateKey)}`;
    }
    if (dateKey === tomorrow) {
      return `Ngày mai · ${formatDateKeyWithWeekdayVN(dateKey)}`;
    }
    return formatDateKeyWithWeekdayVN(dateKey);
  };

  const handleCreateClass = async () => {
    const cleanName = clsName.trim();
    const cleanSubject = clsSubject.trim();
    if (!cleanName || !cleanSubject) {
      haptics.warning();
      toast.error("Vui lòng nhập tên học viên và môn dạy");
      return;
    }

    const normalizedSlots = normalizeRecurringSlots(clsRecurringSlots);
    const res = await addClassMutation.mutateAsync({
      studentName: cleanName,
      subject: cleanSubject,
      phone: clsPhone.trim(),
      feePerSession: Number.parseInt(clsFee.replace(/\D/g, ""), 10) || 250_000,
      cycleLength: Number.parseInt(clsCycle, 10) || 8,
      initialTaughtInCycle: Number.parseInt(clsInitialTaught, 10) || 0,
      nextHomework: clsHomework.trim(),
      recurringSlots: normalizedSlots,
      autoGenerateCurrentWeek: clsAutoGenerate,
    });

    haptics.success();
    if (res.generatedSessionsCount > 0) {
      toast.success(
        `Đã tạo lớp và tự xếp ${res.generatedSessionsCount} ca dạy trong tuần này`,
      );
    } else if (normalizedSlots.length > 0) {
      toast.success(
        `Đã tạo lớp ${res.data.studentName} (lịch cố định sẽ tự tạo từ đầu tuần tới)`,
      );
    } else {
      toast.success(`Đã tạo lớp ${res.data.studentName}`);
    }
    setCreateClassOpen(false);
  };

  const handleSaveSession = async () => {
    if (!sesClassId) {
      toast.error("Vui lòng chọn lớp học");
      return;
    }
    const cls = classMap.get(sesClassId);
    const topicText = sesTopic.trim() || `Buổi học ${cls?.subject ?? ""}`.trim();

    if (editingSession) {
      await updateSessionMutation.mutateAsync({
        sessionId: editingSession.id,
        patch: {
          classId: sesClassId,
          dateKey: sesDateKey,
          startTimeHm: sesStartHm,
          durationMin: sesDuration,
          mode: sesMode,
          topic: topicText,
          sessionNote: sesNote,
        },
      });
      haptics.success();
      toast.success("Đã cập nhật ca dạy");
    } else {
      await addSessionMutation.mutateAsync({
        classId: sesClassId,
        dateKey: sesDateKey,
        startTimeHm: sesStartHm,
        durationMin: sesDuration,
        mode: sesMode,
        topic: topicText,
        sessionNote: sesNote,
      });
      haptics.success();
      toast.success("Đã xếp ca dạy mới");
    }
    setSessionSheetOpen(false);
  };

  const handleConfirmMakeup = async () => {
    if (!makeupSession) return;
    const label = `${formatDateKeyWithWeekdayVN(makeupDateKey)} · ${makeupTimeHm}`;
    await rescheduleSessionMutation.mutateAsync({
      sessionId: makeupSession.id,
      targetDateKey: makeupDateKey,
      targetStartTimeHm: makeupTimeHm,
      makeupDateTimeLabel: label,
    });
    setMakeupSession(null);
  };

  const handleSaveLessonLog = async () => {
    if (!activeClass) return;
    const topic = logTopic.trim();
    if (!topic) {
      toast.error("Vui lòng nhập nội dung đã dạy");
      return;
    }
    await saveLessonLogMutation.mutateAsync({
      classId: activeClass.id,
      input: {
        dateKey: today,
        topic,
        understanding: logUnderstanding,
        homework: logHomework.trim(),
      },
    });
    setLogTopic("");
    setLogHomework("");
    haptics.success();
    toast.success("Đã lưu giáo án buổi dạy");
  };

  const handleSaveClassProfile = async () => {
    if (!activeClass) return;
    if (!editStudentName.trim() || !editSubject.trim()) {
      toast.error("Tên học viên và môn học không được để trống");
      return;
    }
    await updateClassMutation.mutateAsync({
      classId: activeClass.id,
      patch: {
        studentName: editStudentName.trim(),
        subject: editSubject.trim(),
        phone: editPhone.trim(),
        feePerSession:
          Number.parseInt(editFee.replace(/\D/g, ""), 10) ||
          activeClass.feePerSession,
        cycleLength:
          Number.parseInt(editCycle, 10) || activeClass.cycleLength,
        taughtInCycle: Math.max(0, Number.parseInt(editTaught, 10) || 0),
        unpaidAmount: Math.max(
          0,
          Number.parseInt(editUnpaid.replace(/\D/g, ""), 10) || 0,
        ),
        nextHomework: editHomework.trim(),
        recurringSlots: normalizeRecurringSlots(editRecurringSlots),
      },
    });
    haptics.success();
    toast.success("Đã cập nhật thông tin & lịch cố định của lớp");
    setClassDetailTab("summary");
  };

  if (tutoringQuery.isLoading) {
    return <ShimmerSkeleton rows={4} />;
  }

  const renderRealSessionCard = (ses: TutoringSessionItem) => {
    const cls = classMap.get(ses.classId);
    const isCompleted = ses.status === "completed";

    if (isCompleted) {
      return (
        <button
          key={ses.id}
          type="button"
          onClick={() => {
            haptics.tick();
            openEditSessionForm(ses);
          }}
          className="tanage-glass-card flex w-full items-center gap-3 rounded-2xl p-3.5 text-left opacity-80 transition-transform active:scale-[0.99]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <span className="tanage-tabular font-mono text-[12px] font-bold text-text-muted">
                {formatTimeRange(ses.startTimeHm, ses.durationMin)}
              </span>
              <span className="rounded-full bg-accent-lime/20 px-2 py-0.5 text-[10px] font-bold text-primary dark:text-accent-lime">
                Đã chốt
              </span>
            </div>
            <p className="mt-0.5 text-[14px] font-bold text-text-main break-words">
              {cls ? `${cls.studentName} — ${cls.subject}` : ses.topic}
            </p>
            <p className="mt-0.5 text-[12px] text-text-muted break-words">
              {ses.topic}
              {ses.sessionNote ? ` · ${ses.sessionNote}` : ""}
            </p>
          </div>
        </button>
      );
    }

    return (
      <SwipeActionCard
        key={ses.id}
        leftAction={{
          label: "Chốt ca",
          icon: <Check className="h-4 w-4" />,
          tone: "lime",
          onTrigger: () => completeSessionMutation.mutate({ sessionId: ses.id }),
        }}
        rightAction={{
          label: "Dạy bù",
          icon: <CalendarClock className="h-4 w-4" />,
          tone: "gold",
          onTrigger: () => {
            setMakeupSession(ses);
            setMakeupDateKey(addDaysToDateKey(ses.dateKey, 1));
            setMakeupTimeHm(ses.startTimeHm);
          },
        }}
      >
        <article className="tanage-glass-card space-y-3 rounded-3xl p-4">
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              openEditSessionForm(ses);
            }}
            className="w-full text-left"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="tanage-tabular inline-flex items-center gap-1 font-mono text-[13px] font-bold text-primary dark:text-accent-lime">
                <Clock3 className="h-3.5 w-3.5" />
                <span>
                  {formatTimeRange(ses.startTimeHm, ses.durationMin)}
                </span>
              </span>
              <span
                className={cn(
                  "rounded-full px-2.5 py-0.5 text-[11px] font-bold",
                  ses.status === "makeup_pending"
                    ? "bg-alert-coral/15 text-alert-coral"
                    : ses.dateKey < today
                      ? "bg-highlight-gold/15 text-highlight-gold"
                      : "bg-surface-subtle text-text-muted",
                )}
              >
                {ses.status === "makeup_pending"
                  ? "Dạy bù"
                  : ses.dateKey < today
                    ? "Chưa chốt"
                    : ses.mode}
              </span>
            </div>

            <h3 className="mt-1.5 text-[15px] leading-snug font-bold text-text-main break-words">
              {cls ? `${cls.studentName} — ${cls.subject}` : ses.topic}
            </h3>

            <p className="mt-1 text-[13px] leading-snug text-text-muted break-words">
              {ses.topic}
              {ses.sessionNote ? ` · ${ses.sessionNote}` : ""}
            </p>
          </button>

          <div className="grid grid-cols-2 gap-2 border-t border-border-glass/70 pt-3">
            <button
              type="button"
              onClick={() => {
                haptics.success();
                completeSessionMutation.mutate({
                  sessionId: ses.id,
                });
              }}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-2xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-97"
            >
              <Check className="h-4 w-4" />
              <span>Chốt đã dạy</span>
            </button>

            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setMakeupSession(ses);
                setMakeupDateKey(addDaysToDateKey(ses.dateKey, 1));
                setMakeupTimeHm(ses.startTimeHm);
              }}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle text-[13px] font-semibold text-text-main active:scale-97"
            >
              <CalendarClock className="h-4 w-4 text-highlight-gold" />
              <span>Đổi lịch / Bù</span>
            </button>
          </div>
        </article>
      </SwipeActionCard>
    );
  };

  const renderProjectedSessionCard = (proj: ProjectedTutoringSession) => {
    const cls = classMap.get(proj.classId);
    return (
      <article
        key={proj.id}
        className="rounded-3xl border border-dashed border-border-glass bg-surface-subtle/35 p-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="tanage-tabular inline-flex items-center gap-1 font-mono text-[13px] font-bold text-text-muted">
            <Clock3 className="h-3.5 w-3.5" />
            <span>{formatTimeRange(proj.startTimeHm, proj.durationMin)}</span>
          </span>
          <span className="rounded-full bg-surface-solid px-2.5 py-0.5 text-[11px] font-semibold text-text-muted">
            Dự kiến · {proj.mode}
          </span>
        </div>

        <h3 className="mt-1.5 text-[14px] leading-snug font-bold text-text-main/90 break-words">
          {cls ? `${cls.studentName} — ${cls.subject}` : proj.topic}
        </h3>
        <p className="mt-0.5 text-[12px] text-text-muted">
          Tự tạo từ lịch cố định khi sang tuần này
        </p>
      </article>
    );
  };

  return (
    <div className="space-y-3.5 pb-6">
      {/* Compact 3-Metric Financial Strip */}
      <div className="tanage-glass-card grid grid-cols-3 divide-x divide-border-glass rounded-3xl py-3 text-center">
        <div className="px-2">
          <p className="text-[11px] font-semibold text-text-muted">Chờ thu</p>
          <p className="tanage-tabular mt-0.5 font-mono text-[15px] font-extrabold text-highlight-gold">
            {formatShortVnd(totalUnpaid)}
          </p>
        </div>
        <div className="px-2">
          <p className="text-[11px] font-semibold text-text-muted">
            Thu tháng này
          </p>
          <p className="tanage-tabular mt-0.5 font-mono text-[15px] font-extrabold text-primary dark:text-accent-lime">
            {formatShortVnd(totalCollectedThisMonth)}
          </p>
        </div>
        <div className="px-2">
          <p className="text-[11px] font-semibold text-text-muted">
            Lớp / Ca tuần này
          </p>
          <p className="tanage-tabular mt-0.5 font-mono text-[15px] font-extrabold text-text-main">
            {classes.length} / {remainingThisWeekAllCount}
          </p>
        </div>
      </div>

      {/* Primary Actions Bar: + Ca dạy & + Lớp mới */}
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            openCreateSessionForm(effectiveSelectedClassId ?? undefined);
          }}
          className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-2xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-97"
        >
          <Plus className="h-4 w-4" />
          <span>Thêm ca dạy</span>
        </button>

        <button
          type="button"
          onClick={() => {
            haptics.tick();
            openCreateClassForm();
          }}
          className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-solid text-[13px] font-bold text-text-main active:scale-97"
        >
          <Plus className="h-4 w-4 text-primary dark:text-accent-lime" />
          <span>Tạo lớp mới</span>
        </button>
      </div>

      {/* Sub-tab Segmented Control: Lịch dạy | Lớp & Học phí */}
      <SegmentedControl
        options={SUB_TABS}
        value={subTab}
        onChange={setSubTab}
        ariaLabel="Phân mục Dạy thêm"
      />

      {/* Shared Horizontal Class Navigation Tabs right under [Lịch dạy | Lớp & Học phí] */}
      {classes.length > 0 && (
        <div
          role="tablist"
          aria-label="Chọn lớp dạy thêm"
          data-base-ui-swipe-ignore=""
          className="tanage-no-scrollbar -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveSelectedClassId === null}
            onClick={() => {
              haptics.tick();
              setSelectedClassId(null);
            }}
            className={cn(
              "tanage-chrome inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-bold transition-colors",
              effectiveSelectedClassId === null
                ? "border-accent-lime bg-accent-lime text-accent-lime-foreground shadow-xs"
                : "border-border-glass bg-surface-solid text-text-muted hover:text-text-main",
            )}
          >
            <span>Tất cả</span>
            {remainingThisWeekAllCount > 0 && (
              <span
                className={cn(
                  "tanage-tabular rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none font-extrabold",
                  effectiveSelectedClassId === null
                    ? "bg-accent-lime-foreground/15 text-accent-lime-foreground"
                    : "bg-surface-subtle text-text-muted",
                )}
              >
                {remainingThisWeekAllCount}
              </span>
            )}
          </button>

          {classes.map((cls) => {
            const selected = effectiveSelectedClassId === cls.id;
            const remainingCount = remainingCountByClassId.get(cls.id) ?? 0;
            return (
              <button
                key={cls.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  haptics.tick();
                  setSelectedClassId(cls.id);
                }}
                className={cn(
                  "tanage-chrome inline-flex min-h-[36px] max-w-[180px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-bold transition-colors",
                  selected
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground shadow-xs"
                    : "border-border-glass bg-surface-solid text-text-main",
                )}
              >
                <span className="truncate">{cls.studentName}</span>
                {remainingCount > 0 && (
                  <span
                    className={cn(
                      "tanage-tabular shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none font-extrabold",
                      selected
                        ? "bg-accent-lime-foreground/15 text-accent-lime-foreground"
                        : "bg-accent-lime/20 text-primary dark:text-accent-lime",
                    )}
                  >
                    {remainingCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* SUB-TAB 1: Lịch ca dạy theo tuần (T2–CN, đẩy Hôm nay lên đầu) */}
      {subTab === "schedule" && (
        <div className="space-y-3.5">
          {/* Compact Week Switcher [< Tuần này >] */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setWeekOffset((prev) => prev - 1);
                }}
                aria-label="Tuần trước"
                className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => {
                  if (weekOffset !== 0) {
                    haptics.tick();
                    setWeekOffset(0);
                  }
                }}
                className={cn(
                  "tanage-chrome tanage-tabular min-h-[34px] truncate rounded-xl border px-2.5 text-[12px] font-bold transition-colors active:scale-95",
                  weekOffset === 0
                    ? "border-primary/40 bg-primary/10 text-text-main dark:border-accent-lime/45"
                    : "border-border-glass bg-surface-solid text-text-main",
                )}
              >
                {weekLabel}
              </button>

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setWeekOffset((prev) => prev + 1);
                }}
                aria-label="Tuần sau"
                className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-main active:scale-95"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <span className="tanage-tabular shrink-0 text-[12px] font-semibold text-text-muted">
              {weekOffset === 0
                ? `${totalVisibleItemsInWeek} ca còn lại`
                : weekOffset > 0
                  ? `${totalVisibleItemsInWeek} ca dự kiến`
                  : `${totalVisibleItemsInWeek} ca`}
            </span>
          </div>

          {/* Subtle Reminder Strip ONLY when there are uncompleted past sessions */}
          {weekOffset === 0 && filteredUncompletedPast.length > 0 && (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setOverdueSheetOpen(true);
              }}
              className="tanage-chrome flex min-h-[42px] w-full items-center justify-between gap-2 rounded-2xl border border-highlight-gold/45 bg-highlight-gold/10 px-3.5 py-2 text-left active:scale-[0.99]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-highlight-gold" />
                <span className="truncate text-[12px] font-bold text-text-main">
                  Có {filteredUncompletedPast.length} ca ngày trước chưa chốt
                </span>
              </div>
              <span className="shrink-0 text-[12px] font-bold text-highlight-gold">
                Xem & chốt →
              </span>
            </button>
          )}

          {/* Future-week preview info banner */}
          {weekOffset > 0 && (
            <div className="flex items-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle/60 px-3.5 py-2 text-[12px] text-text-muted">
              <CalendarDays className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
              <span>
                Đang xem trước lịch cố định — ca dạy thật sẽ tự tạo khi bước sang
                tuần này.
              </span>
            </div>
          )}

          {/* Day-Grouped Sessions */}
          {dayGroups.length === 0 ? (
            <div className="tanage-glass-card rounded-3xl px-5 py-8 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-subtle text-highlight-gold">
                <GraduationCap className="h-6 w-6" />
              </div>
              <p className="mt-3 text-[15px] font-bold text-text-main">
                {weekOffset === 0
                  ? completedInSelectedWeek.length > 0
                    ? "Đã hoàn tất các ca dạy tuần này"
                    : "Không còn ca dạy nào trong tuần này"
                  : weekOffset > 0
                    ? "Chưa có lịch cố định cho tuần này"
                    : "Không có ca dạy nào trong tuần này"}
              </p>
              <p className="mt-1 text-[13px] text-text-muted">
                {weekOffset === 0
                  ? "Các ngày trước đó trong tuần đã được ẩn gọn. Bạn có thể xem tuần sau hoặc thêm ca phát sinh."
                  : weekOffset > 0
                    ? "Cài lịch cố định trong Sửa lớp để xem trước tự động, hoặc bấm Thêm ca dạy."
                    : "Chuyển sang tuần khác để xem lại lịch sử giảng dạy."}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {weekOffset === 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setWeekOffset(1);
                    }}
                    className="tanage-chrome inline-flex min-h-[40px] items-center gap-1 rounded-2xl border border-border-glass bg-surface-subtle px-3.5 text-[12px] font-bold text-text-main"
                  >
                    <span>Xem trước tuần sau</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                )}
                {weekOffset !== 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setWeekOffset(0);
                    }}
                    className="tanage-chrome inline-flex min-h-[40px] items-center gap-1 rounded-2xl bg-accent-lime px-3.5 text-[12px] font-bold text-accent-lime-foreground"
                  >
                    <span>Về Tuần này</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {dayGroups.map((group) => {
                const isTodayGroup = group.dateKey === today;
                return (
                  <section key={group.dateKey} className="space-y-2">
                    <div className="flex items-center justify-between gap-2 px-0.5">
                      <h2
                        className={cn(
                          "inline-flex items-center gap-1.5 text-[13px] font-extrabold",
                          isTodayGroup
                            ? "text-primary dark:text-accent-lime"
                            : "text-text-main",
                        )}
                      >
                        {isTodayGroup && (
                          <span
                            aria-hidden="true"
                            className="h-2 w-2 rounded-full bg-accent-lime"
                          />
                        )}
                        <span>{formatDayGroupHeading(group.dateKey)}</span>
                      </h2>
                      <span className="tanage-tabular text-[11px] font-semibold text-text-muted">
                        {group.items.length} ca
                      </span>
                    </div>

                    <div className="space-y-2.5">
                      {group.items.map((entry) =>
                        entry.kind === "real"
                          ? renderRealSessionCard(entry.session)
                          : renderProjectedSessionCard(entry.projected),
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          )}

          {/* Compact collapsed completed-this-week section (keeps main screen spotless) */}
          {weekOffset === 0 && completedInSelectedWeek.length > 0 && (
            <ExpandableSection
              label={`Đã chốt trong tuần này (${completedInSelectedWeek.length})`}
            >
              <div className="space-y-2">
                {completedInSelectedWeek.map((ses) => {
                  const cls = classMap.get(ses.classId);
                  return (
                    <button
                      key={ses.id}
                      type="button"
                      onClick={() => openEditSessionForm(ses)}
                      className="flex w-full items-center gap-3 rounded-2xl border border-border-glass bg-surface-solid/80 p-3 text-left"
                    >
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-bold text-text-main break-words">
                          {cls?.studentName ?? "Học viên"} · {ses.topic}
                        </p>
                        <p className="text-[12px] text-text-muted">
                          {formatDateKeyWithWeekdayVN(ses.dateKey)} ·{" "}
                          {ses.startTimeHm}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </ExpandableSection>
          )}
        </div>
      )}

      {/* SUB-TAB 2: Lớp & Học phí (shares class filter tab!) */}
      {subTab === "classes" && (
        <div className="space-y-3">
          {filteredClasses.length === 0 ? (
            <div className="tanage-glass-card rounded-3xl px-5 py-8 text-center">
              <p className="text-[15px] font-bold text-text-main">
                Chưa có lớp dạy thêm nào
              </p>
              <p className="mt-1 text-[13px] text-text-muted">
                Tạo lớp mới để quản lý lịch cố định, giáo án và tiền học phí theo
                chu kỳ.
              </p>
              <button
                type="button"
                onClick={openCreateClassForm}
                className="tanage-chrome mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-2xl bg-accent-lime px-4 text-[13px] font-bold text-accent-lime-foreground"
              >
                <Plus className="h-4 w-4" />
                <span>Tạo lớp đầu tiên</span>
              </button>
            </div>
          ) : (
            filteredClasses.map((cls) => {
              const progressPct = Math.min(
                100,
                Math.round(
                  (cls.taughtInCycle / Math.max(1, cls.cycleLength)) * 100,
                ),
              );
              const isCycleDue = cls.taughtInCycle >= cls.cycleLength;
              const cleanPhone = sanitizeVNPhone(cls.phone);
              const recurringSummary = formatRecurringSlotsSummary(
                getClassRecurringSlots(cls),
              );

              return (
                <article
                  key={cls.id}
                  className={cn(
                    "tanage-glass-card space-y-3 rounded-3xl p-4",
                    isCycleDue &&
                      cls.unpaidAmount > 0 &&
                      "border-highlight-gold/60",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      openClassDetail(cls, "summary");
                    }}
                    className="w-full text-left"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <h3 className="text-[15px] leading-snug font-bold text-text-main break-words">
                          {cls.studentName}
                        </h3>
                        <p className="mt-0.5 text-[13px] text-text-muted break-words">
                          {cls.subject} · {formatShortVnd(cls.feePerSession)}/buổi
                        </p>
                        {recurringSummary && (
                          <p className="mt-1 inline-flex items-center gap-1 rounded-lg bg-surface-subtle px-2 py-0.5 text-[11px] font-semibold text-primary dark:text-accent-lime">
                            <CalendarDays className="h-3 w-3 shrink-0" />
                            <span>{recurringSummary}</span>
                          </p>
                        )}
                      </div>
                      <span
                        className={cn(
                          "tanage-tabular shrink-0 rounded-full px-2.5 py-0.5 font-mono text-[12px] font-bold",
                          isCycleDue
                            ? "bg-highlight-gold/15 text-highlight-gold"
                            : "bg-surface-subtle text-text-main",
                        )}
                      >
                        {cls.taughtInCycle}/{cls.cycleLength} buổi
                      </span>
                    </div>

                    <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                      <div
                        className={cn(
                          "h-full rounded-full transition-all",
                          isCycleDue ? "bg-highlight-gold" : "bg-accent-lime",
                        )}
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>

                    <div className="mt-2.5 flex items-center justify-between text-[13px]">
                      <span className="text-text-muted">Chờ thu chu kỳ này:</span>
                      <span className="tanage-tabular font-mono font-extrabold text-highlight-gold">
                        {formatVnd(cls.unpaidAmount)}
                      </span>
                    </div>
                  </button>

                  <div className="flex flex-wrap items-center gap-2 border-t border-border-glass/70 pt-3">
                    {cls.unpaidAmount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          haptics.success();
                          collectTuitionMutation.mutate({
                            classId: cls.id,
                            currentMonthKey,
                          });
                        }}
                        className="tanage-chrome inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-2xl bg-accent-lime px-3 text-[13px] font-bold text-accent-lime-foreground active:scale-97"
                      >
                        <Wallet className="h-4 w-4" />
                        <span>Thu học phí</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => openClassDetail(cls, "lesson")}
                      className="tanage-chrome inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle px-3 text-[13px] font-semibold text-text-main"
                    >
                      <BookOpen className="h-4 w-4" />
                      <span>Giáo án</span>
                    </button>

                    {cleanPhone && (
                      <a
                        href={`tel:${cleanPhone}`}
                        aria-label={`Gọi ${cls.studentName}`}
                        className="tanage-chrome flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-border-glass bg-surface-subtle text-primary dark:text-accent-lime"
                      >
                        <Phone className="h-4 w-4" />
                      </a>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>
      )}

      {/* Overdue / Uncompleted Past Sessions Quick Check-in Sheet */}
      <MobileBottomSheet
        open={overdueSheetOpen}
        onOpenChange={setOverdueSheetOpen}
        title="Ca ngày trước chưa chốt"
        description="Chốt nhanh buổi đã dạy để cộng buổi & học phí, hoặc xếp dạy bù / xóa nếu đã hủy"
      >
        <div className="space-y-2.5 pb-4">
          {filteredUncompletedPast.length === 0 ? (
            <div className="rounded-2xl border border-border-glass bg-surface-subtle/50 px-4 py-6 text-center">
              <p className="text-[14px] font-bold text-text-main">
                Không còn ca nào bị quên chốt
              </p>
            </div>
          ) : (
            filteredUncompletedPast.map((ses) => {
              const cls = classMap.get(ses.classId);
              return (
                <article
                  key={ses.id}
                  className="space-y-2.5 rounded-2xl border border-border-glass bg-surface-subtle/50 p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="tanage-tabular font-mono text-[12px] font-bold text-highlight-gold">
                        {formatDateKeyWithWeekdayVN(ses.dateKey)} ·{" "}
                        {formatTimeRange(ses.startTimeHm, ses.durationMin)}
                      </p>
                      <p className="mt-0.5 text-[14px] font-bold text-text-main break-words">
                        {cls ? `${cls.studentName} — ${cls.subject}` : ses.topic}
                      </p>
                      <p className="mt-0.5 text-[12px] text-text-muted break-words">
                        {ses.topic}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        deleteSessionMutation.mutate({ sessionId: ses.id });
                      }}
                      aria-label="Xóa ca dạy này"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-text-muted hover:text-alert-coral"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        haptics.success();
                        completeSessionMutation.mutate({ sessionId: ses.id });
                      }}
                      className="tanage-chrome flex min-h-[38px] items-center justify-center gap-1 rounded-xl bg-accent-lime text-[12px] font-bold text-accent-lime-foreground"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>Chốt đã dạy</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        setOverdueSheetOpen(false);
                        setMakeupSession(ses);
                        setMakeupDateKey(addDaysToDateKey(today, 1));
                        setMakeupTimeHm(ses.startTimeHm);
                      }}
                      className="tanage-chrome flex min-h-[38px] items-center justify-center gap-1 rounded-xl border border-border-glass bg-surface-solid text-[12px] font-semibold text-text-main"
                    >
                      <CalendarClock className="h-3.5 w-3.5 text-highlight-gold" />
                      <span>Xếp dạy bù</span>
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </MobileBottomSheet>

      {/* 2-Tier Sheet: Create New Tutoring Class (With Flexible Weekly Recurring Schedule!) */}
      <MobileBottomSheet
        open={createClassOpen}
        onOpenChange={setCreateClassOpen}
        title="Tạo lớp dạy thêm mới"
        description="Lưu lịch cố định hàng tuần và chỉ tự xếp ca cho tuần hiện tại"
        footer={
          <button
            type="button"
            disabled={addClassMutation.isPending}
            onClick={() => void handleCreateClass()}
            className="tanage-chrome min-h-[48px] w-full rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground disabled:opacity-50"
          >
            Tạo lớp dạy thêm
          </button>
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Tên học viên / Nhóm *
            </label>
            <input
              type="text"
              value={clsName}
              onChange={(e) => setClsName(e.target.value)}
              placeholder="Ví dụ: Hải 12"
              className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Môn dạy / Chương trình *
            </label>
            <input
              type="text"
              value={clsSubject}
              onChange={(e) => setClsSubject(e.target.value)}
              placeholder="Ví dụ: Toán 12 — Luyện thi ĐGNL"
              className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Học phí / buổi (VND)
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={clsFee}
                onChange={(e) => setClsFee(e.target.value.replace(/\D/g, ""))}
                className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Số buổi / chu kỳ
              </label>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={60}
                value={clsCycle}
                onChange={(e) => setClsCycle(e.target.value)}
                className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
          </div>

          {/* Flexible Weekly Recurring Schedule (Per-day time/mode supported!) */}
          <RecurringScheduleEditor
            slots={clsRecurringSlots}
            onChange={setClsRecurringSlots}
          />

          {clsRecurringSlots.length > 0 && (
            <label className="flex items-center gap-2 px-1 text-[13px] font-medium text-text-main">
              <input
                type="checkbox"
                checked={clsAutoGenerate}
                onChange={(e) => setClsAutoGenerate(e.target.checked)}
                className="h-4 w-4 accent-accent-lime"
              />
              <span>Tự xếp sẵn các ca còn lại trong tuần này (sang tuần mới tự tạo)</span>
            </label>
          )}

          <ExpandableSection label="Chi tiết thêm (SĐT, Số buổi dạy dở, Bài tập)">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Số điện thoại học viên / phụ huynh
              </label>
              <input
                type="tel"
                value={clsPhone}
                onChange={(e) => setClsPhone(e.target.value)}
                placeholder="0912 345 678"
                className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Số buổi đã dạy sẵn trong chu kỳ hiện tại
              </label>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                max={60}
                value={clsInitialTaught}
                onChange={(e) => setClsInitialTaught(e.target.value)}
                className="tanage-tabular min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Bài tập / Ghi chú chuẩn bị
              </label>
              <textarea
                rows={2}
                value={clsHomework}
                onChange={(e) => setClsHomework(e.target.value)}
                placeholder="Nội dung cần chuẩn bị cho buổi tới..."
                className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
          </ExpandableSection>
        </div>
      </MobileBottomSheet>

      {/* 2-Tier Sheet: Add / Edit Tutoring Session */}
      <MobileBottomSheet
        open={sessionSheetOpen}
        onOpenChange={setSessionSheetOpen}
        title={editingSession ? "Chi tiết & Sửa ca dạy" : "Thêm ca dạy mới"}
        footer={
          <div className="flex items-center gap-2">
            {editingSession && (
              <button
                type="button"
                onClick={async () => {
                  await deleteSessionMutation.mutateAsync({
                    sessionId: editingSession.id,
                  });
                  setSessionSheetOpen(false);
                }}
                aria-label="Xóa ca dạy"
                className="tanage-chrome flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-alert-coral"
              >
                <Trash2 className="h-5 w-5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSaveSession()}
              className="tanage-chrome min-h-[48px] flex-1 rounded-2xl bg-accent-lime px-4 text-[15px] font-bold text-accent-lime-foreground"
            >
              {editingSession ? "Lưu thay đổi" : "Lưu ca dạy"}
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Lớp học *
            </label>
            <select
              value={sesClassId}
              onChange={(e) => setSesClassId(e.target.value)}
              className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
            >
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.studentName} — {c.subject}
                </option>
              ))}
            </select>
          </div>

          <DateTimePickerRow
            dateKey={sesDateKey}
            onDateKeyChange={setSesDateKey}
            dateLabel="Ngày dạy"
            dateQuickChips={buildDefaultDateChips(today)}
            timeHm={sesStartHm}
            onTimeHmChange={setSesStartHm}
            timeLabel="Giờ bắt đầu"
            timeQuickChips={["17:30", "18:30", "19:00", "20:00"]}
          />

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Thời lượng
              </label>
              <div className="grid grid-cols-3 gap-1">
                {DURATION_OPTIONS.map((dur) => (
                  <button
                    key={dur}
                    type="button"
                    onClick={() => setSesDuration(dur)}
                    className={cn(
                      "tanage-chrome min-h-[42px] rounded-xl border text-[12px] font-bold",
                      sesDuration === dur
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-subtle text-text-main",
                    )}
                  >
                    {dur}p
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Hình thức
              </label>
              <div className="grid grid-cols-2 gap-1">
                {(["Offline", "Online"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setSesMode(m)}
                    className={cn(
                      "tanage-chrome min-h-[42px] rounded-xl border text-[12px] font-bold",
                      sesMode === m
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-subtle text-text-main",
                    )}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <ExpandableSection
            label="Chi tiết thêm (Chủ đề & Ghi chú buổi dạy)"
            defaultOpen={Boolean(editingSession)}
          >
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Chủ đề buổi dạy
              </label>
              <input
                type="text"
                value={sesTopic}
                onChange={(e) => setSesTopic(e.target.value)}
                placeholder="Ví dụ: Cực trị hàm hợp & luyện đề"
                className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Ghi chú riêng
              </label>
              <textarea
                rows={2}
                value={sesNote}
                onChange={(e) => setSesNote(e.target.value)}
                placeholder="Link Meet, tài liệu cần mang..."
                className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
          </ExpandableSection>
        </div>
      </MobileBottomSheet>

      {/* Flexible Makeup Reschedule Sheet */}
      <MobileBottomSheet
        open={makeupSession !== null}
        onOpenChange={(open) => {
          if (!open) setMakeupSession(null);
        }}
        title="Đổi lịch / Xếp dạy bù"
        description="Chọn ngày và giờ bù bất kỳ"
        footer={
          <button
            type="button"
            onClick={() => void handleConfirmMakeup()}
            className="tanage-chrome min-h-[48px] w-full rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground"
          >
            Xác nhận đổi lịch
          </button>
        }
      >
        <DateTimePickerRow
          dateKey={makeupDateKey}
          onDateKeyChange={setMakeupDateKey}
          dateLabel="Ngày dạy bù"
          dateQuickChips={[
            { label: "Ngày mai", dateKey: addDaysToDateKey(today, 1) },
            { label: "+2 ngày", dateKey: addDaysToDateKey(today, 2) },
            {
              label: "Chủ Nhật tới",
              dateKey: getNextWeekdayDateKey(today, 7),
            },
          ]}
          timeHm={makeupTimeHm}
          onTimeHmChange={setMakeupTimeHm}
          timeLabel="Giờ dạy bù"
          timeQuickChips={["09:00", "14:30", "18:30", "19:30"]}
        />
      </MobileBottomSheet>

      {/* Clean 3-Tab Class Detail Sheet (Tóm tắt / Giáo án / Sửa lớp) */}
      <MobileBottomSheet
        open={activeClass !== null}
        onOpenChange={(open) => {
          if (!open) setActiveClassId(null);
        }}
        title={activeClass?.studentName ?? ""}
        description={
          activeClass
            ? `${activeClass.subject} · ${formatShortVnd(activeClass.feePerSession)}/buổi`
            : undefined
        }
      >
        {activeClass && (
          <div className="space-y-4 pb-4">
            <SegmentedControl
              options={CLASS_DETAIL_TABS}
              value={classDetailTab}
              onChange={setClassDetailTab}
              ariaLabel="Chi tiết lớp dạy thêm"
            />

            {/* Tab 1: Tóm tắt & Học phí + Lịch cố định */}
            {classDetailTab === "summary" && (
              <div className="space-y-3.5">
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3">
                    <p className="text-[12px] text-text-muted">Chu kỳ hiện tại</p>
                    <p className="tanage-tabular mt-1 font-mono text-[18px] font-extrabold text-text-main">
                      {activeClass.taughtInCycle}/{activeClass.cycleLength} buổi
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3">
                    <p className="text-[12px] text-text-muted">Chờ thu</p>
                    <p className="tanage-tabular mt-1 font-mono text-[18px] font-extrabold text-highlight-gold">
                      {formatVnd(activeClass.unpaidAmount)}
                    </p>
                  </div>
                </div>

                {activeClass.unpaidAmount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.success();
                      collectTuitionMutation.mutate({
                        classId: activeClass.id,
                        currentMonthKey,
                      });
                    }}
                    className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-bold text-accent-lime-foreground"
                  >
                    <Wallet className="h-4 w-4" />
                    <span>
                      Xác nhận đã thu {formatVnd(activeClass.unpaidAmount)}
                    </span>
                  </button>
                )}

                {/* Weekly Fixed Schedule Summary (replaces old 4-week generator) */}
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-border-glass bg-surface-subtle/50 p-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[12px] font-bold text-text-muted">
                      Lịch dạy cố định hàng tuần
                    </p>
                    <p className="mt-0.5 text-[13px] font-semibold text-text-main break-words">
                      {formatRecurringSlotsSummary(
                        getClassRecurringSlots(activeClass),
                      ) || "Chưa cài lịch cố định"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setClassDetailTab("edit");
                    }}
                    className="tanage-chrome shrink-0 rounded-xl border border-border-glass bg-surface-solid px-3 py-1.5 text-[12px] font-bold text-primary dark:text-accent-lime"
                  >
                    Chỉnh lịch
                  </button>
                </div>

                {activeClass.nextHomework && (
                  <div className="rounded-2xl border border-border-glass bg-surface-subtle/50 p-3 text-[13px]">
                    <p className="font-bold text-text-muted">Bài tập buổi tới</p>
                    <p className="mt-1 text-text-main">
                      {activeClass.nextHomework}
                    </p>
                  </div>
                )}

                {activeClass.paymentHistory.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[12px] font-bold text-text-muted uppercase">
                      Lịch sử thu học phí
                    </p>
                    {activeClass.paymentHistory.map((pay) => (
                      <div
                        key={pay.id}
                        className="flex items-center justify-between rounded-2xl border border-border-glass bg-surface-subtle/50 px-3.5 py-2.5 text-[13px]"
                      >
                        <div>
                          <p className="font-semibold text-text-main">
                            {pay.sessionsCovered} buổi ({pay.monthKey})
                          </p>
                          {pay.note && (
                            <p className="text-[12px] text-text-muted">
                              {pay.note}
                            </p>
                          )}
                        </div>
                        <span className="tanage-tabular font-mono font-bold text-primary dark:text-accent-lime">
                          {formatVnd(pay.amount)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Tab 2: Giáo án */}
            {classDetailTab === "lesson" && (
              <div className="space-y-4">
                <div className="space-y-3 rounded-2xl border border-border-glass bg-surface-subtle/50 p-3.5">
                  <p className="text-[13px] font-bold text-text-main">
                    Ghi giáo án buổi dạy mới
                  </p>
                  <input
                    type="text"
                    value={logTopic}
                    onChange={(e) => setLogTopic(e.target.value)}
                    placeholder="Nội dung đã dạy hôm nay *"
                    className="min-h-[44px] w-full rounded-xl border border-border-glass bg-canvas px-3 text-base text-text-main focus:border-accent-lime focus:outline-none"
                  />

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-text-muted">
                      Mức tiếp thu:
                    </span>
                    <div className="flex items-center gap-1">
                      {([1, 2, 3, 4, 5] as const).map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          onClick={() => setLogUnderstanding(lvl)}
                          aria-label={`${lvl} sao`}
                          className="p-1"
                        >
                          <Star
                            className={cn(
                              "h-5 w-5",
                              lvl <= logUnderstanding
                                ? "fill-highlight-gold text-highlight-gold"
                                : "text-text-muted/40",
                            )}
                          />
                        </button>
                      ))}
                    </div>
                  </div>

                  <textarea
                    rows={2}
                    value={logHomework}
                    onChange={(e) => setLogHomework(e.target.value)}
                    placeholder="Bài tập về nhà giao cho buổi sau..."
                    className="w-full rounded-xl border border-border-glass bg-canvas px-3 py-2 text-base text-text-main focus:border-accent-lime focus:outline-none"
                  />

                  <button
                    type="button"
                    onClick={() => void handleSaveLessonLog()}
                    className="tanage-chrome min-h-[44px] w-full rounded-xl bg-accent-lime text-[14px] font-bold text-accent-lime-foreground"
                  >
                    Lưu giáo án
                  </button>
                </div>

                {activeClass.lessonLogs.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[12px] font-bold text-text-muted uppercase">
                      Các buổi đã ghi ({activeClass.lessonLogs.length})
                    </p>
                    {activeClass.lessonLogs.map((log) => (
                      <div
                        key={log.id}
                        className="rounded-2xl border border-border-glass bg-surface-subtle/50 p-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="text-[12px] font-semibold text-text-muted">
                              {formatDateKeyShortVN(log.dateKey)} · Tiếp thu{" "}
                              {log.understanding}/5
                            </p>
                            <p className="mt-1 text-[14px] font-bold text-text-main break-words">
                              {log.topic}
                            </p>
                            {log.homework && (
                              <p className="mt-1 text-[13px] text-text-muted break-words">
                                BTVN: {log.homework}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              deleteLessonLogMutation.mutate({
                                classId: activeClass.id,
                                logId: log.id,
                              })
                            }
                            aria-label="Xóa ghi chú giáo án"
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-alert-coral"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <AttachmentGalleryStrip
                  parentModule="tutoring_class"
                  parentEntityId={activeClass.id}
                  label="Ảnh giáo án / Bài tập của lớp"
                  compact
                />
              </div>
            )}

            {/* Tab 3: Sửa thông tin lớp, Lịch cố định & Xóa lớp */}
            {classDetailTab === "edit" && (
              <div className="space-y-3.5">
                <div className="space-y-1.5">
                  <label className="block text-[13px] font-semibold text-text-main">
                    Tên học viên
                  </label>
                  <input
                    type="text"
                    value={editStudentName}
                    onChange={(e) => setEditStudentName(e.target.value)}
                    className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[13px] font-semibold text-text-main">
                    Môn học
                  </label>
                  <input
                    type="text"
                    value={editSubject}
                    onChange={(e) => setEditSubject(e.target.value)}
                    className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main"
                  />
                </div>

                {/* Flexible Per-Weekday Recurring Schedule Editor */}
                <RecurringScheduleEditor
                  key={activeClass.id}
                  slots={editRecurringSlots}
                  onChange={setEditRecurringSlots}
                  title="Lịch dạy cố định hàng tuần"
                  helperText="Thay đổi lịch cố định sẽ tự cập nhật các ca chưa chốt còn lại trong tuần này."
                />

                <div className="space-y-1.5">
                  <label className="block text-[13px] font-semibold text-text-main">
                    Số điện thoại
                  </label>
                  <input
                    type="tel"
                    value={editPhone}
                    onChange={(e) => setEditPhone(e.target.value)}
                    className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1.5">
                    <label className="block text-[13px] font-semibold text-text-main">
                      Học phí / buổi
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={editFee}
                      onChange={(e) =>
                        setEditFee(e.target.value.replace(/\D/g, ""))
                      }
                      className="tanage-tabular min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 font-mono text-base font-bold text-text-main"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-[13px] font-semibold text-text-main">
                      Số buổi / chu kỳ
                    </label>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={60}
                      value={editCycle}
                      onChange={(e) => setEditCycle(e.target.value)}
                      className="tanage-tabular min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 font-mono text-base font-bold text-text-main"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1.5">
                    <label className="block text-[13px] font-semibold text-text-main">
                      Đã dạy trong chu kỳ
                    </label>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      value={editTaught}
                      onChange={(e) => setEditTaught(e.target.value)}
                      className="tanage-tabular min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 font-mono text-base font-bold text-text-main"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-[13px] font-semibold text-text-main">
                      Tiền chờ thu (VND)
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={editUnpaid}
                      onChange={(e) =>
                        setEditUnpaid(e.target.value.replace(/\D/g, ""))
                      }
                      className="tanage-tabular min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 font-mono text-base font-bold text-text-main"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[13px] font-semibold text-text-main">
                    Bài tập buổi tới
                  </label>
                  <textarea
                    rows={2}
                    value={editHomework}
                    onChange={(e) => setEditHomework(e.target.value)}
                    className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2 text-base text-text-main"
                  />
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={async () => {
                      await deleteClassMutation.mutateAsync({
                        classId: activeClass.id,
                      });
                      if (effectiveSelectedClassId === activeClass.id) {
                        setSelectedClassId(null);
                      }
                      setActiveClassId(null);
                      toast.info(`Đã xóa lớp ${activeClass.studentName}`);
                    }}
                    className="tanage-chrome flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-alert-coral"
                    aria-label="Xóa lớp này"
                  >
                    <Trash2 className="h-5 w-5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleSaveClassProfile()}
                    className="tanage-chrome min-h-[48px] flex-1 rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground"
                  >
                    Lưu thông tin lớp
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </MobileBottomSheet>
    </div>
  );
}
