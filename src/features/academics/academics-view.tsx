import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Backpack,
  BookOpen,
  Calculator,
  Check,
  Clock3,
  MapPin,
  Minus,
  Paperclip,
  Plus,
  Trash2,
  UserRound,
  X,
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
import { cn } from "@/lib/cn";
import {
  addDaysToDateKey,
  diffDaysFromTodayVN,
  formatDateKeyShortVN,
  getDayOfWeekFullLabel,
  getDayOfWeekFromDateKey,
  getDayOfWeekShortLabel,
  getTodayDateKeyVN,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { createSafeId } from "@/lib/safe-id";
import {
  useAcademicsOverviewQuery,
  useAddCourseMutation,
  useAddDeadlineMutation,
  useAddGradePresetMutation,
  useCheckInCourseMutation,
  useCompleteDeadlineMutation,
  useDeleteCourseMutation,
  useDeleteDeadlineMutation,
  useDeleteGradePresetMutation,
  useRecordCourseAbsenceMutation,
  useToggleDeadlineSubtaskMutation,
  useUpdateCourseMutation,
  useUpdateDeadlineMutation,
  useUpdateGradePresetMutation,
} from "@/queries/use-academics-queries";
import { useParentAttachmentsQuery } from "@/queries/use-media-queries";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type {
  AcademicDeadlineItem,
  AcademicSubtask,
  CourseScheduleItem,
  DayOfWeek,
} from "@/types/domain";

type AcademicsSubTab = "schedule" | "deadlines" | "gpa";

const SUB_TABS: readonly {
  readonly value: AcademicsSubTab;
  readonly label: string;
}[] = [
  { value: "schedule", label: "Lịch học" },
  { value: "deadlines", label: "Deadline & Thi" },
  { value: "gpa", label: "Nhẩm GPA" },
] as const;

const WEEKDAYS: readonly DayOfWeek[] = [1, 2, 3, 4, 5, 6, 7] as const;

const TARGET_MILESTONES = [
  { id: "a", label: "Mức A", targetScore10: 8.5, letter: "4.0" },
  { id: "bplus", label: "Mức B+", targetScore10: 8.0, letter: "3.5" },
  { id: "b", label: "Mức B", targetScore10: 7.0, letter: "3.0" },
  { id: "pass", label: "Qua môn", targetScore10: 4.0, letter: "1.0" },
] as const;

function convertScore10ToVN4(score10: number): {
  readonly gpa4: number;
  readonly letter: string;
} {
  if (score10 >= 8.5) return { gpa4: 4.0, letter: "A" };
  if (score10 >= 8.0) return { gpa4: 3.5, letter: "B+" };
  if (score10 >= 7.0) return { gpa4: 3.0, letter: "B" };
  if (score10 >= 6.5) return { gpa4: 2.5, letter: "C+" };
  if (score10 >= 5.5) return { gpa4: 2.0, letter: "C" };
  if (score10 >= 5.0) return { gpa4: 1.5, letter: "D+" };
  if (score10 >= 4.0) return { gpa4: 1.0, letter: "D" };
  return { gpa4: 0.0, letter: "F" };
}

function extractTimeHmFromIso(iso: string): string {
  const match = /T(\d{2}:\d{2})/.exec(iso);
  return match?.[1] ?? "23:59";
}

function DeadlineAttachmentChip({ deadlineId }: { readonly deadlineId: string }) {
  const query = useParentAttachmentsQuery("academic_deadline", deadlineId, true);
  const count = query.data?.length ?? 0;
  if (count === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] font-semibold text-text-muted">
      <Paperclip className="h-3 w-3" />
      <span>{count} tệp</span>
    </span>
  );
}

export function AcademicsView() {
  const academicsQuery = useAcademicsOverviewQuery();
  const addCourseMutation = useAddCourseMutation();
  const updateCourseMutation = useUpdateCourseMutation();
  const deleteCourseMutation = useDeleteCourseMutation();
  const checkInMutation = useCheckInCourseMutation();
  const absenceMutation = useRecordCourseAbsenceMutation();
  const addDeadlineMutation = useAddDeadlineMutation();
  const updateDeadlineMutation = useUpdateDeadlineMutation();
  const deleteDeadlineMutation = useDeleteDeadlineMutation();
  const toggleSubtaskMutation = useToggleDeadlineSubtaskMutation();
  const completeDeadlineMutation = useCompleteDeadlineMutation();
  const addGradePresetMutation = useAddGradePresetMutation();
  const updateGradePresetMutation = useUpdateGradePresetMutation();
  const deleteGradePresetMutation = useDeleteGradePresetMutation();

  const today = getTodayDateKeyVN();
  const todayDow = getDayOfWeekFromDateKey(today);

  const rawSubTab = useUIShellStore((s) => s.activeSubTabs.academics);
  const setSubTabStore = useUIShellStore((s) => s.setSubTab);
  const pendingDeepLink = useUIShellStore((s) => s.pendingDeepLink);
  const clearDeepLink = useUIShellStore((s) => s.clearDeepLink);

  const subTab: AcademicsSubTab =
    rawSubTab === "schedule" ||
    rawSubTab === "deadlines" ||
    rawSubTab === "gpa"
      ? rawSubTab
      : "schedule";
  const setSubTab = (next: AcademicsSubTab) => setSubTabStore("academics", next);

  const courses = academicsQuery.data?.courses ?? [];
  const deadlines = academicsQuery.data?.deadlines ?? [];
  const gradePresets = academicsQuery.data?.gradePresets ?? [];

  // Filter state
  const [dayFilter, setDayFilter] = useState<DayOfWeek | "all">("all");
  const [deadlineFilter, setDeadlineFilter] = useState<
    "all" | "pending" | "completed"
  >("pending");

  // Course Add/Edit Sheet state
  const [courseSheetOpen, setCourseSheetOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<CourseScheduleItem | null>(
    null,
  );
  const [cCode, setCCode] = useState("");
  const [cName, setCName] = useState("");
  const [cDow, setCDow] = useState<DayOfWeek>(todayDow);
  const [cStartHm, setCStartHm] = useState("08:00");
  const [cEndHm, setCEndHm] = useState("10:30");
  const [cRoom, setCRoom] = useState("");
  const [cPeriod, setCPeriod] = useState("");
  const [cLecturer, setCLecturer] = useState("");
  const [cCredits, setCCredits] = useState("3");
  const [cMaxAbs, setCMaxAbs] = useState("3");
  const [cBringNote, setCBringNote] = useState("");
  const [cSyllabusNote, setCSyllabusNote] = useState("");
  const [cAttended, setCAttended] = useState(0);
  const [cAbsent, setCAbsent] = useState(0);
  const [cSyncGpa, setCSyncGpa] = useState(true);

  // Deadline Add/Edit Sheet state
  const [deadlineSheetOpen, setDeadlineSheetOpen] = useState(false);
  const [editingDeadline, setEditingDeadline] =
    useState<AcademicDeadlineItem | null>(null);
  const [dKind, setDKind] = useState<"assignment" | "exam">("assignment");
  const [dCourseId, setDCourseId] = useState("");
  const [dCourseNameCustom, setDCourseNameCustom] = useState("");
  const [dTitle, setDTitle] = useState("");
  const [dDateKey, setDDateKey] = useState(addDaysToDateKey(today, 3));
  const [dTimeHm, setDTimeHm] = useState("23:59");
  const [dPriority, setDPriority] = useState<"high" | "medium" | "low">("high");
  const [dSubtasks, setDSubtasks] = useState<AcademicSubtask[]>([]);
  const [dNewSubtask, setDNewSubtask] = useState("");

  // GPA state
  const [selectedPresetId, setSelectedPresetId] = useState<string>("");
  const [addGpaSheetOpen, setAddGpaSheetOpen] = useState(false);
  const [newGpaName, setNewGpaName] = useState("");
  const [newGpaCredits, setNewGpaCredits] = useState("3");

  const openCreateCourseSheet = () => {
    setEditingCourse(null);
    setCCode("");
    setCName("");
    setCDow(dayFilter === "all" ? todayDow : dayFilter);
    setCStartHm("08:00");
    setCEndHm("10:30");
    setCRoom("");
    setCPeriod("");
    setCLecturer("");
    setCCredits("3");
    setCMaxAbs("3");
    setCBringNote("");
    setCSyllabusNote("");
    setCAttended(0);
    setCAbsent(0);
    setCSyncGpa(true);
    setCourseSheetOpen(true);
  };

  const openEditCourseSheet = (course: CourseScheduleItem) => {
    setEditingCourse(course);
    setCCode(course.code);
    setCName(course.name);
    setCDow(course.dayOfWeek);
    setCStartHm(course.startTimeHm);
    setCEndHm(course.endTimeHm);
    setCRoom(course.room);
    setCPeriod(course.periodLabel);
    setCLecturer(course.lecturer);
    setCCredits(String(course.credits));
    setCMaxAbs(String(course.maxAllowedAbsences));
    setCBringNote(course.bringNote);
    setCSyllabusNote(course.syllabusNote);
    setCAttended(course.attendedCount);
    setCAbsent(course.absentCount);
    setCourseSheetOpen(true);
  };

  const openCreateDeadlineSheet = () => {
    setEditingDeadline(null);
    setDKind("assignment");
    setDCourseId(courses[0]?.id ?? "");
    setDCourseNameCustom(courses[0]?.name ?? "");
    setDTitle("");
    setDDateKey(addDaysToDateKey(today, 3));
    setDTimeHm("23:59");
    setDPriority("high");
    setDSubtasks([]);
    setDNewSubtask("");
    setDeadlineSheetOpen(true);
  };

  const openEditDeadlineSheet = (dl: AcademicDeadlineItem) => {
    setEditingDeadline(dl);
    setDKind(dl.kind);
    const hasMatchedCourse = courses.some((c) => c.id === dl.courseId);
    setDCourseId(hasMatchedCourse ? dl.courseId : "");
    setDCourseNameCustom(dl.courseName);
    setDTitle(dl.title);
    setDDateKey(dl.dueDate.slice(0, 10));
    setDTimeHm(extractTimeHmFromIso(dl.dueDate));
    setDPriority(dl.priority);
    setDSubtasks([...dl.subtasks]);
    setDNewSubtask("");
    setDeadlineSheetOpen(true);
  };

  // Spotlight deep-link handler
  useEffect(() => {
    if (!pendingDeepLink || pendingDeepLink.tab !== "academics") return;
    if (pendingDeepLink.entityKind === "course") {
      const target = courses.find((c) => c.id === pendingDeepLink.entityId);
      if (target) {
        setSubTabStore("academics", "schedule");
        setDayFilter(target.dayOfWeek);
        openEditCourseSheet(target);
        clearDeepLink(pendingDeepLink.nonce);
      }
    } else if (pendingDeepLink.entityKind === "deadline") {
      const target = deadlines.find((d) => d.id === pendingDeepLink.entityId);
      if (target) {
        setSubTabStore("academics", "deadlines");
        setDeadlineFilter("all");
        openEditDeadlineSheet(target);
        clearDeepLink(pendingDeepLink.nonce);
      }
    } else {
      clearDeepLink(pendingDeepLink.nonce);
    }
  }, [clearDeepLink, courses, deadlines, pendingDeepLink, setSubTabStore]);

  const filteredCourses = useMemo(() => {
    if (dayFilter === "all") return courses;
    return courses.filter((c) => c.dayOfWeek === dayFilter);
  }, [courses, dayFilter]);

  const filteredDeadlines = useMemo(() => {
    return deadlines
      .filter((d) => {
        if (deadlineFilter === "pending") return d.status !== "completed";
        if (deadlineFilter === "completed") return d.status === "completed";
        return true;
      })
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  }, [deadlineFilter, deadlines]);

  const activePreset = useMemo(() => {
    if (gradePresets.length === 0) return null;
    return (
      gradePresets.find(
        (p) => p.id === selectedPresetId || p.courseId === selectedPresetId,
      ) ?? gradePresets[0]!
    );
  }, [gradePresets, selectedPresetId]);

  const semesterGpaSummary = useMemo(() => {
    let totalCredits = 0;
    let weighted4 = 0;
    let weighted10 = 0;
    for (const p of gradePresets) {
      const score10 =
        (p.scoreAttendance * p.weightAttendance +
          p.scoreMidterm * p.weightMidterm +
          p.scoreFinalMock * p.weightFinal) /
        100;
      const { gpa4 } = convertScore10ToVN4(score10);
      totalCredits += p.credits;
      weighted4 += gpa4 * p.credits;
      weighted10 += score10 * p.credits;
    }
    if (totalCredits === 0) {
      return { gpa4: 0, gpa10: 0, totalCredits: 0 };
    }
    return {
      gpa4: weighted4 / totalCredits,
      gpa10: weighted10 / totalCredits,
      totalCredits,
    };
  }, [gradePresets]);

  const handleSaveCourse = async () => {
    const cleanName = cName.trim();
    if (!cleanName) {
      haptics.warning();
      toast.error("Vui lòng nhập tên môn học");
      return;
    }
    const cleanCode =
      cCode.trim().toUpperCase() ||
      cleanName
        .split(/\s+/)
        .map((w) => w[0] ?? "")
        .join("")
        .toUpperCase()
        .slice(0, 6) ||
      "MH01";
    const creditsNum = Math.max(1, Math.min(20, Number.parseInt(cCredits, 10) || 3));
    const maxAbsNum = Math.max(1, Math.min(50, Number.parseInt(cMaxAbs, 10) || 3));

    if (editingCourse) {
      await updateCourseMutation.mutateAsync({
        courseId: editingCourse.id,
        patch: {
          code: cleanCode,
          name: cleanName,
          dayOfWeek: cDow,
          startTimeHm: cStartHm,
          endTimeHm: cEndHm,
          room: cRoom,
          periodLabel: cPeriod,
          lecturer: cLecturer,
          credits: creditsNum,
          maxAllowedAbsences: maxAbsNum,
          bringNote: cBringNote,
          syllabusNote: cSyllabusNote,
          attendedCount: cAttended,
          absentCount: cAbsent,
        },
      });
      haptics.success();
      toast.success("Đã cập nhật môn học");
    } else {
      await addCourseMutation.mutateAsync({
        code: cleanCode,
        name: cleanName,
        dayOfWeek: cDow,
        startTimeHm: cStartHm,
        endTimeHm: cEndHm,
        room: cRoom,
        periodLabel: cPeriod,
        lecturer: cLecturer,
        credits: creditsNum,
        maxAllowedAbsences: maxAbsNum,
        bringNote: cBringNote,
        syllabusNote: cSyllabusNote,
        syncGradePreset: cSyncGpa,
      });
    }
    setCourseSheetOpen(false);
  };

  const handleSaveDeadline = async () => {
    const cleanTitle = dTitle.trim();
    if (!cleanTitle) {
      haptics.warning();
      toast.error("Vui lòng nhập tên bài tập hoặc kỳ thi");
      return;
    }
    const matchedCourse = courses.find((c) => c.id === dCourseId);
    const resolvedCourseId = matchedCourse?.id ?? "crs-general";
    const resolvedCourseName =
      matchedCourse?.name ?? (dCourseNameCustom.trim() || "Học vụ chung");
    const dueIso = `${dDateKey}T${dTimeHm}:00+07:00`;

    if (editingDeadline) {
      await updateDeadlineMutation.mutateAsync({
        deadlineId: editingDeadline.id,
        patch: {
          kind: dKind,
          courseId: resolvedCourseId,
          courseName: resolvedCourseName,
          title: cleanTitle,
          dueDate: dueIso,
          priority: dPriority,
          subtasks: dSubtasks,
        },
      });
      haptics.success();
      toast.success("Đã cập nhật deadline");
    } else {
      await addDeadlineMutation.mutateAsync({
        kind: dKind,
        courseId: resolvedCourseId,
        courseName: resolvedCourseName,
        title: cleanTitle,
        dueDate: dueIso,
        priority: dPriority,
        subtasks: dSubtasks,
      });
    }
    setDeadlineSheetOpen(false);
  };

  const handleAddSubtaskDraft = () => {
    const clean = dNewSubtask.trim();
    if (!clean) return;
    setDSubtasks((prev) => [
      ...prev,
      { id: createSafeId("st"), title: clean, done: false },
    ]);
    setDNewSubtask("");
  };

  const handleCreateGpaPreset = async () => {
    const clean = newGpaName.trim();
    if (!clean) {
      toast.error("Vui lòng nhập tên môn học");
      return;
    }
    const res = await addGradePresetMutation.mutateAsync({
      courseName: clean,
      credits: Math.max(1, Math.min(20, Number.parseInt(newGpaCredits, 10) || 3)),
    });
    setSelectedPresetId(res.data.id);
    setNewGpaName("");
    setNewGpaCredits("3");
    setAddGpaSheetOpen(false);
    haptics.success();
    toast.success("Đã thêm môn vào Nhẩm GPA");
  };

  const adjustPresetField = (
    field:
      | "weightAttendance"
      | "weightMidterm"
      | "scoreAttendance"
      | "scoreMidterm"
      | "scoreFinalMock"
      | "credits",
    value: number,
  ) => {
    if (!activePreset) return;
    updateGradePresetMutation.mutate({
      courseId: activePreset.courseId,
      patch: { [field]: value },
    });
  };

  if (academicsQuery.isLoading) {
    return <ShimmerSkeleton rows={4} />;
  }

  return (
    <div className="space-y-4 pb-6">
      <SegmentedControl
        options={SUB_TABS}
        value={subTab}
        onChange={setSubTab}
        ariaLabel="Phân mục Học vụ"
      />

      {/* SUB-TAB 1: Lịch học & Điểm danh */}
      {subTab === "schedule" && (
        <div className="space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-bold text-text-main">
              Thời khóa biểu ({filteredCourses.length} môn)
            </h2>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                openCreateCourseSheet();
              }}
              className="tanage-chrome inline-flex min-h-[38px] items-center gap-1 rounded-xl bg-accent-lime px-3 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
            >
              <Plus className="h-4 w-4" />
              <span>Thêm môn</span>
            </button>
          </div>

          {/* 2x4 Wrapped Weekday Filter Grid (Never Clips Right Edge) */}
          <div className="grid grid-cols-4 gap-1.5">
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setDayFilter("all");
              }}
              className={cn(
                "tanage-chrome min-h-[36px] rounded-xl border text-[12px] font-bold transition-colors",
                dayFilter === "all"
                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                  : "border-border-glass bg-surface-subtle text-text-main",
              )}
            >
              Tất cả
            </button>
            {WEEKDAYS.map((dow) => {
              const active = dayFilter === dow;
              const isTodayDow = dow === todayDow;
              return (
                <button
                  key={dow}
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setDayFilter(dow);
                  }}
                  className={cn(
                    "tanage-chrome min-h-[36px] rounded-xl border text-[12px] font-bold transition-colors",
                    active
                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                      : isTodayDow
                        ? "border-primary/45 bg-primary/10 text-text-main dark:border-accent-lime/45"
                        : "border-border-glass bg-surface-subtle text-text-main",
                  )}
                >
                  {getDayOfWeekShortLabel(dow)}
                </button>
              );
            })}
          </div>

          {filteredCourses.length === 0 ? (
            <div className="tanage-glass-card rounded-3xl px-5 py-8 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-subtle text-primary dark:text-accent-lime">
                <BookOpen className="h-6 w-6" />
              </div>
              <p className="mt-3 text-[15px] font-bold text-text-main">
                Chưa có môn học nào
              </p>
              <p className="mt-1 text-[13px] text-text-muted">
                Thêm thời khóa biểu để tự hiện trên Bảng thời gian và theo dõi số
                buổi nghỉ.
              </p>
              <button
                type="button"
                onClick={openCreateCourseSheet}
                className="tanage-chrome mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-2xl bg-accent-lime px-4 text-[13px] font-bold text-accent-lime-foreground"
              >
                <Plus className="h-4 w-4" />
                <span>Thêm môn học đầu tiên</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredCourses.map((course) => {
                const isDanger =
                  course.absentCount >= course.maxAllowedAbsences - 1;
                const checkedToday = course.lastCheckInDateKey === today;

                return (
                  <article
                    key={course.id}
                    className={cn(
                      "tanage-glass-card space-y-3 rounded-3xl p-4",
                      isDanger && "border-alert-coral/50",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        openEditCourseSheet(course);
                      }}
                      className="w-full text-left"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-lg bg-primary/15 px-2 py-0.5 font-mono text-[12px] font-bold text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                            {course.code}
                          </span>
                          <span className="tanage-tabular text-[12px] font-semibold text-text-muted">
                            {getDayOfWeekShortLabel(course.dayOfWeek)} ·{" "}
                            {course.startTimeHm} – {course.endTimeHm}
                          </span>
                        </div>

                        <span
                          className={cn(
                            "tanage-tabular inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold",
                            isDanger
                              ? "bg-alert-coral/15 text-alert-coral"
                              : "bg-surface-subtle text-text-muted",
                          )}
                        >
                          {isDanger && <AlertTriangle className="h-3 w-3" />}
                          <span>
                            Nghỉ {course.absentCount}/{course.maxAllowedAbsences}
                          </span>
                        </span>
                      </div>

                      <h3 className="mt-2 text-[15px] leading-snug font-bold text-text-main break-words">
                        {course.name}
                      </h3>

                      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-text-muted">
                        {course.room && (
                          <span className="inline-flex items-center gap-1">
                            <MapPin className="h-3.5 w-3.5" />
                            <span>{course.room}</span>
                          </span>
                        )}
                        {course.lecturer && (
                          <span className="inline-flex items-center gap-1">
                            <UserRound className="h-3.5 w-3.5" />
                            <span>{course.lecturer}</span>
                          </span>
                        )}
                        <span>{course.credits} tín chỉ</span>
                      </div>

                      {course.bringNote && (
                        <p className="mt-2 flex items-start gap-1.5 rounded-xl bg-surface-subtle/70 px-2.5 py-1.5 text-[12px] leading-snug text-text-main">
                          <Backpack className="mt-0.5 h-3.5 w-3.5 shrink-0 text-highlight-gold" />
                          <span>{course.bringNote}</span>
                        </p>
                      )}
                    </button>

                    <div className="grid grid-cols-2 gap-2 border-t border-border-glass/70 pt-3">
                      <button
                        type="button"
                        disabled={checkedToday}
                        onClick={() => {
                          haptics.success();
                          checkInMutation.mutate({
                            courseId: course.id,
                            todayDateKey: today,
                          });
                        }}
                        className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-2xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-97 disabled:opacity-45"
                      >
                        <Check className="h-4 w-4" />
                        <span>
                          {checkedToday
                            ? `Đã điểm danh (${course.attendedCount})`
                            : `Có mặt (${course.attendedCount})`}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={checkedToday}
                        onClick={() => {
                          haptics.warning();
                          absenceMutation.mutate({
                            courseId: course.id,
                            todayDateKey: today,
                          });
                        }}
                        className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-[13px] font-bold text-alert-coral active:scale-97 disabled:opacity-45"
                      >
                        <span>Nghỉ buổi (+1)</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 2: Deadline & Kỳ thi */}
      {subTab === "deadlines" && (
        <div className="space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {(
                [
                  { id: "pending", label: "Chưa xong" },
                  { id: "completed", label: "Đã xong" },
                  { id: "all", label: "Tất cả" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setDeadlineFilter(item.id);
                  }}
                  className={cn(
                    "tanage-chrome min-h-[34px] rounded-xl border px-2.5 text-[12px] font-bold",
                    deadlineFilter === item.id
                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                      : "border-border-glass bg-surface-subtle text-text-main",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                haptics.tick();
                openCreateDeadlineSheet();
              }}
              className="tanage-chrome inline-flex min-h-[38px] shrink-0 items-center gap-1 rounded-xl bg-accent-lime px-3 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
            >
              <Plus className="h-4 w-4" />
              <span>Thêm</span>
            </button>
          </div>

          {filteredDeadlines.length === 0 ? (
            <div className="tanage-glass-card rounded-3xl px-5 py-8 text-center">
              <p className="text-[15px] font-bold text-text-main">
                Không có deadline hay kỳ thi nào
              </p>
              <p className="mt-1 text-[13px] text-text-muted">
                Thêm hạn nộp bài tập hoặc ngày thi để theo dõi đếm ngược.
              </p>
              <button
                type="button"
                onClick={openCreateDeadlineSheet}
                className="tanage-chrome mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-2xl bg-accent-lime px-4 text-[13px] font-bold text-accent-lime-foreground"
              >
                <Plus className="h-4 w-4" />
                <span>Thêm deadline / kỳ thi</span>
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredDeadlines.map((dl) => {
                const diffDays = diffDaysFromTodayVN(dl.dueDate, today);
                const doneSubtasks = dl.subtasks.filter((s) => s.done).length;
                const isCompleted = dl.status === "completed";
                const dueShort = `${formatDateKeyShortVN(dl.dueDate.slice(0, 10))} · ${extractTimeHmFromIso(dl.dueDate)}`;

                return (
                  <SwipeActionCard
                    key={dl.id}
                    leftAction={{
                      label: isCompleted ? "Mở lại" : "Xong",
                      icon: <Check className="h-4 w-4" />,
                      tone: "lime",
                      onTrigger: () =>
                        completeDeadlineMutation.mutate({ deadlineId: dl.id }),
                    }}
                  >
                    <article
                      className={cn(
                        "tanage-glass-card flex items-start gap-3 rounded-3xl p-3.5",
                        isCompleted && "opacity-70",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          haptics.tick();
                          completeDeadlineMutation.mutate({ deadlineId: dl.id });
                        }}
                        aria-label={
                          isCompleted
                            ? `Mở lại ${dl.title}`
                            : `Hoàn thành ${dl.title}`
                        }
                        className={cn(
                          "tanage-chrome mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors active:scale-95",
                          isCompleted
                            ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                            : "border-border-glass bg-surface-subtle text-text-muted",
                        )}
                      >
                        <Check className="h-4 w-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          haptics.tick();
                          openEditDeadlineSheet(dl);
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-[11px] font-bold",
                              dl.kind === "exam"
                                ? "bg-alert-coral/15 text-alert-coral"
                                : "bg-highlight-gold/15 text-highlight-gold",
                            )}
                          >
                            {dl.kind === "exam" ? "Kỳ thi" : "Bài tập"}
                          </span>
                          <span className="truncate text-[12px] font-semibold text-text-muted">
                            {dl.courseName}
                          </span>
                          <DeadlineAttachmentChip deadlineId={dl.id} />
                        </div>

                        <h3
                          className={cn(
                            "mt-1.5 text-[15px] leading-snug font-bold text-text-main break-words",
                            isCompleted && "line-through text-text-muted",
                          )}
                        >
                          {dl.title}
                        </h3>

                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px]">
                          <span
                            className={cn(
                              "tanage-tabular inline-flex items-center gap-1 font-semibold",
                              !isCompleted && diffDays <= 2
                                ? "text-alert-coral"
                                : "text-text-muted",
                            )}
                          >
                            <Clock3 className="h-3.5 w-3.5" />
                            <span>
                              {dueShort}
                              {!isCompleted
                                ? diffDays < 0
                                  ? ` (Quá ${Math.abs(diffDays)} ngày)`
                                  : diffDays === 0
                                    ? " (Hôm nay)"
                                    : ` (Còn ${diffDays} ngày)`
                                : ""}
                            </span>
                          </span>

                          {dl.subtasks.length > 0 && (
                            <span className="rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-[11px] font-semibold text-text-muted">
                              {doneSubtasks}/{dl.subtasks.length} việc con
                            </span>
                          )}
                        </div>
                      </button>
                    </article>
                  </SwipeActionCard>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: Nhẩm GPA (Numeric Inputs + Final Mock + Compact 4-Row Target Table) */}
      {subTab === "gpa" && (
        <div className="space-y-3.5">
          {/* Semester GPA Summary Banner */}
          <div className="tanage-glass-card flex items-center justify-between gap-3 rounded-3xl p-4">
            <div>
              <p className="flex items-center gap-1.5 text-[12px] font-bold text-text-muted">
                <Calculator className="h-4 w-4 text-primary dark:text-accent-lime" />
                <span>GPA dự kiến học kỳ</span>
              </p>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="tanage-tabular font-mono text-2xl font-extrabold text-primary dark:text-accent-lime">
                  {semesterGpaSummary.gpa4.toFixed(2)}
                </span>
                <span className="tanage-tabular text-[13px] font-semibold text-text-muted">
                  / 4.0 ({semesterGpaSummary.gpa10.toFixed(1)} hệ 10 ·{" "}
                  {semesterGpaSummary.totalCredits} TC)
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setAddGpaSheetOpen(true);
              }}
              className="tanage-chrome inline-flex min-h-[38px] shrink-0 items-center gap-1 rounded-xl bg-accent-lime px-3 text-[12px] font-bold text-accent-lime-foreground active:scale-95"
            >
              <Plus className="h-4 w-4" />
              <span>Thêm môn</span>
            </button>
          </div>

          {!activePreset ? (
            <div className="tanage-glass-card rounded-3xl px-5 py-8 text-center">
              <p className="text-[15px] font-bold text-text-main">
                Chưa có môn nào để nhẩm điểm
              </p>
              <p className="mt-1 text-[13px] text-text-muted">
                Thêm môn ở mục Lịch học (sẽ tự đồng bộ sang đây) hoặc bấm Thêm
                môn trực tiếp.
              </p>
            </div>
          ) : (
            <>
              {/* Wrapped Course Selector Chips */}
              <div className="flex flex-wrap gap-1.5">
                {gradePresets.map((preset) => {
                  const active = preset.id === activePreset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        setSelectedPresetId(preset.id);
                      }}
                      className={cn(
                        "tanage-chrome min-h-[36px] max-w-full rounded-xl border px-3 text-[12px] font-bold transition-colors",
                        active
                          ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                          : "border-border-glass bg-surface-subtle text-text-main",
                      )}
                    >
                      <span className="truncate">{preset.courseName}</span>
                    </button>
                  );
                })}
              </div>

              {/* Compact 2-Column Numeric Inputs Card */}
              <section className="tanage-glass-card space-y-3.5 rounded-3xl p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-[15px] leading-snug font-bold text-text-main break-words">
                      {activePreset.courseName}
                    </h3>
                    <div className="mt-1 flex items-center gap-2 text-[12px] text-text-muted">
                      <span>Số tín chỉ:</span>
                      <button
                        type="button"
                        onClick={() =>
                          adjustPresetField(
                            "credits",
                            Math.max(1, activePreset.credits - 1),
                          )
                        }
                        className="flex h-6 w-6 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <span className="tanage-tabular font-mono font-bold text-text-main">
                        {activePreset.credits}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          adjustPresetField(
                            "credits",
                            Math.min(20, activePreset.credits + 1),
                          )
                        }
                        className="flex h-6 w-6 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      deleteGradePresetMutation.mutate({
                        presetId: activePreset.id,
                      });
                      toast.info(`Đã xóa ${activePreset.courseName} khỏi Nhẩm GPA`);
                    }}
                    aria-label="Xóa môn khỏi Nhẩm GPA"
                    className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-alert-coral/10 text-alert-coral"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                {/* Column Headers */}
                <div className="grid grid-cols-[1fr_68px_138px] items-center gap-2 border-b border-border-glass pb-1.5 text-[12px] font-bold text-text-muted">
                  <span>Thành phần</span>
                  <span className="text-center">%</span>
                  <span className="text-center">Điểm (0–10)</span>
                </div>

                {/* Row 1: Chuyên cần */}
                <div className="grid grid-cols-[1fr_68px_138px] items-center gap-2">
                  <span className="text-[13px] font-semibold text-text-main">
                    Chuyên cần
                  </span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={80}
                    step={5}
                    value={activePreset.weightAttendance}
                    onChange={(e) =>
                      adjustPresetField(
                        "weightAttendance",
                        Number.parseInt(e.target.value, 10) || 0,
                      )
                    }
                    className="tanage-tabular min-h-[42px] w-full rounded-xl border border-border-glass bg-canvas px-1.5 text-center font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
                  />
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        adjustPresetField(
                          "scoreAttendance",
                          Math.max(0, activePreset.scoreAttendance - 0.5),
                        )
                      }
                      className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                    >
                      <Minus className="h-3.5 w-3.5" />
                    </button>
                    <input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={10}
                      step={0.1}
                      value={activePreset.scoreAttendance}
                      onChange={(e) =>
                        adjustPresetField(
                          "scoreAttendance",
                          Number.parseFloat(e.target.value) || 0,
                        )
                      }
                      className="tanage-tabular min-h-[42px] min-w-[66px] flex-1 rounded-xl border border-border-glass bg-canvas px-1.5 text-center font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        adjustPresetField(
                          "scoreAttendance",
                          Math.min(10, activePreset.scoreAttendance + 0.5),
                        )
                      }
                      className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Row 2: Giữa kỳ */}
                <div className="grid grid-cols-[1fr_68px_138px] items-center gap-2">
                  <span className="text-[13px] font-semibold text-text-main">
                    Giữa kỳ
                  </span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={80}
                    step={5}
                    value={activePreset.weightMidterm}
                    onChange={(e) =>
                      adjustPresetField(
                        "weightMidterm",
                        Number.parseInt(e.target.value, 10) || 0,
                      )
                    }
                    className="tanage-tabular min-h-[42px] w-full rounded-xl border border-border-glass bg-canvas px-1.5 text-center font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
                  />
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        adjustPresetField(
                          "scoreMidterm",
                          Math.max(0, activePreset.scoreMidterm - 0.5),
                        )
                      }
                      className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                    >
                      <Minus className="h-3.5 w-3.5" />
                    </button>
                    <input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={10}
                      step={0.1}
                      value={activePreset.scoreMidterm}
                      onChange={(e) =>
                        adjustPresetField(
                          "scoreMidterm",
                          Number.parseFloat(e.target.value) || 0,
                        )
                      }
                      className="tanage-tabular min-h-[42px] min-w-[66px] flex-1 rounded-xl border border-border-glass bg-canvas px-1.5 text-center font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        adjustPresetField(
                          "scoreMidterm",
                          Math.min(10, activePreset.scoreMidterm + 0.5),
                        )
                      }
                      className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Row 3: Cuối kỳ dự kiến */}
                <div className="grid grid-cols-[1fr_68px_138px] items-center gap-2">
                  <span className="text-[13px] font-semibold text-text-main">
                    CK dự kiến
                  </span>
                  <div className="tanage-tabular flex min-h-[42px] items-center justify-center rounded-xl bg-surface-subtle font-mono text-[14px] font-bold text-text-muted">
                    {activePreset.weightFinal}%
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        adjustPresetField(
                          "scoreFinalMock",
                          Math.max(0, activePreset.scoreFinalMock - 0.5),
                        )
                      }
                      className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                    >
                      <Minus className="h-3.5 w-3.5" />
                    </button>
                    <input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={10}
                      step={0.1}
                      value={activePreset.scoreFinalMock}
                      onChange={(e) =>
                        adjustPresetField(
                          "scoreFinalMock",
                          Number.parseFloat(e.target.value) || 0,
                        )
                      }
                      className="tanage-tabular min-h-[42px] min-w-[66px] flex-1 rounded-xl border border-accent-lime/60 bg-canvas px-1.5 text-center font-mono text-base font-bold text-primary focus:border-accent-lime focus:outline-none dark:text-accent-lime"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        adjustPresetField(
                          "scoreFinalMock",
                          Math.min(10, activePreset.scoreFinalMock + 0.5),
                        )
                      }
                      className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-text-main"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </section>

              {/* Compact 1-Card 4-Row Target Table */}
              <section className="tanage-glass-card rounded-3xl p-4">
                <p className="mb-2.5 text-[13px] font-bold text-text-muted">
                  Điểm thi Cuối kỳ cần đạt
                </p>
                <div className="divide-y divide-border-glass/70">
                  {TARGET_MILESTONES.map((m) => {
                    const currentWeighted =
                      (activePreset.scoreAttendance *
                        activePreset.weightAttendance +
                        activePreset.scoreMidterm * activePreset.weightMidterm) /
                      100;
                    const requiredFinal =
                      ((m.targetScore10 - currentWeighted) * 100) /
                      Math.max(1, activePreset.weightFinal);

                    let statusLabel = `${requiredFinal.toFixed(1)} điểm`;
                    let toneClass = "text-primary dark:text-accent-lime";
                    if (requiredFinal <= 0) {
                      statusLabel = "Đã chắc chắn";
                      toneClass = "text-emerald-600 dark:text-emerald-300";
                    } else if (requiredFinal > 10) {
                      statusLabel = "Không thể đạt";
                      toneClass = "text-alert-coral";
                    } else if (requiredFinal >= 8.5) {
                      toneClass = "text-highlight-gold";
                    }

                    return (
                      <div
                        key={m.id}
                        className="flex items-center justify-between py-2.5 text-[14px]"
                      >
                        <span className="font-semibold text-text-main">
                          {m.label}{" "}
                          <span className="text-[12px] text-text-muted">
                            (≥ {m.targetScore10} · hệ 4: {m.letter})
                          </span>
                        </span>
                        <span
                          className={cn(
                            "tanage-tabular font-mono font-extrabold",
                            toneClass,
                          )}
                        >
                          {statusLabel}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {/* 2-Tier Sheet: Add / Edit Course (100% Seed Field Parity) */}
      <MobileBottomSheet
        open={courseSheetOpen}
        onOpenChange={setCourseSheetOpen}
        title={editingCourse ? "Chi tiết & Sửa môn học" : "Thêm môn học mới"}
        description={
          editingCourse
            ? `${getDayOfWeekFullLabel(editingCourse.dayOfWeek)} · ${editingCourse.startTimeHm} – ${editingCourse.endTimeHm}`
            : "Điền thông tin để hiện lên thời khóa biểu"
        }
        footer={
          <div className="flex items-center gap-2">
            {editingCourse && (
              <button
                type="button"
                onClick={async () => {
                  await deleteCourseMutation.mutateAsync({
                    courseId: editingCourse.id,
                  });
                  setCourseSheetOpen(false);
                }}
                aria-label="Xóa môn học"
                className="tanage-chrome flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-alert-coral"
              >
                <Trash2 className="h-5 w-5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSaveCourse()}
              className="tanage-chrome min-h-[48px] flex-1 rounded-2xl bg-accent-lime px-4 text-[15px] font-bold text-accent-lime-foreground"
            >
              {editingCourse ? "Lưu thay đổi" : "Lưu môn học"}
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-[110px_1fr] gap-2.5">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Mã môn
              </label>
              <input
                type="text"
                value={cCode}
                onChange={(e) => setCCode(e.target.value.toUpperCase())}
                placeholder="SE346"
                className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Tên môn học *
              </label>
              <input
                type="text"
                value={cName}
                onChange={(e) => setCName(e.target.value)}
                placeholder="Cơ sở dữ liệu nâng cao"
                className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Thứ học trong tuần
            </label>
            <div className="grid grid-cols-7 gap-1">
              {WEEKDAYS.map((dow) => (
                <button
                  key={dow}
                  type="button"
                  onClick={() => setCDow(dow)}
                  className={cn(
                    "tanage-chrome min-h-[40px] rounded-xl border text-[12px] font-bold",
                    cDow === dow
                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                      : "border-border-glass bg-surface-subtle text-text-main",
                  )}
                >
                  {getDayOfWeekShortLabel(dow)}
                </button>
              ))}
            </div>
          </div>

          <DateTimePickerRow
            timeHm={cStartHm}
            onTimeHmChange={setCStartHm}
            endTimeHm={cEndHm}
            onEndTimeHmChange={setCEndHm}
          />

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Phòng học
              </label>
              <input
                type="text"
                value={cRoom}
                onChange={(e) => setCRoom(e.target.value)}
                placeholder="B4-302"
                className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Số tín chỉ
              </label>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={20}
                value={cCredits}
                onChange={(e) => setCCredits(e.target.value)}
                className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>
          </div>

          {!editingCourse && (
            <label className="flex items-center gap-2.5 rounded-2xl border border-border-glass bg-surface-subtle/50 px-3.5 py-2.5 text-[13px] font-medium text-text-main">
              <input
                type="checkbox"
                checked={cSyncGpa}
                onChange={(e) => setCSyncGpa(e.target.checked)}
                className="h-4 w-4 accent-accent-lime"
              />
              <span>Tự động tạo mục tính điểm bên Nhẩm GPA</span>
            </label>
          )}

          <ExpandableSection
            label="Chi tiết thêm (Giảng viên, Tiết, Đồ mang theo, Đề cương)"
            defaultOpen={Boolean(editingCourse)}
          >
            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1.5">
                <label className="block text-[13px] font-semibold text-text-main">
                  Tiết học
                </label>
                <input
                  type="text"
                  value={cPeriod}
                  onChange={(e) => setCPeriod(e.target.value)}
                  placeholder="Tiết 1–3"
                  className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 text-base text-text-main focus:border-accent-lime focus:outline-none"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[13px] font-semibold text-text-main">
                  Nghỉ tối đa (buổi)
                </label>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={50}
                  value={cMaxAbs}
                  onChange={(e) => setCMaxAbs(e.target.value)}
                  className="tanage-tabular min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Giảng viên
              </label>
              <input
                type="text"
                value={cLecturer}
                onChange={(e) => setCLecturer(e.target.value)}
                placeholder="TS. Nguyễn Hoàng Nam"
                className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Đồ cần mang
              </label>
              <input
                type="text"
                value={cBringNote}
                onChange={(e) => setCBringNote(e.target.value)}
                placeholder="Laptop, máy tính bỏ túi, tài liệu..."
                className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Ghi chú đề cương / Nội dung học
              </label>
              <textarea
                rows={3}
                value={cSyllabusNote}
                onChange={(e) => setCSyllabusNote(e.target.value)}
                placeholder="Trọng tâm môn học, lưu ý bài lab..."
                className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            {editingCourse && (
              <div className="space-y-2 rounded-2xl border border-border-glass bg-surface-solid p-3">
                <p className="text-[12px] font-bold text-text-muted">
                  Chỉnh sửa trực tiếp chuyên cần
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-semibold">Có mặt</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setCAttended((v) => Math.max(0, v - 1))}
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-surface-subtle"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <span className="tanage-tabular w-6 text-center font-mono font-bold">
                        {cAttended}
                      </span>
                      <button
                        type="button"
                        onClick={() => setCAttended((v) => v + 1)}
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-surface-subtle"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-semibold">Đã nghỉ</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setCAbsent((v) => Math.max(0, v - 1))}
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-surface-subtle"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <span className="tanage-tabular w-6 text-center font-mono font-bold">
                        {cAbsent}
                      </span>
                      <button
                        type="button"
                        onClick={() => setCAbsent((v) => v + 1)}
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-surface-subtle"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                {editingCourse.lastCheckInDateKey === today && (
                  <button
                    type="button"
                    onClick={async () => {
                      await updateCourseMutation.mutateAsync({
                        courseId: editingCourse.id,
                        patch: { lastCheckInDateKey: null },
                      });
                      toast.info("Đã mở lại trạng thái điểm danh hôm nay");
                    }}
                    className="text-[12px] font-semibold text-primary underline underline-offset-4 dark:text-accent-lime"
                  >
                    Mở lại nút điểm danh hôm nay
                  </button>
                )}
              </div>
            )}
          </ExpandableSection>
        </div>
      </MobileBottomSheet>

      {/* 2-Tier Sheet: Add / Edit Deadline & Exam (With Subtasks & Attachments Inside) */}
      <MobileBottomSheet
        open={deadlineSheetOpen}
        onOpenChange={setDeadlineSheetOpen}
        title={
          editingDeadline ? "Chi tiết & Sửa hạn nộp / thi" : "Thêm Deadline / Kỳ thi"
        }
        footer={
          <div className="flex items-center gap-2">
            {editingDeadline && (
              <button
                type="button"
                onClick={async () => {
                  await deleteDeadlineMutation.mutateAsync({
                    deadlineId: editingDeadline.id,
                  });
                  setDeadlineSheetOpen(false);
                }}
                aria-label="Xóa deadline"
                className="tanage-chrome flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-alert-coral/40 bg-alert-coral/10 text-alert-coral"
              >
                <Trash2 className="h-5 w-5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSaveDeadline()}
              className="tanage-chrome min-h-[48px] flex-1 rounded-2xl bg-accent-lime px-4 text-[15px] font-bold text-accent-lime-foreground"
            >
              {editingDeadline ? "Lưu thay đổi" : "Lưu deadline"}
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { value: "assignment", label: "Bài tập / Đồ án" },
                { value: "exam", label: "Kỳ thi" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setDKind(opt.value)}
                className={cn(
                  "tanage-chrome min-h-[42px] rounded-2xl border text-[13px] font-bold",
                  dKind === opt.value
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle text-text-main",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Tiêu đề *
            </label>
            <input
              type="text"
              value={dTitle}
              onChange={(e) => setDTitle(e.target.value)}
              placeholder="Ví dụ: Thi giữa kỳ, Nộp bài tập chương 3..."
              className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Môn học
            </label>
            {courses.length > 0 ? (
              <select
                value={dCourseId}
                onChange={(e) => setDCourseId(e.target.value)}
                className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              >
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} — {c.name}
                  </option>
                ))}
                <option value="">Môn khác (tự nhập)</option>
              </select>
            ) : null}
            {(courses.length === 0 || dCourseId === "") && (
              <input
                type="text"
                value={dCourseNameCustom}
                onChange={(e) => setDCourseNameCustom(e.target.value)}
                placeholder="Nhập tên môn học"
                className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            )}
          </div>

          <DateTimePickerRow
            dateKey={dDateKey}
            onDateKeyChange={setDDateKey}
            dateLabel={dKind === "exam" ? "Ngày thi" : "Ngày hết hạn"}
            dateQuickChips={buildDefaultDateChips(today)}
            timeHm={dTimeHm}
            onTimeHmChange={setDTimeHm}
            timeLabel={dKind === "exam" ? "Giờ thi" : "Giờ nộp"}
            timeQuickChips={["07:30", "13:30", "17:00", "23:59"]}
          />

          <ExpandableSection
            label="Chi tiết thêm (Mức ưu tiên, Đầu việc con, Tệp đính kèm)"
            defaultOpen={Boolean(editingDeadline)}
          >
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Mức ưu tiên
              </label>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { value: "high", label: "Cao" },
                    { value: "medium", label: "Trung bình" },
                    { value: "low", label: "Thấp" },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => setDPriority(p.value)}
                    className={cn(
                      "tanage-chrome min-h-[38px] rounded-xl border text-[12px] font-bold",
                      dPriority === p.value
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-solid text-text-main",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Subtasks Editor */}
            <div className="space-y-2">
              <label className="block text-[13px] font-semibold text-text-main">
                Đầu việc con ({dSubtasks.length})
              </label>
              {dSubtasks.map((st) => (
                <div
                  key={st.id}
                  className="flex items-center gap-2 rounded-xl bg-surface-solid px-3 py-2"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (editingDeadline) {
                        toggleSubtaskMutation.mutate({
                          deadlineId: editingDeadline.id,
                          subtaskId: st.id,
                        });
                      }
                      setDSubtasks((prev) =>
                        prev.map((x) =>
                          x.id === st.id ? { ...x, done: !x.done } : x,
                        ),
                      );
                    }}
                    className={cn(
                      "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border",
                      st.done
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-canvas",
                    )}
                  >
                    {st.done && <Check className="h-3.5 w-3.5" />}
                  </button>
                  <span
                    className={cn(
                      "min-w-0 flex-1 text-[13px] text-text-main break-words",
                      st.done && "line-through text-text-muted",
                    )}
                  >
                    {st.title}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setDSubtasks((prev) => prev.filter((x) => x.id !== st.id))
                    }
                    aria-label="Xóa đầu việc con"
                    className="text-text-muted hover:text-alert-coral"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ))}
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={dNewSubtask}
                  onChange={(e) => setDNewSubtask(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddSubtaskDraft();
                    }
                  }}
                  placeholder="Thêm bước cần làm..."
                  className="min-h-[42px] min-w-0 flex-1 rounded-xl border border-border-glass bg-canvas px-3 text-base text-text-main focus:border-accent-lime focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleAddSubtaskDraft}
                  className="tanage-chrome min-h-[42px] shrink-0 rounded-xl bg-primary px-3 text-[13px] font-bold text-primary-foreground"
                >
                  Thêm
                </button>
              </div>
            </div>

            {editingDeadline && (
              <div className="pt-1">
                <AttachmentGalleryStrip
                  parentModule="academic_deadline"
                  parentEntityId={editingDeadline.id}
                  label="Ảnh đề bài / Tài liệu đính kèm"
                  compact
                />
              </div>
            )}
          </ExpandableSection>
        </div>
      </MobileBottomSheet>

      {/* Add Standalone GPA Subject Sheet */}
      <MobileBottomSheet
        open={addGpaSheetOpen}
        onOpenChange={setAddGpaSheetOpen}
        title="Thêm môn tính GPA"
        footer={
          <button
            type="button"
            onClick={() => void handleCreateGpaPreset()}
            className="tanage-chrome min-h-[48px] w-full rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground"
          >
            Thêm môn
          </button>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Tên môn học *
            </label>
            <input
              type="text"
              value={newGpaName}
              onChange={(e) => setNewGpaName(e.target.value)}
              placeholder="Ví dụ: Kinh tế vi mô"
              className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>
          <div className="space-y-1.5">
            <label className="block text-[13px] font-semibold text-text-main">
              Số tín chỉ
            </label>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={20}
              value={newGpaCredits}
              onChange={(e) => setNewGpaCredits(e.target.value)}
              className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
            />
          </div>
        </div>
      </MobileBottomSheet>
    </div>
  );
}
