import { and, eq, inArray } from "drizzle-orm";
import {
  AcademicDeadlineRecordSchema,
  CourseScheduleRecordSchema,
  DailyVitalsRecordSchema,
  ExpenseRecordSchema,
  FlashcardRecordSchema,
  GradeSimPresetRecordSchema,
  MediaAttachmentRecordSchema,
  ReadingLinkRecordSchema,
  SkillTrackRecordSchema,
  SnippetBugRecordSchema,
  TimeBlockRecordSchema,
  TutoringClassRecordSchema,
  TutoringSessionRecordSchema,
  normalizeDailyVitalsId,
} from "../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  DailyVitalsRecord,
  DomainTableRecordMap,
  EntityTableName,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  MediaAttachmentRecord,
  MediaParentModule,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
} from "../../shared/contracts";
import {
  courses,
  dailyVitals,
  deadlines,
  expenses,
  flashcards,
  gradeSimPresets,
  mediaAttachments,
  readingLinks,
  skillTracks,
  snippets,
  timeBlocks,
  tutoringClasses,
  tutoringSessions,
} from "./schema";
import type { TanagePgDatabase } from "./schema";

/* ============================================================================
 * Parent Module <-> Entity Table Bidirectional Mapping (6 Personal Modules)
 * ========================================================================== */

export const PARENT_MODULE_BY_ENTITY_TABLE: Readonly<
  Partial<Record<EntityTableName, MediaParentModule>>
> = {
  tutoringClasses: "tutoring_class",
  tutoringSessions: "tutoring_session",
  courses: "academic_course",
  deadlines: "academic_deadline",
  expenses: "routine_expense",
  snippets: "codelab_snippet",
};

export const ENTITY_TABLE_BY_PARENT_MODULE: Readonly<
  Record<MediaParentModule, EntityTableName>
> = {
  tutoring_class: "tutoringClasses",
  tutoring_session: "tutoringSessions",
  academic_course: "courses",
  academic_deadline: "deadlines",
  routine_expense: "expenses",
  codelab_snippet: "snippets",
};

/* ============================================================================
 * Strictly-Typed 13-Table Codec Contract (Zero `any`, Query Builder Only)
 * ========================================================================== */

export interface DomainTableCodec<
  K extends EntityTableName,
  TRow = unknown,
  TDbWrite = unknown,
> {
  readonly entityTable: K;
  readonly allowSyncCreate: boolean;
  toDbRow(userId: string, entity: DomainTableRecordMap[K]): TDbWrite;
  fromDbRow(row: TRow): DomainTableRecordMap[K];
  selectById(
    db: TanagePgDatabase,
    userId: string,
    entityId: string,
  ): Promise<DomainTableRecordMap[K] | null>;
  listByIds(
    db: TanagePgDatabase,
    userId: string,
    entityIds: readonly string[],
  ): Promise<Map<string, DomainTableRecordMap[K]>>;
  listAllForUser(
    db: TanagePgDatabase,
    userId: string,
  ): Promise<DomainTableRecordMap[K][]>;
  upsertRow(
    db: TanagePgDatabase,
    userId: string,
    entity: DomainTableRecordMap[K],
  ): Promise<void>;
}

function dedupeIds(entityIds: readonly string[]): string[] {
  if (entityIds.length === 0) return [];
  return [...new Set(entityIds.filter((id) => id.length > 0))];
}

function indexById<T extends { readonly id: string }>(
  records: readonly T[],
): Map<string, T> {
  const map = new Map<string, T>();
  for (const record of records) {
    map.set(record.id, record);
  }
  return map;
}

/* ============================================================================
 * Individual Table Codecs (1:1 Alignment with shared/contracts/entities.schema)
 * ========================================================================== */

type TimeBlockRow = typeof timeBlocks.$inferSelect;
type TimeBlockInsert = typeof timeBlocks.$inferInsert;

const timeBlocksCodec: DomainTableCodec<
  "timeBlocks",
  TimeBlockRow,
  TimeBlockInsert
> = {
  entityTable: "timeBlocks",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      dateKey: entity.dateKey,
      order: entity.order,
      startTimeHm: entity.startTimeHm,
      durationMin: entity.durationMin,
      title: entity.title,
      category: entity.category,
      completed: entity.completed,
      note: entity.note ?? null,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): TimeBlockRecord {
    return TimeBlockRecordSchema.parse({
      id: row.id,
      dateKey: row.dateKey,
      order: row.order,
      startTimeHm: row.startTimeHm,
      durationMin: row.durationMin,
      title: row.title,
      category: row.category,
      completed: row.completed,
      ...(row.note !== null ? { note: row.note } : {}),
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(timeBlocks)
      .where(and(eq(timeBlocks.userId, userId), eq(timeBlocks.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(timeBlocks)
      .where(and(eq(timeBlocks.userId, userId), inArray(timeBlocks.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(timeBlocks)
      .where(eq(timeBlocks.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(timeBlocks)
      .values(row)
      .onConflictDoUpdate({
        target: [timeBlocks.userId, timeBlocks.id],
        set: {
          dateKey: row.dateKey,
          order: row.order,
          startTimeHm: row.startTimeHm,
          durationMin: row.durationMin,
          title: row.title,
          category: row.category,
          completed: row.completed,
          note: row.note,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type ExpenseRow = typeof expenses.$inferSelect;
type ExpenseInsert = typeof expenses.$inferInsert;

const expensesCodec: DomainTableCodec<"expenses", ExpenseRow, ExpenseInsert> = {
  entityTable: "expenses",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      dateKey: entity.dateKey,
      monthKey: entity.monthKey,
      amount: entity.amount,
      category: entity.category,
      note: entity.note,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): ExpenseRecord {
    return ExpenseRecordSchema.parse({
      id: row.id,
      dateKey: row.dateKey,
      monthKey: row.monthKey,
      amount: Number(row.amount),
      category: row.category,
      note: row.note,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(expenses)
      .where(and(eq(expenses.userId, userId), eq(expenses.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(expenses)
      .where(and(eq(expenses.userId, userId), inArray(expenses.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(expenses)
      .where(eq(expenses.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(expenses)
      .values(row)
      .onConflictDoUpdate({
        target: [expenses.userId, expenses.id],
        set: {
          dateKey: row.dateKey,
          monthKey: row.monthKey,
          amount: row.amount,
          category: row.category,
          note: row.note,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type DailyVitalsRow = typeof dailyVitals.$inferSelect;
type DailyVitalsInsert = typeof dailyVitals.$inferInsert;

const dailyVitalsCodec: DomainTableCodec<
  "dailyVitals",
  DailyVitalsRow,
  DailyVitalsInsert
> = {
  entityTable: "dailyVitals",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: normalizeDailyVitalsId(entity.id, entity.dateKey),
      dateKey: entity.dateKey,
      waterMl: entity.waterMl,
      sleepHours: entity.sleepHours,
      workoutDone: entity.workoutDone,
      focusMinutes: entity.focusMinutes,
      streakDays: entity.streakDays,
      dailyBudget: entity.dailyBudget,
      monthlyBudget: entity.monthlyBudget,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): DailyVitalsRecord {
    return DailyVitalsRecordSchema.parse({
      id: row.id,
      dateKey: row.dateKey,
      waterMl: row.waterMl,
      sleepHours: row.sleepHours,
      workoutDone: row.workoutDone,
      focusMinutes: row.focusMinutes,
      streakDays: row.streakDays,
      dailyBudget: Number(row.dailyBudget),
      monthlyBudget: Number(row.monthlyBudget),
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(dailyVitals)
      .where(and(eq(dailyVitals.userId, userId), eq(dailyVitals.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(dailyVitals)
      .where(
        and(eq(dailyVitals.userId, userId), inArray(dailyVitals.id, ids)),
      );
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(dailyVitals)
      .where(eq(dailyVitals.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(dailyVitals)
      .values(row)
      .onConflictDoUpdate({
        target: [dailyVitals.userId, dailyVitals.id],
        set: {
          dateKey: row.dateKey,
          waterMl: row.waterMl,
          sleepHours: row.sleepHours,
          workoutDone: row.workoutDone,
          focusMinutes: row.focusMinutes,
          streakDays: row.streakDays,
          dailyBudget: row.dailyBudget,
          monthlyBudget: row.monthlyBudget,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type CourseRow = typeof courses.$inferSelect;
type CourseInsert = typeof courses.$inferInsert;

const coursesCodec: DomainTableCodec<"courses", CourseRow, CourseInsert> = {
  entityTable: "courses",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      code: entity.code,
      name: entity.name,
      dayOfWeek: entity.dayOfWeek,
      startTimeHm: entity.startTimeHm,
      endTimeHm: entity.endTimeHm,
      periodLabel: entity.periodLabel,
      room: entity.room,
      lecturer: entity.lecturer,
      bringNote: entity.bringNote,
      credits: entity.credits,
      syllabusNote: entity.syllabusNote,
      attendedCount: entity.attendedCount,
      lastCheckInDateKey: entity.lastCheckInDateKey,
      absentCount: entity.absentCount,
      maxAllowedAbsences: entity.maxAllowedAbsences,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): CourseScheduleRecord {
    return CourseScheduleRecordSchema.parse({
      id: row.id,
      code: row.code,
      name: row.name,
      dayOfWeek: row.dayOfWeek,
      startTimeHm: row.startTimeHm,
      endTimeHm: row.endTimeHm,
      periodLabel: row.periodLabel,
      room: row.room,
      lecturer: row.lecturer,
      bringNote: row.bringNote,
      credits: row.credits,
      syllabusNote: row.syllabusNote,
      attendedCount: row.attendedCount,
      lastCheckInDateKey: row.lastCheckInDateKey,
      absentCount: row.absentCount,
      maxAllowedAbsences: row.maxAllowedAbsences,
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(courses)
      .where(and(eq(courses.userId, userId), eq(courses.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(courses)
      .where(and(eq(courses.userId, userId), inArray(courses.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(courses)
      .where(eq(courses.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(courses)
      .values(row)
      .onConflictDoUpdate({
        target: [courses.userId, courses.id],
        set: {
          code: row.code,
          name: row.name,
          dayOfWeek: row.dayOfWeek,
          startTimeHm: row.startTimeHm,
          endTimeHm: row.endTimeHm,
          periodLabel: row.periodLabel,
          room: row.room,
          lecturer: row.lecturer,
          bringNote: row.bringNote,
          credits: row.credits,
          syllabusNote: row.syllabusNote,
          attendedCount: row.attendedCount,
          lastCheckInDateKey: row.lastCheckInDateKey,
          absentCount: row.absentCount,
          maxAllowedAbsences: row.maxAllowedAbsences,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type DeadlineRow = typeof deadlines.$inferSelect;
type DeadlineInsert = typeof deadlines.$inferInsert;

const deadlinesCodec: DomainTableCodec<
  "deadlines",
  DeadlineRow,
  DeadlineInsert
> = {
  entityTable: "deadlines",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      kind: entity.kind,
      courseId: entity.courseId,
      courseName: entity.courseName,
      title: entity.title,
      dueDate: entity.dueDate,
      priority: entity.priority,
      status: entity.status,
      subtasks: [...entity.subtasks],
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): AcademicDeadlineRecord {
    return AcademicDeadlineRecordSchema.parse({
      id: row.id,
      kind: row.kind,
      courseId: row.courseId,
      courseName: row.courseName,
      title: row.title,
      dueDate: row.dueDate,
      priority: row.priority,
      status: row.status,
      subtasks: row.subtasks,
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(deadlines)
      .where(and(eq(deadlines.userId, userId), eq(deadlines.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(deadlines)
      .where(and(eq(deadlines.userId, userId), inArray(deadlines.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(deadlines)
      .where(eq(deadlines.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(deadlines)
      .values(row)
      .onConflictDoUpdate({
        target: [deadlines.userId, deadlines.id],
        set: {
          kind: row.kind,
          courseId: row.courseId,
          courseName: row.courseName,
          title: row.title,
          dueDate: row.dueDate,
          priority: row.priority,
          status: row.status,
          subtasks: row.subtasks,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type GradeSimPresetRow = typeof gradeSimPresets.$inferSelect;
type GradeSimPresetInsert = typeof gradeSimPresets.$inferInsert;

const gradeSimPresetsCodec: DomainTableCodec<
  "gradeSimPresets",
  GradeSimPresetRow,
  GradeSimPresetInsert
> = {
  entityTable: "gradeSimPresets",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      courseId: entity.courseId,
      courseName: entity.courseName,
      credits: entity.credits,
      weightAttendance: entity.weightAttendance,
      weightMidterm: entity.weightMidterm,
      weightFinal: entity.weightFinal,
      scoreAttendance: entity.scoreAttendance,
      scoreMidterm: entity.scoreMidterm,
      scoreFinalMock: entity.scoreFinalMock,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): GradeSimPresetRecord {
    return GradeSimPresetRecordSchema.parse({
      id: row.id,
      courseId: row.courseId,
      courseName: row.courseName,
      credits: row.credits,
      weightAttendance: row.weightAttendance,
      weightMidterm: row.weightMidterm,
      weightFinal: row.weightFinal,
      scoreAttendance: row.scoreAttendance,
      scoreMidterm: row.scoreMidterm,
      scoreFinalMock: row.scoreFinalMock,
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(gradeSimPresets)
      .where(
        and(
          eq(gradeSimPresets.userId, userId),
          eq(gradeSimPresets.id, entityId),
        ),
      )
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(gradeSimPresets)
      .where(
        and(
          eq(gradeSimPresets.userId, userId),
          inArray(gradeSimPresets.id, ids),
        ),
      );
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(gradeSimPresets)
      .where(eq(gradeSimPresets.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(gradeSimPresets)
      .values(row)
      .onConflictDoUpdate({
        target: [gradeSimPresets.userId, gradeSimPresets.id],
        set: {
          courseId: row.courseId,
          courseName: row.courseName,
          credits: row.credits,
          weightAttendance: row.weightAttendance,
          weightMidterm: row.weightMidterm,
          weightFinal: row.weightFinal,
          scoreAttendance: row.scoreAttendance,
          scoreMidterm: row.scoreMidterm,
          scoreFinalMock: row.scoreFinalMock,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type FlashcardRow = typeof flashcards.$inferSelect;
type FlashcardInsert = typeof flashcards.$inferInsert;

const flashcardsCodec: DomainTableCodec<
  "flashcards",
  FlashcardRow,
  FlashcardInsert
> = {
  entityTable: "flashcards",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      category: entity.category,
      frontQuestion: entity.frontQuestion,
      backAnswer: entity.backAnswer,
      codeSnippet: entity.codeSnippet,
      status: entity.status,
      reviewBox: entity.reviewBox,
      nextReviewAt: entity.nextReviewAt,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): FlashcardRecord {
    return FlashcardRecordSchema.parse({
      id: row.id,
      category: row.category,
      frontQuestion: row.frontQuestion,
      backAnswer: row.backAnswer,
      codeSnippet: row.codeSnippet,
      status: row.status,
      reviewBox: row.reviewBox,
      nextReviewAt: Number(row.nextReviewAt),
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(flashcards)
      .where(and(eq(flashcards.userId, userId), eq(flashcards.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(flashcards)
      .where(and(eq(flashcards.userId, userId), inArray(flashcards.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(flashcards)
      .where(eq(flashcards.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(flashcards)
      .values(row)
      .onConflictDoUpdate({
        target: [flashcards.userId, flashcards.id],
        set: {
          category: row.category,
          frontQuestion: row.frontQuestion,
          backAnswer: row.backAnswer,
          codeSnippet: row.codeSnippet,
          status: row.status,
          reviewBox: row.reviewBox,
          nextReviewAt: row.nextReviewAt,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type SnippetRow = typeof snippets.$inferSelect;
type SnippetInsert = typeof snippets.$inferInsert;

const snippetsCodec: DomainTableCodec<"snippets", SnippetRow, SnippetInsert> = {
  entityTable: "snippets",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      techTag: entity.techTag,
      title: entity.title,
      resolution: entity.resolution,
      code: entity.code,
      starred: entity.starred,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): SnippetBugRecord {
    return SnippetBugRecordSchema.parse({
      id: row.id,
      techTag: row.techTag,
      title: row.title,
      resolution: row.resolution,
      code: row.code,
      starred: row.starred,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(snippets)
      .where(and(eq(snippets.userId, userId), eq(snippets.id, entityId)))
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(snippets)
      .where(and(eq(snippets.userId, userId), inArray(snippets.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(snippets)
      .where(eq(snippets.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(snippets)
      .values(row)
      .onConflictDoUpdate({
        target: [snippets.userId, snippets.id],
        set: {
          techTag: row.techTag,
          title: row.title,
          resolution: row.resolution,
          code: row.code,
          starred: row.starred,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type SkillTrackRow = typeof skillTracks.$inferSelect;
type SkillTrackInsert = typeof skillTracks.$inferInsert;

const skillTracksCodec: DomainTableCodec<
  "skillTracks",
  SkillTrackRow,
  SkillTrackInsert
> = {
  entityTable: "skillTracks",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      title: entity.title,
      category: entity.category,
      doneUnits: entity.doneUnits,
      totalUnits: entity.totalUnits,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): SkillTrackRecord {
    return SkillTrackRecordSchema.parse({
      id: row.id,
      title: row.title,
      category: row.category,
      doneUnits: row.doneUnits,
      totalUnits: row.totalUnits,
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(skillTracks)
      .where(
        and(eq(skillTracks.userId, userId), eq(skillTracks.id, entityId)),
      )
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(skillTracks)
      .where(and(eq(skillTracks.userId, userId), inArray(skillTracks.id, ids)));
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(skillTracks)
      .where(eq(skillTracks.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(skillTracks)
      .values(row)
      .onConflictDoUpdate({
        target: [skillTracks.userId, skillTracks.id],
        set: {
          title: row.title,
          category: row.category,
          doneUnits: row.doneUnits,
          totalUnits: row.totalUnits,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type ReadingLinkRow = typeof readingLinks.$inferSelect;
type ReadingLinkInsert = typeof readingLinks.$inferInsert;

const readingLinksCodec: DomainTableCodec<
  "readingLinks",
  ReadingLinkRow,
  ReadingLinkInsert
> = {
  entityTable: "readingLinks",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      title: entity.title,
      source: entity.source,
      url: entity.url,
      read: entity.read,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): ReadingLinkRecord {
    return ReadingLinkRecordSchema.parse({
      id: row.id,
      title: row.title,
      source: row.source,
      url: row.url,
      read: row.read,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(readingLinks)
      .where(
        and(eq(readingLinks.userId, userId), eq(readingLinks.id, entityId)),
      )
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(readingLinks)
      .where(
        and(eq(readingLinks.userId, userId), inArray(readingLinks.id, ids)),
      );
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(readingLinks)
      .where(eq(readingLinks.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(readingLinks)
      .values(row)
      .onConflictDoUpdate({
        target: [readingLinks.userId, readingLinks.id],
        set: {
          title: row.title,
          source: row.source,
          url: row.url,
          read: row.read,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type TutoringClassRow = typeof tutoringClasses.$inferSelect;
type TutoringClassInsert = typeof tutoringClasses.$inferInsert;

const tutoringClassesCodec: DomainTableCodec<
  "tutoringClasses",
  TutoringClassRow,
  TutoringClassInsert
> = {
  entityTable: "tutoringClasses",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      studentName: entity.studentName,
      subject: entity.subject,
      phone: entity.phone,
      feePerSession: entity.feePerSession,
      cycleLength: entity.cycleLength,
      taughtInCycle: entity.taughtInCycle,
      unpaidAmount: entity.unpaidAmount,
      collectedByMonth: { ...entity.collectedByMonth },
      cycleEpoch: entity.cycleEpoch,
      paymentHistory: [...entity.paymentHistory],
      lessonLogs: [...entity.lessonLogs],
      understanding: entity.understanding,
      nextHomework: entity.nextHomework,
      recurringSlots: [...(entity.recurringSlots ?? [])],
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): TutoringClassRecord {
    return TutoringClassRecordSchema.parse({
      id: row.id,
      studentName: row.studentName,
      subject: row.subject,
      phone: row.phone,
      feePerSession: Number(row.feePerSession),
      cycleLength: row.cycleLength,
      taughtInCycle: row.taughtInCycle,
      unpaidAmount: Number(row.unpaidAmount),
      collectedByMonth: row.collectedByMonth,
      cycleEpoch: row.cycleEpoch,
      paymentHistory: row.paymentHistory,
      lessonLogs: row.lessonLogs,
      understanding: row.understanding,
      nextHomework: row.nextHomework,
      recurringSlots: row.recurringSlots ?? [],
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(tutoringClasses)
      .where(
        and(
          eq(tutoringClasses.userId, userId),
          eq(tutoringClasses.id, entityId),
        ),
      )
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(tutoringClasses)
      .where(
        and(
          eq(tutoringClasses.userId, userId),
          inArray(tutoringClasses.id, ids),
        ),
      );
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(tutoringClasses)
      .where(eq(tutoringClasses.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(tutoringClasses)
      .values(row)
      .onConflictDoUpdate({
        target: [tutoringClasses.userId, tutoringClasses.id],
        set: {
          studentName: row.studentName,
          subject: row.subject,
          phone: row.phone,
          feePerSession: row.feePerSession,
          cycleLength: row.cycleLength,
          taughtInCycle: row.taughtInCycle,
          unpaidAmount: row.unpaidAmount,
          collectedByMonth: row.collectedByMonth,
          cycleEpoch: row.cycleEpoch,
          paymentHistory: row.paymentHistory,
          lessonLogs: row.lessonLogs,
          understanding: row.understanding,
          nextHomework: row.nextHomework,
          recurringSlots: row.recurringSlots,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

type TutoringSessionRow = typeof tutoringSessions.$inferSelect;
type TutoringSessionInsert = typeof tutoringSessions.$inferInsert;

const tutoringSessionsCodec: DomainTableCodec<
  "tutoringSessions",
  TutoringSessionRow,
  TutoringSessionInsert
> = {
  entityTable: "tutoringSessions",
  allowSyncCreate: true,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      classId: entity.classId,
      dateKey: entity.dateKey,
      startTimeHm: entity.startTimeHm,
      durationMin: entity.durationMin,
      mode: entity.mode,
      status: entity.status,
      makeupDateTimeLabel: entity.makeupDateTimeLabel,
      rescheduledFromDateKey: entity.rescheduledFromDateKey,
      topic: entity.topic,
      sessionNote: entity.sessionNote,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow(row): TutoringSessionRecord {
    return TutoringSessionRecordSchema.parse({
      id: row.id,
      classId: row.classId,
      dateKey: row.dateKey,
      startTimeHm: row.startTimeHm,
      durationMin: row.durationMin,
      mode: row.mode,
      status: row.status,
      makeupDateTimeLabel: row.makeupDateTimeLabel,
      rescheduledFromDateKey: row.rescheduledFromDateKey,
      topic: row.topic,
      sessionNote: row.sessionNote,
      updatedAt: Number(row.updatedAt),
      syncStatus: "synced",
      deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
    });
  },
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(tutoringSessions)
      .where(
        and(
          eq(tutoringSessions.userId, userId),
          eq(tutoringSessions.id, entityId),
        ),
      )
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(tutoringSessions)
      .where(
        and(
          eq(tutoringSessions.userId, userId),
          inArray(tutoringSessions.id, ids),
        ),
      );
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(tutoringSessions)
      .where(eq(tutoringSessions.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const row = this.toDbRow(userId, entity);
    await db
      .insert(tutoringSessions)
      .values(row)
      .onConflictDoUpdate({
        target: [tutoringSessions.userId, tutoringSessions.id],
        set: {
          classId: row.classId,
          dateKey: row.dateKey,
          startTimeHm: row.startTimeHm,
          durationMin: row.durationMin,
          mode: row.mode,
          status: row.status,
          makeupDateTimeLabel: row.makeupDateTimeLabel,
          rescheduledFromDateKey: row.rescheduledFromDateKey,
          topic: row.topic,
          sessionNote: row.sessionNote,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        },
      });
  },
};

export type MediaAttachmentDbRow = typeof mediaAttachments.$inferSelect;
export interface MediaAttachmentSyncMutableColumns {
  readonly userId: string;
  readonly id: string;
  readonly caption: string | null;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

export function mediaAttachmentRowToRecord(
  row: MediaAttachmentDbRow,
): MediaAttachmentRecord {
  return MediaAttachmentRecordSchema.parse({
    id: row.id,
    parentModule: row.parentModule,
    parentEntityId: row.parentEntityId,
    originalFileName: row.originalFileName,
    mimeType: row.mimeType,
    byteSize: Number(row.byteSize),
    width: row.width,
    height: row.height,
    sha256Hex: row.sha256Hex,
    microThumbDataUrl: row.microThumbDataUrl,
    status: row.status,
    caption: row.caption,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    syncStatus: "synced",
    deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
  });
}

/**
 * Table #13 (`mediaAttachments`):
 * Sync `/push` is STRICTLY prohibited from creating media rows or mutating
 * server-verified columns (`status`, `byteSize`, `mimeType`, `sha256Hex`,
 * `originalFileName`, `objectKey`). `upsertRow` therefore updates ONLY
 * `caption`, `updatedAt`, and `deletedAt` on an existing row owned by `userId`.
 */
const mediaAttachmentsCodec: DomainTableCodec<
  "mediaAttachments",
  MediaAttachmentDbRow,
  MediaAttachmentSyncMutableColumns
> = {
  entityTable: "mediaAttachments",
  allowSyncCreate: false,
  toDbRow(userId, entity) {
    return {
      userId,
      id: entity.id,
      caption: entity.caption,
      updatedAt: entity.updatedAt,
      deletedAt: entity.deletedAt,
    };
  },
  fromDbRow: mediaAttachmentRowToRecord,
  async selectById(db, userId, entityId) {
    const rows = await db
      .select()
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          eq(mediaAttachments.id, entityId),
        ),
      )
      .limit(1);
    return rows[0] ? this.fromDbRow(rows[0]) : null;
  },
  async listByIds(db, userId, entityIds) {
    const ids = dedupeIds(entityIds);
    if (ids.length === 0) return new Map();
    const rows = await db
      .select()
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          inArray(mediaAttachments.id, ids),
        ),
      );
    return indexById(rows.map((r) => this.fromDbRow(r)));
  },
  async listAllForUser(db, userId) {
    const rows = await db
      .select()
      .from(mediaAttachments)
      .where(eq(mediaAttachments.userId, userId));
    return rows.map((r) => this.fromDbRow(r));
  },
  async upsertRow(db, userId, entity) {
    const patch = this.toDbRow(userId, entity);
    await db
      .update(mediaAttachments)
      .set({
        caption: patch.caption,
        updatedAt: patch.updatedAt,
        deletedAt: patch.deletedAt,
      })
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          eq(mediaAttachments.id, patch.id),
        ),
      );
  },
};

/* ============================================================================
 * Master 13-Table Declarative Codec Registry
 * ========================================================================== */

export const DOMAIN_TABLE_CODECS = {
  timeBlocks: timeBlocksCodec,
  expenses: expensesCodec,
  dailyVitals: dailyVitalsCodec,
  courses: coursesCodec,
  deadlines: deadlinesCodec,
  gradeSimPresets: gradeSimPresetsCodec,
  flashcards: flashcardsCodec,
  snippets: snippetsCodec,
  skillTracks: skillTracksCodec,
  readingLinks: readingLinksCodec,
  tutoringClasses: tutoringClassesCodec,
  tutoringSessions: tutoringSessionsCodec,
  mediaAttachments: mediaAttachmentsCodec,
} as const satisfies {
  readonly [K in EntityTableName]: DomainTableCodec<K>;
};

export type DomainTableCodecRegistry = typeof DOMAIN_TABLE_CODECS;

export function getDomainTableCodec<K extends EntityTableName>(
  table: K,
): DomainTableCodec<K> {
  return DOMAIN_TABLE_CODECS[table] as unknown as DomainTableCodec<K>;
}
