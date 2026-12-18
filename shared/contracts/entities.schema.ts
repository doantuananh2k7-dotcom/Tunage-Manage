import { z } from "zod";
import {
  MediaAttachmentPatchSchema,
  MediaAttachmentRecordSchema,
} from "./media.schema";
import type { MediaAttachmentRecord } from "./media.schema";
import {
  CodeTechTagSchema,
  DateKeySchema,
  DayOfWeekSchema,
  DeadlineKindSchema,
  DeadlinePrioritySchema,
  DeadlineStatusSchema,
  EntityIdSchema,
  EpochMsSchema,
  FlashcardReviewBoxSchema,
  FlashcardStatusSchema,
  IsoDateTimeStringSchema,
  MonthKeySchema,
  NonNegativeIntSchema,
  NonNegativeMoneySchema,
  SafeHttpUrlSchema,
  ScoreTenSchema,
  SyncRecordMetaSchema,
  TimeBlockCategorySchema,
  TimeHmSchema,
  TutoringSessionModeSchema,
  TutoringSessionStatusSchema,
  UnderstandingLevelSchema,
} from "./primitives.schema";
import type { EntityTableName } from "./primitives.schema";

/* ============================================================================
 * Pillar 1: Routine (timeBlocks, expenses, dailyVitals)
 * ========================================================================== */

export const TimeBlockItemSchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  order: NonNegativeIntSchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(1).max(1440),
  title: z.string().trim().min(1, "Tiêu đề khung giờ không được rỗng").max(240),
  category: TimeBlockCategorySchema,
  completed: z.boolean(),
  note: z.string().max(1000).optional(),
});

export const TimeBlockRecordBaseSchema =
  TimeBlockItemSchema.extend(SyncRecordMetaSchema.shape);
export const TimeBlockRecordSchema = TimeBlockRecordBaseSchema;
export const TimeBlockPatchSchema = TimeBlockRecordBaseSchema.partial();

export const ExpenseItemSchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  monthKey: MonthKeySchema,
  amount: NonNegativeMoneySchema,
  category: z.string().trim().min(1, "Danh mục chi tiêu không được rỗng").max(80),
  note: z.string().max(400),
  createdAt: EpochMsSchema,
});

export const ExpenseRecordBaseSchema =
  ExpenseItemSchema.extend(SyncRecordMetaSchema.shape);
export const ExpenseRecordSchema = ExpenseRecordBaseSchema;
export const ExpensePatchSchema = ExpenseRecordBaseSchema.partial();

export const DailyVitalsSchema = z.object({
  dateKey: DateKeySchema,
  waterMl: z.number().int().min(0).max(10_000),
  sleepHours: z.number().min(0).max(24),
  workoutDone: z.boolean(),
  focusMinutes: z.number().int().min(0).max(10_000),
  streakDays: z.number().int().min(0).max(36_500),
  dailyBudget: NonNegativeMoneySchema,
  monthlyBudget: NonNegativeMoneySchema,
});

export function normalizeDailyVitalsId(
  id: string | null | undefined,
  dateKey: string,
): string {
  const trimmed = typeof id === "string" ? id.trim() : "";
  if (trimmed === dateKey || trimmed === `vitals:${dateKey}`) {
    return trimmed;
  }
  return `vitals:${dateKey}`;
}

export const DailyVitalsRecordBaseSchema =
  DailyVitalsSchema.extend(SyncRecordMetaSchema.shape);
export const DailyVitalsRecordSchema = DailyVitalsRecordBaseSchema.refine(
  (record) =>
    record.id === record.dateKey || record.id === `vitals:${record.dateKey}`,
  {
    message:
      'dailyVitals yêu cầu id trùng với dateKey hoặc dạng chuẩn "vitals:" + dateKey',
    path: ["id"],
  },
);
export const DailyVitalsPatchSchema = DailyVitalsRecordBaseSchema.partial();

/* ============================================================================
 * Pillar 2: Academics (courses, deadlines, gradeSimPresets)
 * ========================================================================== */

export const CourseScheduleItemSchema = z.object({
  id: EntityIdSchema,
  code: z.string().trim().min(1, "Mã học phần không được rỗng").max(32),
  name: z.string().trim().min(1, "Tên học phần không được rỗng").max(200),
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  periodLabel: z.string().max(60),
  room: z.string().max(80),
  lecturer: z.string().max(120),
  bringNote: z.string().max(500),
  credits: z.number().int().min(1).max(20),
  syllabusNote: z.string().max(2000),
  attendedCount: NonNegativeIntSchema,
  lastCheckInDateKey: DateKeySchema.nullable(),
  absentCount: NonNegativeIntSchema,
  maxAllowedAbsences: z.number().int().min(1).max(50),
});

export const CourseScheduleRecordBaseSchema =
  CourseScheduleItemSchema.extend(SyncRecordMetaSchema.shape);
export const CourseScheduleRecordSchema = CourseScheduleRecordBaseSchema;
export const CourseSchedulePatchSchema = CourseScheduleRecordBaseSchema.partial();

export const AcademicSubtaskSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1, "Tên đầu việc con không được rỗng").max(240),
  done: z.boolean(),
});

export const AcademicDeadlineItemSchema = z.object({
  id: EntityIdSchema,
  kind: DeadlineKindSchema,
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1, "Tiêu đề deadline không được rỗng").max(240),
  dueDate: IsoDateTimeStringSchema,
  priority: DeadlinePrioritySchema,
  status: DeadlineStatusSchema,
  subtasks: z.array(AcademicSubtaskSchema).max(100).readonly(),
});

export const AcademicDeadlineRecordBaseSchema =
  AcademicDeadlineItemSchema.extend(SyncRecordMetaSchema.shape);
export const AcademicDeadlineRecordSchema = AcademicDeadlineRecordBaseSchema;
export const AcademicDeadlinePatchSchema =
  AcademicDeadlineRecordBaseSchema.partial();

export const GradeSimPresetSchema = z.object({
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  credits: z.number().int().min(1).max(20),
  weightAttendance: z.number().int().min(0).max(90),
  weightMidterm: z.number().int().min(0).max(90),
  weightFinal: z.number().int().min(10).max(100),
  scoreAttendance: ScoreTenSchema,
  scoreMidterm: ScoreTenSchema,
  scoreFinalMock: ScoreTenSchema,
});

export const GradeSimPresetRecordBaseSchema =
  GradeSimPresetSchema.extend(SyncRecordMetaSchema.shape);
export const GradeSimPresetRecordSchema = GradeSimPresetRecordBaseSchema.refine(
  (record) =>
    record.weightAttendance + record.weightMidterm + record.weightFinal === 100,
  {
    message: "Tổng trọng số điểm (CC + GK + CK) phải bằng 100%",
    path: ["weightFinal"],
  },
);
export const GradeSimPresetPatchSchema = GradeSimPresetRecordBaseSchema.partial();

/* ============================================================================
 * Pillar 3: Code Lab (flashcards, snippets, skillTracks, readingLinks)
 * ========================================================================== */

export const FlashcardItemSchema = z.object({
  id: EntityIdSchema,
  category: z.string().trim().min(1).max(80),
  frontQuestion: z.string().trim().min(1).max(2000),
  backAnswer: z.string().max(4000),
  codeSnippet: z.string().max(8000),
  status: FlashcardStatusSchema,
  reviewBox: FlashcardReviewBoxSchema,
  nextReviewAt: EpochMsSchema,
});

export const FlashcardRecordBaseSchema =
  FlashcardItemSchema.extend(SyncRecordMetaSchema.shape);
export const FlashcardRecordSchema = FlashcardRecordBaseSchema;
export const FlashcardPatchSchema = FlashcardRecordBaseSchema.partial();

export const SnippetBugItemSchema = z.object({
  id: EntityIdSchema,
  techTag: CodeTechTagSchema,
  title: z.string().trim().min(1, "Tiêu đề snippet không được rỗng").max(240),
  resolution: z.string().max(4000),
  code: z.string().max(20_000),
  starred: z.boolean(),
  createdAt: EpochMsSchema,
});

export const SnippetBugRecordBaseSchema =
  SnippetBugItemSchema.extend(SyncRecordMetaSchema.shape);
export const SnippetBugRecordSchema = SnippetBugRecordBaseSchema;
export const SnippetBugPatchSchema = SnippetBugRecordBaseSchema.partial();

export const SkillTrackItemSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(100),
  doneUnits: NonNegativeIntSchema,
  totalUnits: z.number().int().min(1).max(10_000),
});

export const SkillTrackRecordBaseSchema =
  SkillTrackItemSchema.extend(SyncRecordMetaSchema.shape);
export const SkillTrackRecordSchema = SkillTrackRecordBaseSchema;
export const SkillTrackPatchSchema = SkillTrackRecordBaseSchema.partial();

export const ReadingLinkItemSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(240),
  source: z.string().trim().min(1).max(120),
  url: SafeHttpUrlSchema,
  read: z.boolean(),
  createdAt: EpochMsSchema,
});

export const ReadingLinkRecordBaseSchema =
  ReadingLinkItemSchema.extend(SyncRecordMetaSchema.shape);
export const ReadingLinkRecordSchema = ReadingLinkRecordBaseSchema;
export const ReadingLinkPatchSchema = ReadingLinkRecordBaseSchema.partial();

/* ============================================================================
 * Pillar 4: Tutoring (tutoringClasses, tutoringSessions)
 * ========================================================================== */

export const TuitionPaymentRecordSchema = z.object({
  id: EntityIdSchema,
  paidAt: EpochMsSchema,
  monthKey: MonthKeySchema,
  amount: NonNegativeMoneySchema,
  sessionsCovered: NonNegativeIntSchema,
  cycleEpoch: NonNegativeIntSchema,
  note: z.string().max(500),
});

export const LessonLogEntrySchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  topic: z.string().trim().min(1).max(240),
  understanding: UnderstandingLevelSchema,
  homework: z.string().max(1000),
  createdAt: EpochMsSchema,
});

export const TutoringRecurringSlotSchema = z.object({
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(480),
  mode: TutoringSessionModeSchema,
});

export const TutoringClassItemSchema = z.object({
  id: EntityIdSchema,
  studentName: z.string().trim().min(1, "Tên học viên không được rỗng").max(120),
  subject: z.string().trim().min(1, "Môn học không được rỗng").max(160),
  phone: z.string().max(40),
  feePerSession: NonNegativeMoneySchema,
  cycleLength: z.number().int().min(1).max(60),
  taughtInCycle: NonNegativeIntSchema,
  unpaidAmount: NonNegativeMoneySchema,
  collectedByMonth: z.record(MonthKeySchema, NonNegativeMoneySchema),
  cycleEpoch: NonNegativeIntSchema,
  paymentHistory: z.array(TuitionPaymentRecordSchema).max(500).readonly(),
  lessonLogs: z.array(LessonLogEntrySchema).max(500).readonly(),
  understanding: UnderstandingLevelSchema,
  nextHomework: z.string().max(1000),
  recurringSlots: z
    .array(TutoringRecurringSlotSchema)
    .max(14)
    .readonly()
    .optional(),
});

export const TutoringClassRecordBaseSchema =
  TutoringClassItemSchema.extend(SyncRecordMetaSchema.shape);
export const TutoringClassRecordSchema = TutoringClassRecordBaseSchema;
export const TutoringClassPatchSchema = TutoringClassRecordBaseSchema.partial();

export const TutoringSessionItemSchema = z.object({
  id: EntityIdSchema,
  classId: EntityIdSchema,
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(480),
  mode: TutoringSessionModeSchema,
  status: TutoringSessionStatusSchema,
  makeupDateTimeLabel: z.string().max(120).nullable(),
  rescheduledFromDateKey: DateKeySchema.nullable(),
  topic: z.string().trim().min(1).max(240),
  sessionNote: z.string().max(2000),
});

export const TutoringSessionRecordBaseSchema =
  TutoringSessionItemSchema.extend(SyncRecordMetaSchema.shape);
export const TutoringSessionRecordSchema = TutoringSessionRecordBaseSchema;
export const TutoringSessionPatchSchema =
  TutoringSessionRecordBaseSchema.partial();

/* ============================================================================
 * 13-Table Schema Registry, Discriminated Union & Domain Record Map
 * ========================================================================== */

export const ENTITY_RECORD_SCHEMAS = {
  timeBlocks: TimeBlockRecordSchema,
  expenses: ExpenseRecordSchema,
  dailyVitals: DailyVitalsRecordSchema,
  courses: CourseScheduleRecordSchema,
  deadlines: AcademicDeadlineRecordSchema,
  gradeSimPresets: GradeSimPresetRecordSchema,
  flashcards: FlashcardRecordSchema,
  snippets: SnippetBugRecordSchema,
  skillTracks: SkillTrackRecordSchema,
  readingLinks: ReadingLinkRecordSchema,
  tutoringClasses: TutoringClassRecordSchema,
  tutoringSessions: TutoringSessionRecordSchema,
  mediaAttachments: MediaAttachmentRecordSchema,
} as const;

export const ENTITY_PATCH_SCHEMAS = {
  timeBlocks: TimeBlockPatchSchema,
  expenses: ExpensePatchSchema,
  dailyVitals: DailyVitalsPatchSchema,
  courses: CourseSchedulePatchSchema,
  deadlines: AcademicDeadlinePatchSchema,
  gradeSimPresets: GradeSimPresetPatchSchema,
  flashcards: FlashcardPatchSchema,
  snippets: SnippetBugPatchSchema,
  skillTracks: SkillTrackPatchSchema,
  readingLinks: ReadingLinkPatchSchema,
  tutoringClasses: TutoringClassPatchSchema,
  tutoringSessions: TutoringSessionPatchSchema,
  mediaAttachments: MediaAttachmentPatchSchema,
} as const;

export const DiscriminatedEntityRecordSchema = z.discriminatedUnion(
  "entityTable",
  [
    z.object({
      entityTable: z.literal("timeBlocks"),
      record: TimeBlockRecordSchema,
    }),
    z.object({
      entityTable: z.literal("expenses"),
      record: ExpenseRecordSchema,
    }),
    z.object({
      entityTable: z.literal("dailyVitals"),
      record: DailyVitalsRecordSchema,
    }),
    z.object({
      entityTable: z.literal("courses"),
      record: CourseScheduleRecordSchema,
    }),
    z.object({
      entityTable: z.literal("deadlines"),
      record: AcademicDeadlineRecordSchema,
    }),
    z.object({
      entityTable: z.literal("gradeSimPresets"),
      record: GradeSimPresetRecordSchema,
    }),
    z.object({
      entityTable: z.literal("flashcards"),
      record: FlashcardRecordSchema,
    }),
    z.object({
      entityTable: z.literal("snippets"),
      record: SnippetBugRecordSchema,
    }),
    z.object({
      entityTable: z.literal("skillTracks"),
      record: SkillTrackRecordSchema,
    }),
    z.object({
      entityTable: z.literal("readingLinks"),
      record: ReadingLinkRecordSchema,
    }),
    z.object({
      entityTable: z.literal("tutoringClasses"),
      record: TutoringClassRecordSchema,
    }),
    z.object({
      entityTable: z.literal("tutoringSessions"),
      record: TutoringSessionRecordSchema,
    }),
    z.object({
      entityTable: z.literal("mediaAttachments"),
      record: MediaAttachmentRecordSchema,
    }),
  ],
);

export const ValidatedEntityRecordSchema = z.union([
  TimeBlockRecordSchema,
  ExpenseRecordSchema,
  DailyVitalsRecordSchema,
  CourseScheduleRecordSchema,
  AcademicDeadlineRecordSchema,
  GradeSimPresetRecordSchema,
  FlashcardRecordSchema,
  SnippetBugRecordSchema,
  SkillTrackRecordSchema,
  ReadingLinkRecordSchema,
  TutoringClassRecordSchema,
  TutoringSessionRecordSchema,
  MediaAttachmentRecordSchema,
]);

export function parseEntityRecordForTable<K extends EntityTableName>(
  table: K,
  value: unknown,
) {
  return ENTITY_RECORD_SCHEMAS[table].safeParse(value);
}

export function parseEntityPatchForTable<K extends EntityTableName>(
  table: K,
  value: unknown,
) {
  return ENTITY_PATCH_SCHEMAS[table].safeParse(value);
}

/* ============================================================================
 * Exported Entity & Record Types (Single Source of Truth)
 * ========================================================================== */

export type TimeBlockItem = Readonly<z.infer<typeof TimeBlockItemSchema>>;
export type ExpenseItem = Readonly<z.infer<typeof ExpenseItemSchema>>;
export type DailyVitals = Readonly<z.infer<typeof DailyVitalsSchema>>;
export type CourseScheduleItem = Readonly<
  z.infer<typeof CourseScheduleItemSchema>
>;
export type AcademicSubtask = Readonly<z.infer<typeof AcademicSubtaskSchema>>;
export type AcademicDeadlineItem = Readonly<
  z.infer<typeof AcademicDeadlineItemSchema>
>;
export type GradeSimPreset = Readonly<z.infer<typeof GradeSimPresetSchema>>;
export type FlashcardItem = Readonly<z.infer<typeof FlashcardItemSchema>>;
export type SnippetBugItem = Readonly<z.infer<typeof SnippetBugItemSchema>>;
export type SkillTrackItem = Readonly<z.infer<typeof SkillTrackItemSchema>>;
export type ReadingLinkItem = Readonly<z.infer<typeof ReadingLinkItemSchema>>;
export type TuitionPaymentRecord = Readonly<
  z.infer<typeof TuitionPaymentRecordSchema>
>;
export type LessonLogEntry = Readonly<z.infer<typeof LessonLogEntrySchema>>;
export type TutoringRecurringSlot = Readonly<
  z.infer<typeof TutoringRecurringSlotSchema>
>;
export type TutoringClassItem = Readonly<
  z.infer<typeof TutoringClassItemSchema>
>;
export type TutoringSessionItem = Readonly<
  z.infer<typeof TutoringSessionItemSchema>
>;

export type TimeBlockRecord = Readonly<z.infer<typeof TimeBlockRecordSchema>>;
export type ExpenseRecord = Readonly<z.infer<typeof ExpenseRecordSchema>>;
export type DailyVitalsRecord = Readonly<
  z.infer<typeof DailyVitalsRecordSchema>
>;
export type CourseScheduleRecord = Readonly<
  z.infer<typeof CourseScheduleRecordSchema>
>;
export type AcademicDeadlineRecord = Readonly<
  z.infer<typeof AcademicDeadlineRecordSchema>
>;
export type GradeSimPresetRecord = Readonly<
  z.infer<typeof GradeSimPresetRecordSchema>
>;
export type FlashcardRecord = Readonly<z.infer<typeof FlashcardRecordSchema>>;
export type SnippetBugRecord = Readonly<z.infer<typeof SnippetBugRecordSchema>>;
export type SkillTrackRecord = Readonly<z.infer<typeof SkillTrackRecordSchema>>;
export type ReadingLinkRecord = Readonly<
  z.infer<typeof ReadingLinkRecordSchema>
>;
export type TutoringClassRecord = Readonly<
  z.infer<typeof TutoringClassRecordSchema>
>;
export type TutoringSessionRecord = Readonly<
  z.infer<typeof TutoringSessionRecordSchema>
>;

export interface DomainTableRecordMap {
  readonly timeBlocks: TimeBlockRecord;
  readonly expenses: ExpenseRecord;
  readonly dailyVitals: DailyVitalsRecord;
  readonly courses: CourseScheduleRecord;
  readonly deadlines: AcademicDeadlineRecord;
  readonly gradeSimPresets: GradeSimPresetRecord;
  readonly flashcards: FlashcardRecord;
  readonly snippets: SnippetBugRecord;
  readonly skillTracks: SkillTrackRecord;
  readonly readingLinks: ReadingLinkRecord;
  readonly tutoringClasses: TutoringClassRecord;
  readonly tutoringSessions: TutoringSessionRecord;
  readonly mediaAttachments: MediaAttachmentRecord;
}

export type ValidatedEntityRecord = DomainTableRecordMap[EntityTableName];
export type DiscriminatedEntityRecord = z.infer<
  typeof DiscriminatedEntityRecordSchema
>;
