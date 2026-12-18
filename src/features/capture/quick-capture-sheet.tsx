import { useEffect, useState } from "react";
import { CalendarDays, GraduationCap, Users, Wallet } from "lucide-react";
import { toast } from "sonner";
import {
  DateTimePickerRow,
  buildDefaultDateChips,
} from "@/components/ui/date-time-picker-row";
import { ExpandableSection } from "@/components/ui/expandable-section";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { cn } from "@/lib/cn";
import {
  addDaysToDateKey,
  formatMinutesToHm,
  getTodayDateKeyVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  useAcademicsOverviewQuery,
  useAddDeadlineMutation,
} from "@/queries/use-academics-queries";
import {
  useAddExpenseMutation,
  useAddTimeBlockMutation,
} from "@/queries/use-routine-queries";
import {
  useAddTutoringSessionMutation,
  useQuickCompleteClassSessionMutation,
  useTutoringOverviewQuery,
} from "@/queries/use-tutoring-queries";
import { useUIShellStore } from "@/stores/ui-shell-store";
import { EXPENSE_CATEGORIES } from "@/types/domain";
import type {
  QuickCaptureMode,
  TimeBlockCategory,
  TutoringSessionMode,
} from "@/types/domain";

export interface QuickCaptureSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialMode: QuickCaptureMode;
  readonly onRequestCreateTutoringClass?: () => void;
}

const MODE_TABS: readonly {
  readonly id: QuickCaptureMode;
  readonly label: string;
  readonly icon: typeof Wallet;
}[] = [
  { id: "expense", label: "Chi tiêu", icon: Wallet },
  { id: "schedule", label: "Lịch trình", icon: CalendarDays },
  { id: "academic", label: "Học vụ", icon: GraduationCap },
  { id: "tutoring", label: "Ca dạy", icon: Users },
] as const;

const EXPENSE_PRESETS = [25_000, 35_000, 50_000, 100_000] as const;

const SCHEDULE_CATEGORIES: readonly {
  readonly value: TimeBlockCategory;
  readonly label: string;
}[] = [
  { value: "life", label: "Cá nhân" },
  { value: "study", label: "Học tập" },
  { value: "code", label: "Tự học" },
  { value: "tutoring", label: "Dạy thêm" },
] as const;

export function QuickCaptureSheet({
  open,
  onOpenChange,
  initialMode,
  onRequestCreateTutoringClass,
}: QuickCaptureSheetProps) {
  const today = getTodayDateKeyVN();
  const selectedScheduleDateKey = useUIShellStore(
    (s) => s.selectedRoutineDateKey,
  );
  const draftResetNonce = useUIShellStore((s) => s.draftResetNonce);

  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const addExpenseMutation = useAddExpenseMutation();
  const addTimeBlockMutation = useAddTimeBlockMutation();
  const addDeadlineMutation = useAddDeadlineMutation();
  const addTutoringSessionMutation = useAddTutoringSessionMutation();
  const quickCompleteClassMutation = useQuickCompleteClassSessionMutation();

  const courses = academicsQuery.data?.courses ?? [];
  const tutoringClasses = tutoringQuery.data?.tutoringClasses ?? [];

  const [mode, setMode] = useState<QuickCaptureMode>(initialMode);

  // 1. Expense fields
  const [expAmount, setExpAmount] = useState("");
  const [expCategory, setExpCategory] = useState<string>(EXPENSE_CATEGORIES[0]);
  const [expNote, setExpNote] = useState("");
  const [expDateKey, setExpDateKey] = useState(today);

  // 2. Schedule fields
  const [schTitle, setSchTitle] = useState("");
  const [schDateKey, setSchDateKey] = useState(selectedScheduleDateKey);
  const [schStartHm, setSchStartHm] = useState("09:00");
  const [schEndHm, setSchEndHm] = useState("10:30");
  const [schCategory, setSchCategory] = useState<TimeBlockCategory>("life");
  const [schNote, setSchNote] = useState("");

  // 3. Academic deadline/exam fields
  const [acKind, setAcKind] = useState<"assignment" | "exam">("assignment");
  const [acTitle, setAcTitle] = useState("");
  const [acCourseId, setAcCourseId] = useState("");
  const [acCustomCourse, setAcCustomCourse] = useState("");
  const [acDateKey, setAcDateKey] = useState(addDaysToDateKey(today, 3));
  const [acTimeHm, setAcTimeHm] = useState("23:59");
  const [acPriority, setAcPriority] = useState<"high" | "medium" | "low">("high");

  // 4. Tutoring session fields (clear toggle: Xếp lịch vs Chốt nhanh)
  const [tutAction, setTutAction] = useState<"schedule" | "quick_complete">(
    "schedule",
  );
  const [tutClassId, setTutClassId] = useState("");
  const [tutDateKey, setTutDateKey] = useState(today);
  const [tutStartHm, setTutStartHm] = useState("18:30");
  const [tutDuration, setTutDuration] = useState(90);
  const [tutMode, setTutMode] = useState<TutoringSessionMode>("Offline");
  const [tutTopic, setTutTopic] = useState("");
  const [tutNote, setTutNote] = useState("");

  useEffect(() => {
    if (open) {
      setMode(initialMode);
      setExpDateKey(today);
      setSchDateKey(selectedScheduleDateKey);
      setTutDateKey(today);
      setAcCourseId(courses[0]?.id ?? "");
      setTutClassId(tutoringClasses[0]?.id ?? "");
    }
  }, [
    courses,
    initialMode,
    open,
    selectedScheduleDateKey,
    today,
    tutoringClasses,
  ]);

  useEffect(() => {
    setExpAmount("");
    setExpNote("");
    setSchTitle("");
    setSchNote("");
    setAcTitle("");
    setTutTopic("");
    setTutNote("");
  }, [draftResetNonce]);

  const handleSubmit = async () => {
    if (mode === "expense") {
      const amount = Number.parseInt(expAmount.replace(/\D/g, ""), 10);
      if (!Number.isFinite(amount) || amount < 1_000) {
        haptics.warning();
        toast.error("Nhập số tiền từ 1.000đ trở lên");
        return;
      }
      await addExpenseMutation.mutateAsync({
        dateKey: expDateKey,
        amount,
        category: expCategory,
        note: expNote.trim() || expCategory,
      });
      setExpAmount("");
      setExpNote("");
      onOpenChange(false);
      return;
    }

    if (mode === "schedule") {
      const title = schTitle.trim();
      if (!title) {
        haptics.warning();
        toast.error("Nhập nội dung khung giờ");
        return;
      }
      const startMin = parseHmToMinutes(schStartHm);
      const endMin = parseHmToMinutes(schEndHm);
      const durationMin =
        endMin > startMin && endMin - startMin >= 15 ? endMin - startMin : 60;

      await addTimeBlockMutation.mutateAsync({
        dateKey: schDateKey,
        startTimeHm: schStartHm,
        durationMin,
        title,
        category: schCategory,
        note: schNote.trim() || undefined,
      });
      setSchTitle("");
      setSchNote("");
      onOpenChange(false);
      return;
    }

    if (mode === "academic") {
      const title = acTitle.trim();
      if (!title) {
        haptics.warning();
        toast.error("Nhập tên bài tập hoặc kỳ thi");
        return;
      }
      const matched = courses.find((c) => c.id === acCourseId);
      await addDeadlineMutation.mutateAsync({
        kind: acKind,
        courseId: matched?.id ?? "crs-general",
        courseName: matched?.name ?? (acCustomCourse.trim() || "Học vụ chung"),
        title,
        dueDate: `${acDateKey}T${acTimeHm}:00+07:00`,
        priority: acPriority,
      });
      setAcTitle("");
      onOpenChange(false);
      return;
    }

    // Tutoring mode
    const effectiveClassId = tutClassId || tutoringClasses[0]?.id;
    if (!effectiveClassId) {
      haptics.warning();
      toast.info("Hãy tạo lớp dạy thêm trước");
      onOpenChange(false);
      onRequestCreateTutoringClass?.();
      return;
    }

    if (tutAction === "quick_complete") {
      await quickCompleteClassMutation.mutateAsync({
        classId: effectiveClassId,
        todayDateKey: tutDateKey,
        startTimeHm: tutStartHm,
        mode: tutMode,
        topic: tutTopic.trim(),
      });
    } else {
      const cls = tutoringClasses.find((c) => c.id === effectiveClassId);
      await addTutoringSessionMutation.mutateAsync({
        classId: effectiveClassId,
        dateKey: tutDateKey,
        startTimeHm: tutStartHm,
        durationMin: tutDuration,
        mode: tutMode,
        topic: tutTopic.trim() || `Buổi học ${cls?.subject ?? ""}`.trim(),
        sessionNote: tutNote.trim(),
      });
      haptics.success();
      toast.success("Đã xếp ca dạy mới");
    }
    setTutTopic("");
    setTutNote("");
    onOpenChange(false);
  };

  const submitLabel =
    mode === "expense"
      ? "Lưu chi tiêu"
      : mode === "schedule"
        ? "Lưu vào lịch trình"
        : mode === "academic"
          ? acKind === "exam"
            ? "Lưu lịch thi"
            : "Lưu deadline"
          : tutAction === "quick_complete"
            ? "Chốt đã dạy xong"
            : "Lưu ca dạy";

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Thêm nhanh"
      footer={
        <button
          type="button"
          onClick={() => void handleSubmit()}
          className="tanage-chrome min-h-[48px] w-full rounded-2xl bg-accent-lime text-[15px] font-bold text-accent-lime-foreground active:scale-98"
        >
          {submitLabel}
        </button>
      }
    >
      <div className="space-y-4">
        {/* Clean 4-Mode Switcher */}
        <div className="grid grid-cols-4 gap-1.5">
          {MODE_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setMode(tab.id);
                }}
                className={cn(
                  "tanage-chrome flex min-h-[42px] flex-col items-center justify-center gap-0.5 rounded-xl border px-1 text-[11px] font-bold transition-colors",
                  active
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle text-text-main",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* MODE 1: CHI TIÊU */}
        {mode === "expense" && (
          <div className="space-y-3.5">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Số tiền (VND) *
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={expAmount}
                onChange={(e) =>
                  setExpAmount(e.target.value.replace(/\D/g, ""))
                }
                placeholder="Ví dụ: 35000"
                className="tanage-tabular min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base font-bold text-text-main focus:border-accent-lime focus:outline-none"
              />
              <div className="grid grid-cols-4 gap-1.5 pt-0.5">
                {EXPENSE_PRESETS.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setExpAmount(String(val));
                    }}
                    className="tanage-chrome tanage-tabular min-h-[34px] rounded-xl border border-border-glass bg-surface-subtle font-mono text-[12px] font-bold text-text-main"
                  >
                    {val / 1000}k
                  </button>
                ))}
              </div>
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
                      "tanage-chrome min-h-[36px] rounded-xl border px-3 text-[12px] font-bold",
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
                placeholder="Cơm trưa, cà phê, in tài liệu..."
                className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <ExpandableSection label="Chọn ngày khác (mặc định hôm nay)">
              <DateTimePickerRow
                dateKey={expDateKey}
                onDateKeyChange={setExpDateKey}
                dateLabel="Ngày chi"
                dateQuickChips={[
                  { label: "Hôm nay", dateKey: today },
                  { label: "Hôm qua", dateKey: addDaysToDateKey(today, -1) },
                ]}
              />
            </ExpandableSection>
          </div>
        )}

        {/* MODE 2: LỊCH TRÌNH */}
        {mode === "schedule" && (
          <div className="space-y-3.5">
            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Nội dung công việc *
              </label>
              <input
                type="text"
                value={schTitle}
                onChange={(e) => setSchTitle(e.target.value)}
                placeholder="Ví dụ: Ôn bài, đi thư viện, tập gym..."
                className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <DateTimePickerRow
              dateKey={schDateKey}
              onDateKeyChange={setSchDateKey}
              dateQuickChips={buildDefaultDateChips(today)}
              timeHm={schStartHm}
              onTimeHmChange={(next) => {
                setSchStartHm(next);
                setSchEndHm(formatMinutesToHm(parseHmToMinutes(next) + 60));
              }}
              endTimeHm={schEndHm}
              onEndTimeHmChange={setSchEndHm}
              timeQuickChips={["07:30", "09:00", "14:00", "19:00", "21:00"]}
            />

            <ExpandableSection label="Chi tiết thêm (Phân loại & Ghi chú)">
              <div className="grid grid-cols-4 gap-1.5">
                {SCHEDULE_CATEGORIES.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setSchCategory(c.value)}
                    className={cn(
                      "tanage-chrome min-h-[38px] rounded-xl border text-[12px] font-bold",
                      schCategory === c.value
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-solid text-text-main",
                    )}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <textarea
                rows={2}
                value={schNote}
                onChange={(e) => setSchNote(e.target.value)}
                placeholder="Ghi chú thêm..."
                className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2 text-base text-text-main"
              />
            </ExpandableSection>
          </div>
        )}

        {/* MODE 3: HỌC VỤ (DEADLINE / THI) */}
        {mode === "academic" && (
          <div className="space-y-3.5">
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { value: "assignment", label: "Bài tập / Deadline" },
                  { value: "exam", label: "Kỳ thi" },
                ] as const
              ).map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setAcKind(item.value)}
                  className={cn(
                    "tanage-chrome min-h-[42px] rounded-2xl border text-[13px] font-bold",
                    acKind === item.value
                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                      : "border-border-glass bg-surface-subtle text-text-main",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] font-semibold text-text-main">
                Tên bài tập / Kỳ thi *
              </label>
              <input
                type="text"
                value={acTitle}
                onChange={(e) => setAcTitle(e.target.value)}
                placeholder="Ví dụ: Nộp báo cáo đồ án, Thi cuối kỳ..."
                className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
            </div>

            <DateTimePickerRow
              dateKey={acDateKey}
              onDateKeyChange={setAcDateKey}
              dateLabel={acKind === "exam" ? "Ngày thi" : "Hạn nộp"}
              dateQuickChips={buildDefaultDateChips(today)}
              timeHm={acTimeHm}
              onTimeHmChange={setAcTimeHm}
              timeLabel={acKind === "exam" ? "Giờ thi" : "Giờ nộp"}
              timeQuickChips={["07:30", "13:30", "17:00", "23:59"]}
            />

            <ExpandableSection label="Chi tiết thêm (Môn học & Mức ưu tiên)">
              {courses.length > 0 ? (
                <select
                  value={acCourseId}
                  onChange={(e) => setAcCourseId(e.target.value)}
                  className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 text-base text-text-main"
                >
                  {courses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} — {c.name}
                    </option>
                  ))}
                  <option value="">Môn khác</option>
                </select>
              ) : (
                <input
                  type="text"
                  value={acCustomCourse}
                  onChange={(e) => setAcCustomCourse(e.target.value)}
                  placeholder="Tên môn học"
                  className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3 text-base text-text-main"
                />
              )}

              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { value: "high", label: "Ưu tiên cao" },
                    { value: "medium", label: "Trung bình" },
                    { value: "low", label: "Thấp" },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => setAcPriority(p.value)}
                    className={cn(
                      "tanage-chrome min-h-[38px] rounded-xl border text-[12px] font-bold",
                      acPriority === p.value
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-solid text-text-main",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </ExpandableSection>
          </div>
        )}

        {/* MODE 4: CA DẠY */}
        {mode === "tutoring" && (
          <div className="space-y-3.5">
            {tutoringClasses.length === 0 ? (
              <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-4 text-center">
                <p className="text-[14px] font-bold text-text-main">
                  Chưa có lớp dạy thêm nào
                </p>
                <p className="mt-1 text-[13px] text-text-muted">
                  Tạo lớp dạy đầu tiên để xếp ca dạy và tính học phí tự động.
                </p>
                {onRequestCreateTutoringClass && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onRequestCreateTutoringClass();
                    }}
                    className="tanage-chrome mt-3 min-h-[42px] rounded-xl bg-primary px-4 text-[13px] font-bold text-primary-foreground"
                  >
                    Tạo lớp dạy ngay
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Clear Action Choice: Schedule New vs Quick Complete */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setTutAction("schedule")}
                    className={cn(
                      "tanage-chrome min-h-[42px] rounded-2xl border text-[13px] font-bold",
                      tutAction === "schedule"
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-subtle text-text-main",
                    )}
                  >
                    Xếp lịch ca mới
                  </button>
                  <button
                    type="button"
                    onClick={() => setTutAction("quick_complete")}
                    className={cn(
                      "tanage-chrome min-h-[42px] rounded-2xl border text-[13px] font-bold",
                      tutAction === "quick_complete"
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-subtle text-text-main",
                    )}
                  >
                    Chốt buổi vừa dạy
                  </button>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[13px] font-semibold text-text-main">
                    Chọn lớp *
                  </label>
                  <select
                    value={tutClassId}
                    onChange={(e) => setTutClassId(e.target.value)}
                    className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
                  >
                    {tutoringClasses.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.studentName} — {c.subject}
                      </option>
                    ))}
                  </select>
                </div>

                <DateTimePickerRow
                  dateKey={tutDateKey}
                  onDateKeyChange={setTutDateKey}
                  dateLabel="Ngày dạy"
                  dateQuickChips={buildDefaultDateChips(today)}
                  timeHm={tutStartHm}
                  onTimeHmChange={setTutStartHm}
                  timeLabel="Giờ dạy"
                  timeQuickChips={["17:30", "18:30", "19:00", "20:00"]}
                />

                <ExpandableSection label="Chi tiết thêm (Thời lượng, Hình thức, Chủ đề, Ghi chú)">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid grid-cols-3 gap-1">
                      {([60, 90, 120] as const).map((dur) => (
                        <button
                          key={dur}
                          type="button"
                          onClick={() => setTutDuration(dur)}
                          className={cn(
                            "tanage-chrome min-h-[38px] rounded-xl border text-[12px] font-bold",
                            tutDuration === dur
                              ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                              : "border-border-glass bg-surface-solid text-text-main",
                          )}
                        >
                          {dur}p
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {(["Offline", "Online"] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setTutMode(m)}
                          className={cn(
                            "tanage-chrome min-h-[38px] rounded-xl border text-[12px] font-bold",
                            tutMode === m
                              ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                              : "border-border-glass bg-surface-solid text-text-main",
                          )}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  </div>

                  <input
                    type="text"
                    value={tutTopic}
                    onChange={(e) => setTutTopic(e.target.value)}
                    placeholder="Chủ đề buổi dạy"
                    className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main"
                  />
                  <textarea
                    rows={2}
                    value={tutNote}
                    onChange={(e) => setTutNote(e.target.value)}
                    placeholder="Ghi chú buổi dạy..."
                    className="w-full rounded-2xl border border-border-glass bg-canvas px-3.5 py-2 text-base text-text-main"
                  />
                </ExpandableSection>
              </>
            )}
          </div>
        )}
      </div>
    </MobileBottomSheet>
  );
}
