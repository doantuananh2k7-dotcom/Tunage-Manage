import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  AcademicSubtask,
  LessonLogEntry,
  TuitionPaymentRecord,
  TutoringRecurringSlot,
} from "../../../shared/contracts";
import { user } from "./auth";

/* ============================================================================
 * Group C — 13 Strictly Isolated Per-User Domain Tables + 3 Sync Ledger Tables
 * Local-First FK Law:
 *   - Every domain table enforces hard FK `user_id REFERENCES "user"(id) ON DELETE CASCADE`
 *     with composite PK `(user_id, id)`.
 *   - Horizontal entity references (`course_id`, `class_id`, `parent_entity_id`)
 *     use composite indexes `(user_id, ...)` instead of hard DB FKs to stay resilient
 *     under offline out-of-order sync arrival.
 *   - All epoch ms timestamps, byte sizes, VND money fields & cursors use INT8 BIGINT.
 * ========================================================================== */

/* ----------------------------------------------------------------------------
 * Pillar 1: Routine (time_blocks, expenses, daily_vitals)
 * -------------------------------------------------------------------------- */

export const timeBlocks = pgTable(
  "time_blocks",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    dateKey: text("date_key").notNull(),
    order: integer("sort_order").notNull(),
    startTimeHm: text("start_time_hm").notNull(),
    durationMin: integer("duration_min").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull(),
    completed: boolean("completed").notNull().default(false),
    note: text("note"),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("time_blocks_user_date_order_idx").on(
      table.userId,
      table.dateKey,
      table.order,
    ),
    index("time_blocks_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const expenses = pgTable(
  "expenses",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    dateKey: text("date_key").notNull(),
    monthKey: text("month_key").notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    category: text("category").notNull(),
    note: text("note").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("expenses_user_date_created_idx").on(
      table.userId,
      table.dateKey,
      table.createdAt,
    ),
    index("expenses_user_month_idx").on(table.userId, table.monthKey),
    index("expenses_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const dailyVitals = pgTable(
  "daily_vitals",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    dateKey: text("date_key").notNull(),
    waterMl: integer("water_ml").notNull(),
    sleepHours: doublePrecision("sleep_hours").notNull(),
    workoutDone: boolean("workout_done").notNull().default(false),
    focusMinutes: integer("focus_minutes").notNull(),
    streakDays: integer("streak_days").notNull(),
    dailyBudget: bigint("daily_budget", { mode: "number" }).notNull(),
    monthlyBudget: bigint("monthly_budget", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    uniqueIndex("daily_vitals_user_date_uidx").on(table.userId, table.dateKey),
    index("daily_vitals_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

/* ----------------------------------------------------------------------------
 * Pillar 2: Academics (courses, deadlines, grade_sim_presets)
 * -------------------------------------------------------------------------- */

export const courses = pgTable(
  "courses",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    dayOfWeek: integer("day_of_week").notNull(),
    startTimeHm: text("start_time_hm").notNull(),
    endTimeHm: text("end_time_hm").notNull(),
    periodLabel: text("period_label").notNull(),
    room: text("room").notNull(),
    lecturer: text("lecturer").notNull(),
    bringNote: text("bring_note").notNull(),
    credits: integer("credits").notNull(),
    syllabusNote: text("syllabus_note").notNull(),
    attendedCount: integer("attended_count").notNull().default(0),
    lastCheckInDateKey: text("last_check_in_date_key"),
    absentCount: integer("absent_count").notNull().default(0),
    maxAllowedAbsences: integer("max_allowed_absences").notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("courses_user_day_idx").on(table.userId, table.dayOfWeek),
    index("courses_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const deadlines = pgTable(
  "deadlines",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    kind: text("kind").notNull(),
    courseId: text("course_id").notNull(),
    courseName: text("course_name").notNull(),
    title: text("title").notNull(),
    dueDate: text("due_date").notNull(),
    priority: text("priority").notNull(),
    status: text("status").notNull(),
    subtasks: jsonb("subtasks")
      .$type<AcademicSubtask[]>()
      .notNull()
      .default([]),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("deadlines_user_course_idx").on(table.userId, table.courseId),
    index("deadlines_user_status_due_idx").on(
      table.userId,
      table.status,
      table.dueDate,
    ),
    index("deadlines_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const gradeSimPresets = pgTable(
  "grade_sim_presets",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    courseId: text("course_id").notNull(),
    courseName: text("course_name").notNull(),
    credits: integer("credits").notNull(),
    weightAttendance: integer("weight_attendance").notNull(),
    weightMidterm: integer("weight_midterm").notNull(),
    weightFinal: integer("weight_final").notNull(),
    scoreAttendance: doublePrecision("score_attendance").notNull(),
    scoreMidterm: doublePrecision("score_midterm").notNull(),
    scoreFinalMock: doublePrecision("score_final_mock").notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("grade_sim_presets_user_course_idx").on(table.userId, table.courseId),
    index("grade_sim_presets_user_updated_idx").on(
      table.userId,
      table.updatedAt,
    ),
  ],
);

/* ----------------------------------------------------------------------------
 * Pillar 3: Code Lab (flashcards, snippets, skill_tracks, reading_links)
 * -------------------------------------------------------------------------- */

export const flashcards = pgTable(
  "flashcards",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    category: text("category").notNull(),
    frontQuestion: text("front_question").notNull(),
    backAnswer: text("back_answer").notNull(),
    codeSnippet: text("code_snippet").notNull(),
    status: text("status").notNull(),
    reviewBox: integer("review_box").notNull(),
    nextReviewAt: bigint("next_review_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("flashcards_user_category_review_idx").on(
      table.userId,
      table.category,
      table.nextReviewAt,
    ),
    index("flashcards_user_box_idx").on(table.userId, table.reviewBox),
    index("flashcards_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const snippets = pgTable(
  "snippets",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    techTag: text("tech_tag").notNull(),
    title: text("title").notNull(),
    resolution: text("resolution").notNull(),
    code: text("code").notNull(),
    starred: boolean("starred").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("snippets_user_tag_updated_idx").on(
      table.userId,
      table.techTag,
      table.updatedAt,
    ),
    index("snippets_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const skillTracks = pgTable(
  "skill_tracks",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull(),
    doneUnits: integer("done_units").notNull().default(0),
    totalUnits: integer("total_units").notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("skill_tracks_user_category_idx").on(table.userId, table.category),
    index("skill_tracks_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

export const readingLinks = pgTable(
  "reading_links",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    title: text("title").notNull(),
    source: text("source").notNull(),
    url: text("url").notNull(),
    read: boolean("is_read").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("reading_links_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

/* ----------------------------------------------------------------------------
 * Pillar 4: Tutoring (tutoring_classes, tutoring_sessions)
 * -------------------------------------------------------------------------- */

export const tutoringClasses = pgTable(
  "tutoring_classes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    studentName: text("student_name").notNull(),
    subject: text("subject").notNull(),
    phone: text("phone").notNull(),
    feePerSession: bigint("fee_per_session", { mode: "number" }).notNull(),
    cycleLength: integer("cycle_length").notNull(),
    taughtInCycle: integer("taught_in_cycle").notNull().default(0),
    unpaidAmount: bigint("unpaid_amount", { mode: "number" })
      .notNull()
      .default(0),
    collectedByMonth: jsonb("collected_by_month")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    cycleEpoch: integer("cycle_epoch").notNull().default(0),
    paymentHistory: jsonb("payment_history")
      .$type<TuitionPaymentRecord[]>()
      .notNull()
      .default([]),
    lessonLogs: jsonb("lesson_logs")
      .$type<LessonLogEntry[]>()
      .notNull()
      .default([]),
    understanding: integer("understanding").notNull(),
    nextHomework: text("next_homework").notNull(),
    recurringSlots: jsonb("recurring_slots")
      .$type<TutoringRecurringSlot[]>()
      .notNull()
      .default([]),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("tutoring_classes_user_updated_idx").on(
      table.userId,
      table.updatedAt,
    ),
  ],
);

export const tutoringSessions = pgTable(
  "tutoring_sessions",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    classId: text("class_id").notNull(),
    dateKey: text("date_key").notNull(),
    startTimeHm: text("start_time_hm").notNull(),
    durationMin: integer("duration_min").notNull(),
    mode: text("mode").notNull(),
    status: text("status").notNull(),
    makeupDateTimeLabel: text("makeup_date_time_label"),
    rescheduledFromDateKey: text("rescheduled_from_date_key"),
    topic: text("topic").notNull(),
    sessionNote: text("session_note").notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("tutoring_sessions_user_class_date_idx").on(
      table.userId,
      table.classId,
      table.dateKey,
    ),
    index("tutoring_sessions_user_date_status_idx").on(
      table.userId,
      table.dateKey,
      table.status,
    ),
    index("tutoring_sessions_user_updated_idx").on(
      table.userId,
      table.updatedAt,
    ),
  ],
);

/* ----------------------------------------------------------------------------
 * Entity Table #13: Personal Isolated Media Attachments (`media_attachments`)
 * -------------------------------------------------------------------------- */

export const mediaAttachments = pgTable(
  "media_attachments",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    parentModule: text("parent_module").notNull(),
    parentEntityId: text("parent_entity_id").notNull(),
    objectKey: text("object_key").notNull().unique(),
    storageBackend: text("storage_backend").notNull(),
    originalFileName: text("original_file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    width: integer("width"),
    height: integer("height"),
    sha256Hex: text("sha256_hex"),
    microThumbDataUrl: text("micro_thumb_data_url"),
    status: text("status").notNull(),
    caption: text("caption"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    verifiedAt: bigint("verified_at", { mode: "number" }),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("media_attachments_user_parent_idx").on(
      table.userId,
      table.parentModule,
      table.parentEntityId,
    ),
    index("media_attachments_user_status_idx").on(table.userId, table.status),
    index("media_attachments_user_updated_idx").on(
      table.userId,
      table.updatedAt,
    ),
  ],
);

/* ----------------------------------------------------------------------------
 * Sync Coordination Ledger (3 tables: heads, processed ops, change ledger)
 * -------------------------------------------------------------------------- */

export const tenantSyncHeads = pgTable("tenant_sync_heads", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  currentCursor: bigint("current_cursor", { mode: "number" })
    .notNull()
    .default(0),
  minRetainedCursor: bigint("min_retained_cursor", { mode: "number" })
    .notNull()
    .default(0),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const syncProcessedOps = pgTable(
  "sync_processed_ops",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    opId: text("op_id").notNull(),
    entityTable: text("entity_table").notNull(),
    entityId: text("entity_id").notNull(),
    outcome: text("outcome").notNull(),
    serverCursor: bigint("server_cursor", { mode: "number" }).notNull(),
    effectiveUpdatedAt: bigint("effective_updated_at", { mode: "number" }),
    processedAt: bigint("processed_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.opId] }),
    index("sync_processed_ops_user_processed_idx").on(
      table.userId,
      table.processedAt,
    ),
  ],
);

export const syncChangeLedger = pgTable(
  "sync_change_ledger",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    entityTable: text("entity_table").notNull(),
    entityId: text("entity_id").notNull(),
    cursor: bigint("cursor", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    fieldTimestamps: jsonb("field_timestamps")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.entityTable, table.entityId],
    }),
    uniqueIndex("sync_change_ledger_user_cursor_uidx").on(
      table.userId,
      table.cursor,
    ),
  ],
);

export const domainSchema = {
  timeBlocks,
  expenses,
  dailyVitals,
  courses,
  deadlines,
  gradeSimPresets,
  flashcards,
  snippets,
  skillTracks,
  readingLinks,
  tutoringClasses,
  tutoringSessions,
  mediaAttachments,
  tenantSyncHeads,
  syncProcessedOps,
  syncChangeLedger,
} as const;
