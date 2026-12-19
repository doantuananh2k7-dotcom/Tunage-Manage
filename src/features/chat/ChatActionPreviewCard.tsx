import { useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  BookOpen,
  CalendarClock,
  Check,
  Code2,
  GraduationCap,
  Pencil,
  Plus,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import {
  CHAT_EXPENSE_CATEGORIES,
  CHAT_EXPENSE_CATEGORY_LABELS,
  CHAT_MAX_DEADLINE_SUBTASKS,
  CHAT_SNIPPET_TECH_TAGS,
  CHAT_TIME_BLOCK_CATEGORIES,
} from "../../../shared/contracts";
import type {
  ChatExpenseCategory,
  ChatProposedAction,
  ChatSsotContext,
  CodeTechTag,
  DayOfWeek,
  TimeBlockCategory,
} from "../../../shared/contracts";
import { cn } from "@/lib/cn";
import { formatDateKeyWithWeekdayVN, formatVnd } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import type { ChatActionDraft } from "./action-dedupe";
import { maskSensitiveAmount, maskSensitiveChatText } from "./privacy-mask";

/* ============================================================================
 * Tanage TA-Bot — Human-in-the-Loop Editable Action Preview Card
 * - Checkbox selection (suspected duplicates default to UNCHECKED)
 * - "Nghi trùng" warning badge + explanation when cross-check detects collision
 * - Direct inline editing of EVERY field across all 6 Tanage action types
 * - Remove unwanted proposal card cleanly
 * ========================================================================== */

export interface ChatActionPreviewCardProps {
  readonly draft: ChatActionDraft;
  readonly context: Pick<
    ChatSsotContext,
    "tutoringClassesAllowlist" | "coursesAllowlist"
  >;
  readonly privacyMode?: boolean;
  readonly onToggleSelect: (draftId: string) => void;
  readonly onUpdateAction: (
    draftId: string,
    nextAction: ChatProposedAction,
  ) => void;
  readonly onRemove: (draftId: string) => void;
}

const TIME_BLOCK_CATEGORY_LABELS: Readonly<Record<TimeBlockCategory, string>> =
  {
    study: "Học tập",
    code: "Code Lab",
    tutoring: "Dạy thêm",
    life: "Sinh hoạt",
  };

const DAY_OF_WEEK_LABELS: Readonly<Record<DayOfWeek, string>> = {
  1: "Thứ 2",
  2: "Thứ 3",
  3: "Thứ 4",
  4: "Thứ 5",
  5: "Thứ 6",
  6: "Thứ 7",
  7: "Chủ nhật",
};

const DAY_OF_WEEK_OPTIONS: readonly DayOfWeek[] = [1, 2, 3, 4, 5, 6, 7];

function getActionMeta(action: ChatProposedAction): {
  readonly label: string;
  readonly Icon: typeof CalendarClock;
  readonly badgeClass: string;
} {
  switch (action.type) {
    case "upsert_academic_course":
      return {
        label: action.courseId ? "Cập nhật TKB" : "Môn học TKB",
        Icon: BookOpen,
        badgeClass:
          "bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime",
      };
    case "delete_academic_course":
      return {
        label: "Xóa môn TKB",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "create_tutoring_class":
      return {
        label: "Lớp dạy thêm mới",
        Icon: GraduationCap,
        badgeClass: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300",
      };
    case "create_time_block":
      return {
        label: "Khung giờ mới",
        Icon: CalendarClock,
        badgeClass:
          "bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime",
      };
    case "log_expense":
      return {
        label: "Chi tiêu",
        Icon: Wallet,
        badgeClass: "bg-highlight-gold/18 text-highlight-gold",
      };
    case "schedule_tutoring_session":
      return {
        label:
          action.status === "makeup_pending" ? "Ca dạy bù" : "Ca dạy thêm",
        Icon: GraduationCap,
        badgeClass: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300",
      };
    case "reschedule_schedule_item":
      return {
        label: "Dời lịch",
        Icon: ArrowRightLeft,
        badgeClass: "bg-sky-500/15 text-sky-600 dark:text-sky-300",
      };
    case "create_academic_deadline":
      return {
        label: action.kind === "exam" ? "Lịch thi" : "Deadline học vụ",
        Icon: BookOpen,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "save_codelab_snippet":
      return {
        label: "Snippet Code Lab",
        Icon: Code2,
        badgeClass: "bg-violet-500/15 text-violet-600 dark:text-violet-300",
      };
  }
}

export function ChatActionPreviewCard({
  draft,
  context,
  privacyMode = false,
  onToggleSelect,
  onUpdateAction,
  onRemove,
}: ChatActionPreviewCardProps) {
  const [editing, setEditing] = useState(false);
  const [newSubtaskText, setNewSubtaskText] = useState("");
  const { action } = draft;
  const meta = getActionMeta(action);
  const Icon = meta.Icon;

  const classLabelById = new Map(
    context.tutoringClassesAllowlist.map((c) => [
      c.id,
      `${c.studentName} · ${c.subject}`,
    ]),
  );
  const courseLabelById = new Map(
    context.coursesAllowlist.map((c) => [c.id, c.name]),
  );

  const renderSummary = () => {
    switch (action.type) {
      case "create_time_block":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {maskSensitiveChatText(action.title, privacyMode)}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.dateKey)} ·{" "}
              {action.startTimeHm} ({action.durationMin}p) ·{" "}
              {TIME_BLOCK_CATEGORY_LABELS[action.category]}
            </p>
          </div>
        );

      case "log_expense":
        return (
          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-[13px] font-bold text-text-main">
                {maskSensitiveChatText(action.note, privacyMode)}
              </p>
              <span className="tanage-tabular shrink-0 font-mono text-[13px] font-extrabold text-highlight-gold">
                {maskSensitiveAmount(formatVnd(action.amount), privacyMode)}
              </span>
            </div>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {CHAT_EXPENSE_CATEGORY_LABELS[action.category]} ·{" "}
              {formatDateKeyWithWeekdayVN(action.dateKey)}
            </p>
          </div>
        );

      case "schedule_tutoring_session":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {classLabelById.get(action.classId) ?? action.classId}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.dateKey)} ·{" "}
              {action.startTimeHm} ({action.durationMin}p) · {action.mode}
            </p>
            {action.topic && (
              <p className="text-[11.5px] text-text-muted">
                Chủ đề: {action.topic}
              </p>
            )}
          </div>
        );

      case "reschedule_schedule_item":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              Dời{" "}
              {action.itemKind === "tutoring_session"
                ? "ca dạy thêm"
                : "khung giờ"}{" "}
              ({action.itemId})
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.fromDateKey)}{" "}
              {action.fromStartTimeHm} →{" "}
              <strong className="text-text-main">
                {formatDateKeyWithWeekdayVN(action.toDateKey)}{" "}
                {action.toStartTimeHm}
              </strong>
            </p>
          </div>
        );

      case "create_academic_deadline":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.title}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {courseLabelById.get(action.courseId) ?? action.courseId} · Hạn:{" "}
              {action.dueDateIso.slice(0, 16).replace("T", " ")}
            </p>
            {action.subtasks.length > 0 && (
              <ul className="mt-1 space-y-0.5 pl-3 text-[11px] text-text-muted list-disc">
                {action.subtasks.map((st, idx) => (
                  <li key={idx}>{st}</li>
                ))}
              </ul>
            )}
          </div>
        );

      case "save_codelab_snippet":
        return (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="rounded-md bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-bold text-primary dark:text-accent-lime">
                {action.techTag}
              </span>
              <p className="truncate text-[13px] font-bold text-text-main">
                {action.title}
              </p>
            </div>
            {action.solution && (
              <p className="line-clamp-2 text-[11.5px] text-text-muted">
                {action.solution}
              </p>
            )}
            {action.code.trim().length > 0 && (
              <pre className="max-h-20 overflow-x-auto rounded-xl bg-canvas p-2 font-mono text-[10.5px] text-text-main">
                {action.code}
              </pre>
            )}
          </div>
        );

      case "upsert_academic_course":
        return (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="rounded-md bg-surface-subtle px-1.5 py-0.5 font-mono text-[10.5px] font-extrabold text-primary dark:text-accent-lime">
                {action.code}
              </span>
              <p className="truncate text-[13px] font-bold text-text-main">
                {action.name}
              </p>
            </div>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {DAY_OF_WEEK_LABELS[action.dayOfWeek]} · {action.startTimeHm}–
              {action.endTimeHm}
              {action.periodLabel ? ` (${action.periodLabel})` : ""} ·{" "}
              {action.credits} TC
            </p>
            {(action.room || action.lecturer || action.bringNote) && (
              <p className="text-[11.5px] text-text-muted">
                {[
                  action.room ? `Phòng ${action.room}` : "",
                  action.lecturer ? `GV: ${action.lecturer}` : "",
                  action.bringNote || "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
        );

      case "delete_academic_course":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa môn: {action.courseName}
            </p>
            {action.reason && (
              <p className="text-[11.5px] text-text-muted">{action.reason}</p>
            )}
          </div>
        );

      case "create_tutoring_class":
        return (
          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-[13px] font-bold text-text-main">
                {action.studentName} · {action.subject}
              </p>
              <span className="tanage-tabular shrink-0 font-mono text-[12px] font-extrabold text-highlight-gold">
                {maskSensitiveAmount(
                  formatVnd(action.feePerSession),
                  privacyMode,
                )}
                /buổi
              </span>
            </div>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              Chu kỳ {action.cycleLength} buổi · {action.mode}
              {action.dayOfWeek && action.startTimeHm
                ? ` · ${DAY_OF_WEEK_LABELS[action.dayOfWeek]} ${action.startTimeHm} (${action.durationMin}p)`
                : ""}
            </p>
          </div>
        );
    }
  };

  const renderInlineEditor = () => {
    const inputCls =
      "w-full rounded-xl border border-border-glass bg-canvas px-2.5 py-1.5 text-[16px] leading-snug text-text-main focus:border-accent-lime focus:outline-none";

    switch (action.type) {
      case "create_time_block":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Tiêu đề khung giờ"
              value={action.title}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  title: e.target.value,
                })
              }
              className={inputCls}
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày"
                value={action.dateKey}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dateKey: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ bắt đầu"
                value={action.startTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={15}
                max={360}
                step={15}
                aria-label="Thời lượng (phút)"
                value={action.durationMin}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      durationMin: Math.max(15, Math.min(360, val)),
                    });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Nhóm khung giờ"
                value={action.category}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    category: e.target.value as TimeBlockCategory,
                  })
                }
                className={inputCls}
              >
                {CHAT_TIME_BLOCK_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {TIME_BLOCK_CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
            </div>
          </div>
        );

      case "log_expense":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Ghi chú chi tiêu"
              value={action.note}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  note: e.target.value,
                })
              }
              className={inputCls}
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={1000}
                step={1000}
                aria-label="Số tiền VNĐ"
                value={action.amount}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val) && val > 0) {
                    onUpdateAction(draft.draftId, { ...action, amount: val });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Danh mục chi tiêu"
                value={action.category}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    category: e.target.value as ChatExpenseCategory,
                  })
                }
                className={inputCls}
              >
                {CHAT_EXPENSE_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {CHAT_EXPENSE_CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
            </div>
            <input
              type="date"
              aria-label="Ngày chi tiêu"
              value={action.dateKey}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  dateKey: e.target.value,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "schedule_tutoring_session":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <select
              aria-label="Chọn lớp dạy thêm"
              value={action.classId}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  classId: e.target.value,
                })
              }
              className={inputCls}
            >
              {context.tutoringClassesAllowlist.map((cls) => (
                <option key={cls.id} value={cls.id}>
                  {cls.studentName} · {cls.subject}
                </option>
              ))}
            </select>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày dạy"
                value={action.dateKey}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dateKey: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ dạy"
                value={action.startTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              <input
                type="number"
                min={30}
                max={240}
                step={15}
                aria-label="Thời lượng dạy (phút)"
                value={action.durationMin}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      durationMin: Math.max(30, Math.min(240, val)),
                    });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Hình thức dạy"
                value={action.mode}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    mode: e.target.value === "Online" ? "Online" : "Offline",
                  })
                }
                className={inputCls}
              >
                <option value="Offline">Offline</option>
                <option value="Online">Online</option>
              </select>
              <select
                aria-label="Trạng thái ca dạy"
                value={action.status}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    status:
                      e.target.value === "makeup_pending"
                        ? "makeup_pending"
                        : "scheduled",
                  })
                }
                className={inputCls}
              >
                <option value="scheduled">Định kỳ</option>
                <option value="makeup_pending">Dạy bù</option>
              </select>
            </div>
            <input
              type="text"
              aria-label="Chủ đề buổi dạy"
              placeholder="Chủ đề buổi học..."
              value={action.topic ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  topic: e.target.value,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "reschedule_schedule_item":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <p className="text-[11px] font-semibold text-text-muted">
              Mốc đích mới (khác {action.fromDateKey} {action.fromStartTimeHm}):
            </p>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày đích"
                value={action.toDateKey}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    toDateKey: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ đích"
                value={action.toStartTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    toStartTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
          </div>
        );

      case "create_academic_deadline":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Môn học"
                value={action.courseId}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    courseId: e.target.value,
                  })
                }
                className={inputCls}
              >
                {context.coursesAllowlist.map((crs) => (
                  <option key={crs.id} value={crs.id}>
                    {crs.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Loại học vụ"
                value={action.kind}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    kind: e.target.value === "exam" ? "exam" : "assignment",
                  })
                }
                className={inputCls}
              >
                <option value="assignment">Bài tập / Đồ án</option>
                <option value="exam">Kỳ thi</option>
              </select>
            </div>
            <input
              type="text"
              aria-label="Tiêu đề deadline"
              value={action.title}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  title: e.target.value,
                })
              }
              className={inputCls}
            />
            <input
              type="date"
              aria-label="Ngày đến hạn"
              value={action.dueDateIso.slice(0, 10)}
              onChange={(e) => {
                const suffix = action.dueDateIso.slice(10) || "T23:59:00+07:00";
                onUpdateAction(draft.draftId, {
                  ...action,
                  dueDateIso: `${e.target.value}${suffix}`,
                });
              }}
              className={inputCls}
            />
            <div className="space-y-1">
              {action.subtasks.map((st, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={st}
                    onChange={(e) => {
                      const next = [...action.subtasks];
                      next[idx] = e.target.value;
                      onUpdateAction(draft.draftId, {
                        ...action,
                        subtasks: next,
                      });
                    }}
                    className={inputCls}
                  />
                  <button
                    type="button"
                    aria-label="Xóa bước con"
                    onClick={() =>
                      onUpdateAction(draft.draftId, {
                        ...action,
                        subtasks: action.subtasks.filter((_, i) => i !== idx),
                      })
                    }
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-text-muted hover:text-alert-coral"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              {action.subtasks.length < CHAT_MAX_DEADLINE_SUBTASKS && (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    placeholder="Thêm bước con..."
                    value={newSubtaskText}
                    onChange={(e) => setNewSubtaskText(e.target.value)}
                    className={inputCls}
                  />
                  <button
                    type="button"
                    aria-label="Thêm bước con"
                    onClick={() => {
                      const clean = newSubtaskText.trim();
                      if (!clean) return;
                      onUpdateAction(draft.draftId, {
                        ...action,
                        subtasks: [...action.subtasks, clean],
                      });
                      setNewSubtaskText("");
                    }}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        );

      case "save_codelab_snippet":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Ngôn ngữ / Tech tag"
                value={action.techTag}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    techTag: e.target.value as CodeTechTag,
                  })
                }
                className={inputCls}
              >
                {CHAT_SNIPPET_TECH_TAGS.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label="Tiêu đề snippet"
                value={action.title}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    title: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <input
              type="text"
              aria-label="Cách xử lý / ghi chú"
              placeholder="Cách xử lý..."
              value={action.solution}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  solution: e.target.value,
                })
              }
              className={inputCls}
            />
            <textarea
              rows={3}
              aria-label="Đoạn mã"
              value={action.code}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  code: e.target.value,
                })
              }
              className={cn(inputCls, "font-mono text-[14px]")}
            />
          </div>
        );

      case "upsert_academic_course":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-3 gap-2">
              <input
                type="text"
                aria-label="Mã học phần"
                placeholder="Mã môn"
                value={action.code}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    code: e.target.value,
                  })
                }
                className={cn(inputCls, "font-mono")}
              />
              <input
                type="text"
                aria-label="Tên môn học"
                placeholder="Tên môn học"
                value={action.name}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    name: e.target.value,
                  })
                }
                className={cn(inputCls, "col-span-2")}
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <select
                aria-label="Thứ trong tuần"
                value={action.dayOfWeek}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dayOfWeek: Number.parseInt(e.target.value, 10) as DayOfWeek,
                  })
                }
                className={inputCls}
              >
                {DAY_OF_WEEK_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {DAY_OF_WEEK_LABELS[d]}
                  </option>
                ))}
              </select>
              <input
                type="time"
                aria-label="Giờ bắt đầu"
                value={action.startTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ kết thúc"
                value={action.endTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    endTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                aria-label="Phòng học"
                placeholder="Phòng học (VD 302-G2)"
                value={action.room}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    room: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="text"
                aria-label="Giảng viên"
                placeholder="Giảng viên"
                value={action.lecturer}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    lecturer: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input
                type="text"
                aria-label="Tiết học"
                placeholder="Tiết 1–3"
                value={action.periodLabel}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    periodLabel: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="text"
                aria-label="Lớp / Ghi chú"
                placeholder="Lớp / Nhóm"
                value={action.bringNote}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    bringNote: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="number"
                min={1}
                max={20}
                aria-label="Số tín chỉ"
                value={action.credits}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      credits: Math.max(1, Math.min(20, val)),
                    });
                  }
                }}
                className={inputCls}
              />
            </div>
          </div>
        );

      case "delete_academic_course":
        return (
          <div className="mt-2 border-t border-border-glass/70 pt-2 text-[12px] text-text-muted">
            Xác nhận xóa môn <strong>{action.courseName}</strong> khỏi thời khóa
            biểu (có thể Hoàn tác sau khi lưu).
          </div>
        );

      case "create_tutoring_class":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                aria-label="Tên học sinh"
                placeholder="Tên học sinh"
                value={action.studentName}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    studentName: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="text"
                aria-label="Môn dạy"
                placeholder="Môn dạy"
                value={action.subject}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    subject: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input
                type="number"
                min={0}
                step={10000}
                aria-label="Học phí/buổi"
                value={action.feePerSession}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val) && val >= 0) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      feePerSession: val,
                    });
                  }
                }}
                className={inputCls}
              />
              <input
                type="number"
                min={1}
                max={60}
                aria-label="Chu kỳ buổi"
                value={action.cycleLength}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      cycleLength: Math.max(1, Math.min(60, val)),
                    });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Hình thức dạy"
                value={action.mode}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    mode: e.target.value === "Online" ? "Online" : "Offline",
                  })
                }
                className={inputCls}
              >
                <option value="Offline">Offline</option>
                <option value="Online">Online</option>
              </select>
            </div>
          </div>
        );
    }
  };

  return (
    <div
      data-draft-id={draft.draftId}
      data-suspected-duplicate={draft.suspectedDuplicate ? "true" : "false"}
      className={cn(
        "rounded-2xl border p-3 transition-colors",
        draft.saved
          ? "border-primary/40 bg-primary/8 dark:border-accent-lime/35 dark:bg-accent-lime/8"
          : draft.suspectedDuplicate
            ? "border-highlight-gold/55 bg-highlight-gold/10"
            : draft.selected
              ? "border-accent-lime/45 bg-surface-solid"
              : "border-border-glass bg-surface-solid/65 opacity-75",
      )}
    >
      {/* Top Bar: Checkbox + Type Badge + Duplicate Warning + Edit/Remove */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            role="checkbox"
            aria-checked={draft.selected}
            aria-label={draft.selected ? "Bỏ chọn mục này" : "Chọn mục này"}
            disabled={draft.saved}
            onClick={() => {
              haptics.tick();
              onToggleSelect(draft.draftId);
            }}
            className={cn(
              "tanage-chrome flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors",
              draft.saved
                ? "border-primary bg-primary text-primary-foreground dark:border-accent-lime dark:bg-accent-lime dark:text-accent-lime-foreground"
                : draft.selected
                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                  : "border-text-muted/45 bg-canvas",
            )}
          >
            {(draft.selected || draft.saved) && (
              <Check className="h-3.5 w-3.5 stroke-[3]" aria-hidden="true" />
            )}
          </button>

          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-extrabold",
              meta.badgeClass,
            )}
          >
            <Icon className="h-3 w-3" aria-hidden="true" />
            <span>{meta.label}</span>
          </span>

          {draft.suspectedDuplicate && !draft.saved && (
            <span className="inline-flex items-center gap-1 rounded-full bg-alert-coral/15 px-2 py-0.5 text-[10px] font-extrabold text-alert-coral">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              <span>Nghi trùng</span>
            </span>
          )}

          {draft.saved && (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent-lime/20 px-2 py-0.5 text-[10px] font-extrabold text-primary dark:text-accent-lime">
              <Check className="h-3 w-3" aria-hidden="true" />
              <span>Đã lưu</span>
            </span>
          )}
        </div>

        {!draft.saved && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setEditing((v) => !v);
              }}
              aria-label={editing ? "Xong chỉnh sửa" : "Chỉnh sửa thẻ nháp"}
              className="tanage-chrome flex h-7 w-7 items-center justify-center rounded-lg text-text-muted hover:bg-surface-subtle hover:text-text-main"
            >
              {editing ? (
                <Check className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
              ) : (
                <Pencil className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onRemove(draft.draftId);
              }}
              aria-label="Xóa thẻ nháp"
              className="tanage-chrome flex h-7 w-7 items-center justify-center rounded-lg text-text-muted hover:bg-alert-coral/15 hover:text-alert-coral"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Suspected Duplicate Reason Banner */}
      {draft.suspectedDuplicate && draft.duplicateReason && !draft.saved && (
        <p className="mt-1.5 rounded-xl bg-alert-coral/10 px-2.5 py-1.5 text-[11px] font-medium text-alert-coral">
          {maskSensitiveChatText(draft.duplicateReason, privacyMode)} (Đã tự bỏ
          chọn để tránh ghi đúp — bạn có thể tick lại nếu vẫn muốn lưu.)
        </p>
      )}

      {/* Main Summary */}
      <div className="mt-2">{renderSummary()}</div>

      {/* Inline Editor */}
      {editing && !draft.saved && renderInlineEditor()}
    </div>
  );
}
