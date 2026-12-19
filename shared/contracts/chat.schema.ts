import { z } from "zod";
import {
  CODE_TECH_TAGS,
  CodeTechTagSchema,
  DateKeySchema,
  DayOfWeekSchema,
  DeadlineKindSchema,
  EntityIdSchema,
  IsoDateTimeStringSchema,
  MonthKeySchema,
  NonNegativeIntSchema,
  NonNegativeMoneySchema,
  PillarTabIdSchema,
  PomodoroStatusSchema,
  TimeBlockCategorySchema,
  TimeHmSchema,
  TutoringSessionModeSchema,
} from "./primitives.schema";

/* ============================================================================
 * Tanage TA-Bot — Multimodal AI Chat Shared Contracts (Pure TS + Zod)
 * ========================================================================== */

export const CHAT_HISTORY_MAX_MESSAGES = 12 as const;
export const CHAT_MESSAGE_MAX_CHARS = 8_000 as const;
export const CHAT_IMAGE_MAX_BASE64_CHARS = 1_500_000 as const;
export const CHAT_MAX_PROPOSED_ACTIONS = 25 as const;
export const CHAT_MAX_DEADLINE_SUBTASKS = 6 as const;
export const CHAT_MAX_FOLLOWUP_CHIPS = 4 as const;

export const CHAT_ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const ChatImageMimeTypeSchema = z.enum(CHAT_ALLOWED_IMAGE_MIME_TYPES);
export type ChatImageMimeType = z.infer<typeof ChatImageMimeTypeSchema>;

export const CHAT_MOODS = [
  "idle",
  "listening",
  "thinking",
  "happy",
  "alert",
] as const;

export const ChatMoodSchema = z.enum(CHAT_MOODS);
export type ChatMood = z.infer<typeof ChatMoodSchema>;

export const CHAT_TIME_BLOCK_CATEGORIES = [
  "study",
  "code",
  "tutoring",
  "life",
] as const;

export const CHAT_EXPENSE_CATEGORIES = [
  "food",
  "coffee",
  "transport",
  "study",
  "living",
] as const;

export const ChatExpenseCategorySchema = z.enum(CHAT_EXPENSE_CATEGORIES);
export type ChatExpenseCategory = z.infer<typeof ChatExpenseCategorySchema>;

export const CHAT_SNIPPET_TECH_TAGS = CODE_TECH_TAGS;

export const CHAT_EXPENSE_CATEGORY_TO_VI: Readonly<
  Record<ChatExpenseCategory, string>
> = {
  food: "Ăn uống",
  coffee: "Cà phê",
  transport: "Xăng/Xe",
  study: "Học tập",
  living: "Sinh hoạt",
};

export const CHAT_EXPENSE_CATEGORY_LABELS: Readonly<
  Record<ChatExpenseCategory, string>
> = CHAT_EXPENSE_CATEGORY_TO_VI;

export function normalizeExpenseCategoryToCanonical(
  raw: string,
): ChatExpenseCategory {
  const lower = raw.trim().toLowerCase();
  if (
    lower === "food" ||
    lower.includes("ăn") ||
    lower.includes("uống") ||
    lower.includes("cơm") ||
    lower.includes("phở") ||
    lower.includes("bún")
  ) {
    return "food";
  }
  if (
    lower === "coffee" ||
    lower.includes("cà phê") ||
    lower.includes("cafe") ||
    lower.includes("trà sữa") ||
    lower.includes("nước")
  ) {
    return "coffee";
  }
  if (
    lower === "transport" ||
    lower.includes("xăng") ||
    lower.includes("xe") ||
    lower.includes("grab") ||
    lower.includes("gửi xe") ||
    lower.includes("di chuyển")
  ) {
    return "transport";
  }
  if (
    lower === "study" ||
    lower.includes("học") ||
    lower.includes("sách") ||
    lower.includes("in ấn") ||
    lower.includes("tài liệu") ||
    lower.includes("khóa học")
  ) {
    return "study";
  }
  return "living";
}

/* ============================================================================
 * SSOT Context Payload Sent from Client to /api/chat
 * ========================================================================== */

export const ChatFreeSlotSchema = z.object({
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(1440),
});

export const ChatScheduleConflictItemSchema = z.object({
  kind: z.enum(["time_block", "course", "tutoring_session"]),
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(200),
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
});

export const ChatScheduleConflictSchema = z.object({
  dateKey: DateKeySchema,
  first: ChatScheduleConflictItemSchema,
  second: ChatScheduleConflictItemSchema,
  overlapMin: z.number().int().min(1).max(1440),
});

export const ChatTutoringClassAllowlistItemSchema = z.object({
  id: EntityIdSchema,
  studentName: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(160),
  feePerSession: NonNegativeMoneySchema,
  cycleLength: z.number().int().min(1).max(60),
  taughtInCycle: NonNegativeIntSchema,
  unpaidAmount: NonNegativeMoneySchema,
  mode: TutoringSessionModeSchema,
});

export const ChatCourseAllowlistItemSchema = z.object({
  id: EntityIdSchema,
  code: z.string().max(32).optional(),
  name: z.string().trim().min(1).max(200),
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  periodLabel: z.string().max(60).optional(),
  room: z.string().max(80),
  lecturer: z.string().max(120),
  credits: z.number().int().min(1).max(20).optional(),
  absentCount: NonNegativeIntSchema,
  maxAllowedAbsences: z.number().int().min(1).max(50),
});

export const ChatTimeBlockSummarySchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(1).max(1440),
  title: z.string().trim().min(1).max(240),
  category: TimeBlockCategorySchema,
  completed: z.boolean(),
});

export const ChatExpenseSummarySchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  amount: NonNegativeMoneySchema,
  category: z.string().trim().min(1).max(80),
  note: z.string().max(400),
});

export const ChatDailyVitalsSummarySchema = z.object({
  waterMl: z.number().int().min(0).max(10_000),
  sleepHours: z.number().min(0).max(24),
  workoutDone: z.boolean(),
  focusMinutes: z.number().int().min(0).max(10_000),
  streakDays: z.number().int().min(0).max(36_500),
  dailyBudget: NonNegativeMoneySchema,
  monthlyBudget: NonNegativeMoneySchema,
});

export const ChatPomodoroSummarySchema = z.object({
  status: PomodoroStatusSchema,
  label: z.string().max(160),
  remainingSec: z.number().int().min(0).max(86_400),
});

export const ChatDeadlineSummarySchema = z.object({
  id: EntityIdSchema,
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  kind: DeadlineKindSchema,
  title: z.string().trim().min(1).max(240),
  dueDateIso: IsoDateTimeStringSchema,
  status: z.enum(["pending", "completed"]),
  subtasksDone: NonNegativeIntSchema,
  subtasksTotal: NonNegativeIntSchema,
});

export const ChatGradePresetSummarySchema = z.object({
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  credits: z.number().int().min(1).max(20),
  weightAttendance: z.number().int().min(0).max(90),
  weightMidterm: z.number().int().min(0).max(90),
  weightFinal: z.number().int().min(10).max(100),
  scoreAttendance: z.number().min(0).max(10),
  scoreMidterm: z.number().min(0).max(10),
  scoreFinalMock: z.number().min(0).max(10),
});

export const ChatTutoringSessionSummarySchema = z.object({
  id: EntityIdSchema,
  classId: EntityIdSchema,
  studentName: z.string().trim().min(1).max(120),
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(480),
  mode: TutoringSessionModeSchema,
  status: z.enum(["scheduled", "makeup_pending", "completed"]),
  topic: z.string().max(240),
});

export const ChatFlashcardDueBucketSchema = z.object({
  category: z.string().trim().min(1).max(80),
  dueCount: NonNegativeIntSchema,
});

export const ChatSkillTrackSummarySchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(100),
  doneUnits: NonNegativeIntSchema,
  totalUnits: z.number().int().min(1).max(10_000),
});

export const ChatSnippetSummarySchema = z.object({
  id: EntityIdSchema,
  techTag: CodeTechTagSchema,
  title: z.string().trim().min(1).max(240),
});

export const ChatReadingLinkSummarySchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(240),
  source: z.string().trim().min(1).max(120),
  read: z.boolean(),
});

export const ChatSsotContextSchema = z.object({
  nowIso: IsoDateTimeStringSchema,
  timezone: z.string().trim().min(1).max(64).default("Asia/Ho_Chi_Minh"),
  todayDateKey: DateKeySchema,
  currentMonthKey: MonthKeySchema,
  activeTab: PillarTabIdSchema,
  minimalMode: z.boolean().optional(),

  // Allowlists (real DB IDs — zero hallucination)
  tutoringClassesAllowlist: z
    .array(ChatTutoringClassAllowlistItemSchema)
    .max(60)
    .default([]),
  coursesAllowlist: z.array(ChatCourseAllowlistItemSchema).max(60).default([]),
  timeBlockCategoriesAllowlist: z
    .array(TimeBlockCategorySchema)
    .max(8)
    .default([...CHAT_TIME_BLOCK_CATEGORIES]),
  expenseCategoriesAllowlist: z
    .array(ChatExpenseCategorySchema)
    .max(8)
    .default([...CHAT_EXPENSE_CATEGORIES]),
  snippetTechTagsAllowlist: z
    .array(CodeTechTagSchema)
    .max(10)
    .default([...CHAT_SNIPPET_TECH_TAGS]),

  // Pre-computed schedule intelligence (14d)
  freeSlots14d: z.array(ChatFreeSlotSchema).max(80).default([]),
  scheduleConflicts: z.array(ChatScheduleConflictSchema).max(40).default([]),

  // Pillar 1: Routine
  routine: z
    .object({
      timeBlocks7d: z.array(ChatTimeBlockSummarySchema).max(120).default([]),
      dailyVitals: ChatDailyVitalsSummarySchema.optional(),
      pomodoro: ChatPomodoroSummarySchema.optional(),
      todayExpenseTotal: NonNegativeMoneySchema.default(0),
      monthExpenseTotal: NonNegativeMoneySchema.default(0),
      recentExpenses20: z.array(ChatExpenseSummarySchema).max(20).default([]),
    })
    .optional(),

  // Pillar 2: Academics
  academics: z
    .object({
      absenceAlertCourseIds: z.array(EntityIdSchema).max(40).default([]),
      upcomingDeadlines: z.array(ChatDeadlineSummarySchema).max(40).default([]),
      gradeSimPresets: z.array(ChatGradePresetSummarySchema).max(30).default([]),
    })
    .optional(),

  // Pillar 3: Tutoring
  tutoring: z
    .object({
      sessions14d: z
        .array(ChatTutoringSessionSummarySchema)
        .max(120)
        .default([]),
      tuitionDueClassIds: z.array(EntityIdSchema).max(40).default([]),
      monthCollectedRevenue: NonNegativeMoneySchema.default(0),
      totalUnpaidTuition: NonNegativeMoneySchema.default(0),
    })
    .optional(),

  // Pillar 4: Code Lab
  codelab: z
    .object({
      dueFlashcardsByTopic: z
        .array(ChatFlashcardDueBucketSchema)
        .max(30)
        .default([]),
      totalDueFlashcards: NonNegativeIntSchema.default(0),
      skillTracks: z.array(ChatSkillTrackSummarySchema).max(30).default([]),
      recentSnippets15: z.array(ChatSnippetSummarySchema).max(15).default([]),
      recentReadingLinks15: z
        .array(ChatReadingLinkSummarySchema)
        .max(15)
        .default([]),
    })
    .optional(),
});

export type ChatSsotContext = z.infer<typeof ChatSsotContextSchema>;

/* ============================================================================
 * Proposed Actions (Human-in-the-Loop Drafts — 6 Action Types)
 * ========================================================================== */

export const CreateTimeBlockActionSchema = z.object({
  type: z.literal("create_time_block"),
  title: z.string().trim().min(1).max(240),
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(360),
  category: TimeBlockCategorySchema,
});

export const LogExpenseActionSchema = z.object({
  type: z.literal("log_expense"),
  amount: z.number().int().positive().max(500_000_000),
  category: ChatExpenseCategorySchema,
  note: z.string().trim().min(1).max(400),
  dateKey: DateKeySchema,
});

export const ScheduleTutoringSessionActionSchema = z.object({
  type: z.literal("schedule_tutoring_session"),
  classId: EntityIdSchema,
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(30).max(240),
  mode: TutoringSessionModeSchema,
  status: z.enum(["scheduled", "makeup_pending"]),
  topic: z.string().trim().max(240).optional(),
});

export const RescheduleScheduleItemActionSchema = z
  .object({
    type: z.literal("reschedule_schedule_item"),
    itemKind: z.enum(["time_block", "tutoring_session"]),
    itemId: EntityIdSchema,
    fromDateKey: DateKeySchema,
    fromStartTimeHm: TimeHmSchema,
    toDateKey: DateKeySchema,
    toStartTimeHm: TimeHmSchema,
  })
  .refine(
    (item) =>
      item.fromDateKey !== item.toDateKey ||
      item.fromStartTimeHm !== item.toStartTimeHm,
    {
      message: "Mốc thời gian nguồn và đích phải khác nhau.",
      path: ["toStartTimeHm"],
    },
  );

export const CreateAcademicDeadlineActionSchema = z.object({
  type: z.literal("create_academic_deadline"),
  courseId: EntityIdSchema,
  kind: DeadlineKindSchema,
  title: z.string().trim().min(1).max(240),
  dueDateIso: IsoDateTimeStringSchema,
  subtasks: z
    .array(z.string().trim().min(1).max(240))
    .max(CHAT_MAX_DEADLINE_SUBTASKS)
    .default([]),
});

export const SaveCodelabSnippetActionSchema = z.object({
  type: z.literal("save_codelab_snippet"),
  techTag: CodeTechTagSchema,
  title: z.string().trim().min(1).max(240),
  solution: z.string().trim().max(4000),
  code: z.string().max(20_000),
});

export const UpsertAcademicCourseActionSchema = z.object({
  type: z.literal("upsert_academic_course"),
  courseId: EntityIdSchema.optional(),
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(200),
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  periodLabel: z.string().trim().max(60).default(""),
  room: z.string().trim().max(80).default(""),
  lecturer: z.string().trim().max(120).default(""),
  bringNote: z.string().trim().max(500).default(""),
  credits: z.number().int().min(1).max(20).default(3),
  maxAllowedAbsences: z.number().int().min(1).max(50).default(3),
});

export const DeleteAcademicCourseActionSchema = z.object({
  type: z.literal("delete_academic_course"),
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  reason: z.string().trim().max(240).optional(),
});

export const CreateTutoringClassActionSchema = z.object({
  type: z.literal("create_tutoring_class"),
  studentName: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(160),
  feePerSession: NonNegativeMoneySchema,
  cycleLength: z.number().int().min(1).max(60).default(8),
  mode: TutoringSessionModeSchema.default("Offline"),
  dayOfWeek: DayOfWeekSchema.optional(),
  startTimeHm: TimeHmSchema.optional(),
  durationMin: z.number().int().min(30).max(240).default(90),
});

export const ChatProposedActionSchema = z.discriminatedUnion("type", [
  CreateTimeBlockActionSchema,
  LogExpenseActionSchema,
  ScheduleTutoringSessionActionSchema,
  RescheduleScheduleItemActionSchema,
  CreateAcademicDeadlineActionSchema,
  SaveCodelabSnippetActionSchema,
  UpsertAcademicCourseActionSchema,
  DeleteAcademicCourseActionSchema,
  CreateTutoringClassActionSchema,
]);

export type CreateTimeBlockAction = z.infer<typeof CreateTimeBlockActionSchema>;
export type LogExpenseAction = z.infer<typeof LogExpenseActionSchema>;
export type ScheduleTutoringSessionAction = z.infer<
  typeof ScheduleTutoringSessionActionSchema
>;
export type RescheduleScheduleItemAction = z.infer<
  typeof RescheduleScheduleItemActionSchema
>;
export type CreateAcademicDeadlineAction = z.infer<
  typeof CreateAcademicDeadlineActionSchema
>;
export type SaveCodelabSnippetAction = z.infer<
  typeof SaveCodelabSnippetActionSchema
>;
export type UpsertAcademicCourseAction = z.infer<
  typeof UpsertAcademicCourseActionSchema
>;
export type DeleteAcademicCourseAction = z.infer<
  typeof DeleteAcademicCourseActionSchema
>;
export type CreateTutoringClassAction = z.infer<
  typeof CreateTutoringClassActionSchema
>;
export type ChatProposedAction = z.infer<typeof ChatProposedActionSchema>;

/* ============================================================================
 * Chat HTTP Request & Response Contracts (`/api/chat`)
 * ========================================================================== */

export const ChatHistoryMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1).max(CHAT_MESSAGE_MAX_CHARS),
});

export const ChatImageAttachmentSchema = z.object({
  mimeType: ChatImageMimeTypeSchema,
  base64Data: z
    .string()
    .trim()
    .min(16, "Dữ liệu ảnh quá ngắn")
    .max(
      CHAT_IMAGE_MAX_BASE64_CHARS,
      "Ảnh đính kèm vượt quá giới hạn tối đa ~1.1MB (1.500.000 ký tự base64).",
    )
    .refine(
      (val) => /^[A-Za-z0-9+/=\s]+$/.test(val),
      "Dữ liệu ảnh base64 không hợp lệ.",
    ),
});

export type ChatImageAttachment = z.infer<typeof ChatImageAttachmentSchema>;

export const ChatPingRequestSchema = z.object({
  action: z.literal("ping"),
});

export const ChatTurnRequestSchema = z
  .object({
    action: z.literal("chat").optional(),
    message: z.string().max(CHAT_MESSAGE_MAX_CHARS).default(""),
    history: z
      .array(ChatHistoryMessageSchema)
      .max(CHAT_HISTORY_MAX_MESSAGES)
      .default([]),
    image: ChatImageAttachmentSchema.nullable().optional(),
    minimalMode: z.boolean().optional(),
    context: ChatSsotContextSchema,
  })
  .refine(
    (payload) => payload.message.trim().length > 0 || Boolean(payload.image),
    {
      message: "Cần nhập nội dung tin nhắn hoặc đính kèm ít nhất 1 ảnh.",
      path: ["message"],
    },
  );

export type ChatTurnRequest = z.infer<typeof ChatTurnRequestSchema>;

export const ChatPostBodySchema = z.union([
  ChatPingRequestSchema,
  ChatTurnRequestSchema,
]);

export const CHAT_PROVIDER_PING_CODES = [
  "OK",
  "INVALID_KEY_401",
  "RATE_LIMITED_429",
  "TIMEOUT",
  "UPSTREAM_5XX",
  "NETWORK_ERROR",
] as const;

export const ChatProviderPingCodeSchema = z.enum(CHAT_PROVIDER_PING_CODES);
export type ChatProviderPingCode = z.infer<typeof ChatProviderPingCodeSchema>;

export interface ChatProviderPingResult {
  readonly name: string;
  readonly type: "gemini" | "openai";
  readonly model: string;
  readonly supportsVision: boolean;
  readonly status: ChatProviderPingCode;
  readonly latencyMs: number;
}

export interface ChatStatusResponse {
  readonly ok: true;
  readonly aiConfigured: boolean;
  readonly authenticated: boolean;
  readonly providerCount: number;
  readonly primaryProvider: string | null;
}

export interface ChatPingResponse {
  readonly ok: true;
  readonly action: "ping";
  readonly providers: readonly ChatProviderPingResult[];
  readonly healthyCount: number;
}

export interface ChatAssistantOutput {
  readonly reply: string;
  readonly mood: ChatMood;
  readonly proposedActions: readonly ChatProposedAction[];
  readonly followUpChips: readonly string[];
}

export interface ChatTurnResponse extends ChatAssistantOutput {
  readonly ok: true;
  readonly providerUsed: string;
  readonly modelUsed: string;
  readonly latencyMs: number;
  readonly attemptsUsed: number;
}
