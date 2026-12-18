import type {
  AcademicDeadlineItem,
  AcademicSubtask,
  CourseScheduleItem,
  DailyVitals,
  ExpenseItem,
  FlashcardItem,
  GradeSimPreset,
  PomodoroStatus,
  ReadingLinkItem,
  SkillTrackItem,
  SnippetBugItem,
  TimeBlockItem,
  TutoringClassItem,
  TutoringSessionItem,
  TutoringSessionStatus,
} from "../../shared/contracts";

export { CODE_TECH_TAGS, EXPENSE_CATEGORIES } from "../../shared/contracts";

export type {
  AcademicDeadlineItem,
  AcademicSubtask,
  CodeTechTag,
  CourseScheduleItem,
  DailyVitals,
  DayOfWeek,
  ExpenseItem,
  FlashcardItem,
  FlashcardReviewBox,
  GradeSimPreset,
  LessonLogEntry,
  PillarTabId,
  PomodoroStatus,
  ReadingLinkItem,
  SkillTrackItem,
  SnippetBugItem,
  TimeBlockCategory,
  TimeBlockItem,
  TuitionPaymentRecord,
  TutoringClassItem,
  TutoringRecurringSlot,
  TutoringSessionItem,
  TutoringSessionMode,
  TutoringSessionStatus,
  UnderstandingLevel,
} from "../../shared/contracts";

/* ============================================================================
 * Client-Only UI, Pomodoro Runtime & Legacy v2 Migration Types
 * ========================================================================== */

export interface PomodoroState {
  readonly status: PomodoroStatus;
  readonly label: string;
  readonly durationSec: number;
  readonly endAtEpochMs: number | null;
  readonly pausedRemainingSec: number;
  readonly completedFocusMinutesToday: number;
  readonly completedDateKey: string;
}

export interface UISettings {
  readonly hapticsEnabled: boolean;
  readonly gpuSaverMode: boolean;
  readonly showSkeletonPreview: boolean;
  readonly pinSalt: string;
  readonly pinSha256Hex: string;
  readonly isDefaultDemoPin: boolean;
}

export type UndoOperation =
  | {
      readonly kind: "add_expense";
      readonly expenseId: string;
    }
  | {
      readonly kind: "delete_expense";
      readonly expense: ExpenseItem;
    }
  | {
      readonly kind: "add_time_block";
      readonly blockId: string;
    }
  | {
      readonly kind: "toggle_time_block";
      readonly blockId: string;
      readonly prevCompleted: boolean;
    }
  | {
      readonly kind: "reschedule_time_block";
      readonly blockId: string;
      readonly prevDateKey: string;
      readonly prevStartTimeHm: string;
      readonly prevOrder: number;
    }
  | {
      readonly kind: "update_water";
      readonly dateKey: string;
      readonly deltaMl: number;
    }
  | {
      readonly kind: "course_checkin";
      readonly courseId: string;
      readonly prevAttendedCount: number;
      readonly prevLastCheckInDateKey: string | null;
    }
  | {
      readonly kind: "course_absence";
      readonly courseId: string;
      readonly deltaAbsent: number;
      readonly prevLastCheckInDateKey: string | null;
    }
  | {
      readonly kind: "toggle_deadline_complete";
      readonly deadlineId: string;
      readonly prevStatus: "pending" | "completed";
      readonly prevSubtasks: readonly AcademicSubtask[];
    }
  | {
      readonly kind: "add_deadline";
      readonly deadlineId: string;
    }
  | {
      readonly kind: "increment_skill_unit";
      readonly trackId: string;
      readonly deltaUnits: number;
    }
  | {
      readonly kind: "toggle_reading_read";
      readonly linkId: string;
      readonly prevRead: boolean;
    }
  | {
      readonly kind: "add_snippet_bug";
      readonly snippetId: string;
    }
  | {
      readonly kind: "complete_tutoring_session";
      readonly sessionId: string;
      readonly classId: string;
      readonly createdAdHoc: boolean;
      readonly prevStatus: TutoringSessionStatus;
      readonly feeDelta: number;
    }
  | {
      readonly kind: "reschedule_tutoring_session";
      readonly sessionId: string;
      readonly prevDateKey: string;
      readonly prevStartTimeHm: string;
      readonly prevStatus: TutoringSessionStatus;
      readonly prevMakeupLabel: string | null;
      readonly prevRescheduledFromDateKey: string | null;
    }
  | {
      readonly kind: "collect_tuition";
      readonly classId: string;
      readonly paymentId: string;
      readonly monthKey: string;
      readonly paidAmount: number;
      readonly prevUnpaidAmount: number;
      readonly prevTaughtInCycle: number;
      readonly prevCycleEpoch: number;
    };

export interface UndoLedgerEntry {
  readonly txId: string;
  readonly createdAt: number;
  readonly label: string;
  readonly consumed: boolean;
  readonly expectedEpoch?: number;
  readonly op: UndoOperation;
}

export interface TanageStoreState {
  readonly version: 2;
  readonly timeBlocks: readonly TimeBlockItem[];
  readonly expenses: readonly ExpenseItem[];
  readonly vitalsByDate: Record<string, DailyVitals>;
  readonly pomodoro: PomodoroState;
  readonly courses: readonly CourseScheduleItem[];
  readonly deadlines: readonly AcademicDeadlineItem[];
  readonly gradePresets: readonly GradeSimPreset[];
  readonly flashcards: readonly FlashcardItem[];
  readonly snippets: readonly SnippetBugItem[];
  readonly skillTracks: readonly SkillTrackItem[];
  readonly readingLinks: readonly ReadingLinkItem[];
  readonly tutoringClasses: readonly TutoringClassItem[];
  readonly tutoringSessions: readonly TutoringSessionItem[];
  readonly settings: UISettings;
  readonly undoLedger: readonly UndoLedgerEntry[];
}

export type QuickCaptureMode = "expense" | "schedule" | "academic" | "tutoring";

export interface UndoResult {
  readonly ok: boolean;
  readonly message: string;
  readonly reason?: "not_found" | "already_consumed" | "epoch_mismatch";
}
