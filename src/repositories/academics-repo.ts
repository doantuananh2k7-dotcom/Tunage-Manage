import {
  cascadeSoftDeleteChildMediaInTx,
  enqueueOutboxOp,
  recordUndoEntry,
} from "@/db/journal-ops";
import { db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  GradeSimPresetRecord,
} from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type {
  AcademicSubtask,
  DayOfWeek,
  GradeSimPreset,
} from "@/types/domain";

export interface AcademicsOverviewData {
  readonly courses: readonly CourseScheduleRecord[];
  readonly deadlines: readonly AcademicDeadlineRecord[];
  readonly gradePresets: readonly GradeSimPresetRecord[];
}

export interface AddCourseInput {
  readonly code: string;
  readonly name: string;
  readonly dayOfWeek: DayOfWeek;
  readonly startTimeHm: string;
  readonly endTimeHm: string;
  readonly periodLabel?: string;
  readonly room?: string;
  readonly lecturer?: string;
  readonly bringNote?: string;
  readonly credits?: number;
  readonly syllabusNote?: string;
  readonly maxAllowedAbsences?: number;
  readonly attendedCount?: number;
  readonly absentCount?: number;
  readonly syncGradePreset?: boolean;
}

export interface UpdateCoursePatch {
  readonly code?: string;
  readonly name?: string;
  readonly dayOfWeek?: DayOfWeek;
  readonly startTimeHm?: string;
  readonly endTimeHm?: string;
  readonly periodLabel?: string;
  readonly room?: string;
  readonly lecturer?: string;
  readonly bringNote?: string;
  readonly credits?: number;
  readonly syllabusNote?: string;
  readonly attendedCount?: number;
  readonly absentCount?: number;
  readonly maxAllowedAbsences?: number;
  readonly lastCheckInDateKey?: string | null;
}

export interface AddDeadlineInput {
  readonly kind: "assignment" | "exam";
  readonly courseId: string;
  readonly courseName: string;
  readonly title: string;
  readonly dueDate: string;
  readonly priority: "high" | "medium" | "low";
  readonly subtasks?: readonly { readonly title: string; readonly done?: boolean }[];
}

export interface UpdateDeadlinePatch {
  readonly kind?: "assignment" | "exam";
  readonly courseId?: string;
  readonly courseName?: string;
  readonly title?: string;
  readonly dueDate?: string;
  readonly priority?: "high" | "medium" | "low";
  readonly status?: "pending" | "completed";
  readonly subtasks?: readonly AcademicSubtask[];
}

export interface AddGradePresetInput {
  readonly courseId?: string;
  readonly courseName: string;
  readonly credits: number;
  readonly weightAttendance?: number;
  readonly weightMidterm?: number;
  readonly scoreAttendance?: number;
  readonly scoreMidterm?: number;
  readonly scoreFinalMock?: number;
}

export interface CourseMetaPatch {
  readonly maxAllowedAbsences?: number;
  readonly bringNote?: string;
  readonly syllabusNote?: string;
}

export type GradePresetPatch = Partial<
  Pick<
    GradeSimPreset,
    | "courseName"
    | "credits"
    | "weightAttendance"
    | "weightMidterm"
    | "scoreAttendance"
    | "scoreMidterm"
    | "scoreFinalMock"
  >
>;

function handleWriteError(error: unknown): never {
  if (isQuotaExceededError(error)) {
    storageGuard.reportQuotaError(error);
  }
  throw error;
}

export const academicsRepo = {
  async readCourses(): Promise<CourseScheduleRecord[]> {
    const rows = await db.courses
      .orderBy("dayOfWeek")
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) =>
      a.dayOfWeek !== b.dayOfWeek
        ? a.dayOfWeek - b.dayOfWeek
        : a.startTimeHm.localeCompare(b.startTimeHm),
    );
  },

  async readCoursesByDay(dayOfWeek: DayOfWeek): Promise<CourseScheduleRecord[]> {
    const rows = await db.courses
      .where("dayOfWeek")
      .equals(dayOfWeek)
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) => a.startTimeHm.localeCompare(b.startTimeHm));
  },

  async readDeadlines(): Promise<AcademicDeadlineRecord[]> {
    return db.deadlines
      .orderBy("[status+dueDate]")
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readGradePresets(): Promise<GradeSimPresetRecord[]> {
    return db.gradeSimPresets
      .orderBy("courseId")
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readAcademicsOverview(): Promise<AcademicsOverviewData> {
    const [courses, deadlines, gradePresets] = await Promise.all([
      this.readCourses(),
      this.readDeadlines(),
      this.readGradePresets(),
    ]);
    return { courses, deadlines, gradePresets };
  },

  async checkInCourseAttended(
    courseId: string,
    todayDateKey: string,
  ): Promise<{ readonly data: CourseScheduleRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.courses, db.syncOutbox, db.undoJournal],
        async () => {
          const course = await db.courses.get(courseId);
          if (!course || course.deletedAt !== null) return null;
          if (course.lastCheckInDateKey === todayDateKey) return null;

          const updated: CourseScheduleRecord = {
            ...course,
            attendedCount: course.attendedCount + 1,
            lastCheckInDateKey: todayDateKey,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.courses.put(updated);
          await enqueueOutboxOp({
            entityTable: "courses",
            entityId: courseId,
            operation: "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: course.updatedAt,
            baseSnapshot: toPlainPayload(course),
            changedFields: ["attendedCount", "lastCheckInDateKey"],
            numericDeltas: { attendedCount: 1 },
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: `Điểm danh có mặt: ${course.name}`,
            patches: [
              {
                kind: "numeric_delta",
                table: "courses",
                entityId: courseId,
                deltas: { attendedCount: 1 },
                minZeroFields: ["attendedCount"],
              },
              {
                kind: "field_patch",
                table: "courses",
                entityId: courseId,
                previousFields: {
                  lastCheckInDateKey: course.lastCheckInDateKey,
                },
              },
            ],
          });

          return { data: updated, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async recordCourseAbsence(
    courseId: string,
    todayDateKey: string,
  ): Promise<{ readonly data: CourseScheduleRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.courses, db.syncOutbox, db.undoJournal],
        async () => {
          const course = await db.courses.get(courseId);
          if (!course || course.deletedAt !== null) return null;
          if (course.lastCheckInDateKey === todayDateKey) return null;

          const updated: CourseScheduleRecord = {
            ...course,
            absentCount: course.absentCount + 1,
            lastCheckInDateKey: todayDateKey,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.courses.put(updated);
          await enqueueOutboxOp({
            entityTable: "courses",
            entityId: courseId,
            operation: "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: course.updatedAt,
            baseSnapshot: toPlainPayload(course),
            changedFields: ["absentCount", "lastCheckInDateKey"],
            numericDeltas: { absentCount: 1 },
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: `Ghi nhận +1 nghỉ: ${course.name}`,
            patches: [
              {
                kind: "numeric_delta",
                table: "courses",
                entityId: courseId,
                deltas: { absentCount: 1 },
                minZeroFields: ["absentCount"],
              },
              {
                kind: "field_patch",
                table: "courses",
                entityId: courseId,
                previousFields: {
                  lastCheckInDateKey: course.lastCheckInDateKey,
                },
              },
            ],
          });

          return { data: updated, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateCourseMeta(
    courseId: string,
    patch: CourseMetaPatch,
  ): Promise<{ readonly data: CourseScheduleRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.courses, db.syncOutbox],
        async () => {
          const course = await db.courses.get(courseId);
          if (!course || course.deletedAt !== null) return null;

          const changedFields: string[] = [];
          if (patch.maxAllowedAbsences !== undefined) {
            changedFields.push("maxAllowedAbsences");
          }
          if (patch.bringNote !== undefined) changedFields.push("bringNote");
          if (patch.syllabusNote !== undefined) {
            changedFields.push("syllabusNote");
          }

          const next: CourseScheduleRecord = {
            ...course,
            maxAllowedAbsences:
              patch.maxAllowedAbsences !== undefined
                ? Math.max(1, Math.min(20, Math.round(patch.maxAllowedAbsences)))
                : course.maxAllowedAbsences,
            bringNote:
              patch.bringNote !== undefined ? patch.bringNote : course.bringNote,
            syllabusNote:
              patch.syllabusNote !== undefined
                ? patch.syllabusNote
                : course.syllabusNote,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.courses.put(next);
          await enqueueOutboxOp({
            entityTable: "courses",
            entityId: courseId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: course.updatedAt,
            baseSnapshot: toPlainPayload(course),
            changedFields,
            clientTimestamp: now,
          });
          return next;
        },
      );

      if (!updated) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async addCourse(
    input: AddCourseInput,
  ): Promise<{ readonly data: CourseScheduleRecord; readonly undoId: string }> {
    try {
      const now = nowSynced();
      const courseId = createSafeId("crs");
      const safeCredits = Math.max(1, Math.min(20, Math.round(input.credits ?? 3)));
      const record: CourseScheduleRecord = {
        id: courseId,
        code: input.code.trim().toUpperCase() || "MH001",
        name: input.name.trim(),
        dayOfWeek: input.dayOfWeek,
        startTimeHm: input.startTimeHm,
        endTimeHm: input.endTimeHm,
        periodLabel: input.periodLabel?.trim() ?? "",
        room: input.room?.trim() ?? "",
        lecturer: input.lecturer?.trim() ?? "",
        bringNote: input.bringNote?.trim() ?? "",
        credits: safeCredits,
        syllabusNote: input.syllabusNote?.trim() ?? "",
        attendedCount: Math.max(0, Math.round(input.attendedCount ?? 0)),
        lastCheckInDateKey: null,
        absentCount: Math.max(0, Math.round(input.absentCount ?? 0)),
        maxAllowedAbsences: Math.max(
          1,
          Math.min(50, Math.round(input.maxAllowedAbsences ?? 3)),
        ),
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      const shouldSyncGrade = input.syncGradePreset !== false;
      const presetRecord: GradeSimPresetRecord | null = shouldSyncGrade
        ? {
            id: courseId,
            courseId,
            courseName: record.name,
            credits: record.credits,
            weightAttendance: 20,
            weightMidterm: 30,
            weightFinal: 50,
            scoreAttendance: 8.5,
            scoreMidterm: 7.5,
            scoreFinalMock: 8.0,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
            hasEverSynced: false,
          }
        : null;

      const undoId = await db.transaction(
        "rw",
        [db.courses, db.gradeSimPresets, db.syncOutbox, db.undoJournal],
        async () => {
          await db.courses.put(record);
          await enqueueOutboxOp({
            entityTable: "courses",
            entityId: courseId,
            operation: "CREATE",
            payload: toPlainPayload(record),
            baseUpdatedAt: null,
            baseSnapshot: null,
            clientTimestamp: now,
          });

          const undoPatches: Array<{
            readonly kind: "create_inverse";
            readonly table: "courses" | "gradeSimPresets";
            readonly entityId: string;
          }> = [{ kind: "create_inverse", table: "courses", entityId: courseId }];

          if (presetRecord) {
            await db.gradeSimPresets.put(presetRecord);
            await enqueueOutboxOp({
              entityTable: "gradeSimPresets",
              entityId: presetRecord.id,
              operation: "CREATE",
              payload: toPlainPayload(presetRecord),
              baseUpdatedAt: null,
              baseSnapshot: null,
              parentRef: { table: "courses", id: courseId },
              clientTimestamp: now,
            });
            undoPatches.unshift({
              kind: "create_inverse",
              table: "gradeSimPresets",
              entityId: presetRecord.id,
            });
          }

          return recordUndoEntry({
            label: `Thêm môn học: ${record.name}`,
            patches: undoPatches,
          });
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: record, undoId };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateCourse(
    courseId: string,
    patch: UpdateCoursePatch,
  ): Promise<{ readonly data: CourseScheduleRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.courses, db.gradeSimPresets, db.syncOutbox],
        async () => {
          const course = await db.courses.get(courseId);
          if (!course || course.deletedAt !== null) return null;

          const next: CourseScheduleRecord = {
            ...course,
            code:
              patch.code !== undefined && patch.code.trim().length > 0
                ? patch.code.trim().toUpperCase()
                : course.code,
            name:
              patch.name !== undefined && patch.name.trim().length > 0
                ? patch.name.trim()
                : course.name,
            dayOfWeek: patch.dayOfWeek ?? course.dayOfWeek,
            startTimeHm: patch.startTimeHm ?? course.startTimeHm,
            endTimeHm: patch.endTimeHm ?? course.endTimeHm,
            periodLabel:
              patch.periodLabel !== undefined
                ? patch.periodLabel.trim()
                : course.periodLabel,
            room: patch.room !== undefined ? patch.room.trim() : course.room,
            lecturer:
              patch.lecturer !== undefined
                ? patch.lecturer.trim()
                : course.lecturer,
            bringNote:
              patch.bringNote !== undefined
                ? patch.bringNote.trim()
                : course.bringNote,
            credits:
              patch.credits !== undefined
                ? Math.max(1, Math.min(20, Math.round(patch.credits)))
                : course.credits,
            syllabusNote:
              patch.syllabusNote !== undefined
                ? patch.syllabusNote.trim()
                : course.syllabusNote,
            attendedCount:
              patch.attendedCount !== undefined
                ? Math.max(0, Math.round(patch.attendedCount))
                : course.attendedCount,
            absentCount:
              patch.absentCount !== undefined
                ? Math.max(0, Math.round(patch.absentCount))
                : course.absentCount,
            maxAllowedAbsences:
              patch.maxAllowedAbsences !== undefined
                ? Math.max(1, Math.min(50, Math.round(patch.maxAllowedAbsences)))
                : course.maxAllowedAbsences,
            lastCheckInDateKey:
              patch.lastCheckInDateKey !== undefined
                ? patch.lastCheckInDateKey
                : course.lastCheckInDateKey,
            updatedAt: now,
            syncStatus: "pending",
          };

          const changedFields: string[] = [];
          const fieldsToCheck: (keyof CourseScheduleRecord)[] = [
            "code",
            "name",
            "dayOfWeek",
            "startTimeHm",
            "endTimeHm",
            "periodLabel",
            "room",
            "lecturer",
            "bringNote",
            "credits",
            "syllabusNote",
            "attendedCount",
            "absentCount",
            "maxAllowedAbsences",
            "lastCheckInDateKey",
          ];
          for (const key of fieldsToCheck) {
            if (next[key] !== course[key]) changedFields.push(key);
          }
          if (changedFields.length === 0) return course;

          await db.courses.put(next);
          await enqueueOutboxOp({
            entityTable: "courses",
            entityId: courseId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: course.updatedAt,
            baseSnapshot: toPlainPayload(course),
            changedFields,
            clientTimestamp: now,
          });

          // Keep linked GradeSimPreset courseName & credits in sync automatically
          if (next.name !== course.name || next.credits !== course.credits) {
            const linkedPreset =
              (await db.gradeSimPresets.get(courseId)) ??
              (await db.gradeSimPresets
                .where("courseId")
                .equals(courseId)
                .filter((p) => p.deletedAt === null)
                .first());
            if (linkedPreset && linkedPreset.deletedAt === null) {
              const nextPreset: GradeSimPresetRecord = {
                ...linkedPreset,
                courseName: next.name,
                credits: next.credits,
                updatedAt: now,
                syncStatus: "pending",
              };
              await db.gradeSimPresets.put(nextPreset);
              await enqueueOutboxOp({
                entityTable: "gradeSimPresets",
                entityId: linkedPreset.id,
                operation: "UPDATE",
                payload: toPlainPayload(nextPreset),
                baseUpdatedAt: linkedPreset.updatedAt,
                baseSnapshot: toPlainPayload(linkedPreset),
                changedFields: ["courseName", "credits"],
                parentRef: { table: "courses", id: courseId },
                clientTimestamp: now,
              });
            }
          }

          return next;
        },
      );

      if (!updated) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async deleteCourse(
    courseId: string,
  ): Promise<{ readonly data: CourseScheduleRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.courses, db.syncOutbox, db.undoJournal],
        async () => {
          const course = await db.courses.get(courseId);
          if (!course || course.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "courses",
            entityId: courseId,
            operation: "DELETE",
            payload: { id: courseId, deletedAt: now, updatedAt: now },
            baseUpdatedAt: course.updatedAt,
            baseSnapshot: toPlainPayload(course),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: CourseScheduleRecord = {
            ...course,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };
          await db.courses.put(softDeleted);

          const undoId = await recordUndoEntry({
            label: `Đã xóa môn: ${course.name}`,
            patches: [
              {
                kind: "field_patch",
                table: "courses",
                entityId: courseId,
                previousFields: { deletedAt: null },
              },
            ],
          });

          return { data: softDeleted, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async addDeadline(
    input: AddDeadlineInput,
  ): Promise<{ readonly data: AcademicDeadlineRecord; readonly undoId: string }> {
    try {
      const now = nowSynced();
      const deadlineId = createSafeId("dl");
      const cleanSubtasks: AcademicSubtask[] = (input.subtasks ?? [])
        .map((st) => ({
          id: createSafeId("st"),
          title: st.title.trim(),
          done: Boolean(st.done),
        }))
        .filter((st) => st.title.length > 0);

      const record: AcademicDeadlineRecord = {
        id: deadlineId,
        kind: input.kind,
        courseId: input.courseId,
        courseName: input.courseName,
        title: input.title.trim(),
        dueDate: input.dueDate,
        priority: input.priority,
        status: "pending",
        subtasks: cleanSubtasks,
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      const undoId = await db.transaction(
        "rw",
        [db.deadlines, db.syncOutbox, db.undoJournal],
        async () => {
          await db.deadlines.put(record);
          await enqueueOutboxOp({
            entityTable: "deadlines",
            entityId: deadlineId,
            operation: "CREATE",
            payload: toPlainPayload(record),
            baseUpdatedAt: null,
            baseSnapshot: null,
            parentRef: { table: "courses", id: record.courseId },
            clientTimestamp: now,
          });
          return recordUndoEntry({
            label: `Thêm deadline: ${record.title}`,
            patches: [
              {
                kind: "create_inverse",
                table: "deadlines",
                entityId: deadlineId,
              },
            ],
          });
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: record, undoId };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async toggleDeadlineSubtask(
    deadlineId: string,
    subtaskId: string,
  ): Promise<{ readonly data: AcademicDeadlineRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.deadlines, db.syncOutbox],
        async () => {
          const dl = await db.deadlines.get(deadlineId);
          if (!dl || dl.deletedAt !== null) return null;

          const nextSubtasks = dl.subtasks.map((st) =>
            st.id === subtaskId ? { ...st, done: !st.done } : st,
          );
          const allDone =
            nextSubtasks.length > 0 && nextSubtasks.every((st) => st.done);
          const nextStatus = allDone
            ? "completed"
            : dl.status === "completed"
              ? "pending"
              : dl.status;

          const next: AcademicDeadlineRecord = {
            ...dl,
            status: nextStatus,
            subtasks: nextSubtasks,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.deadlines.put(next);
          await enqueueOutboxOp({
            entityTable: "deadlines",
            entityId: deadlineId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: dl.updatedAt,
            baseSnapshot: toPlainPayload(dl),
            changedFields:
              nextStatus !== dl.status ? ["subtasks", "status"] : ["subtasks"],
            parentRef: { table: "courses", id: dl.courseId },
            clientTimestamp: now,
          });
          return next;
        },
      );

      if (!updated) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async completeDeadline(
    deadlineId: string,
  ): Promise<{ readonly data: AcademicDeadlineRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.deadlines, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.deadlines.get(deadlineId);
          if (!target || target.deletedAt !== null) return null;

          const nextCompleted = target.status !== "completed";
          const next: AcademicDeadlineRecord = {
            ...target,
            status: nextCompleted ? "completed" : "pending",
            subtasks: nextCompleted
              ? target.subtasks.map((st) => ({ ...st, done: true }))
              : target.subtasks,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.deadlines.put(next);
          await enqueueOutboxOp({
            entityTable: "deadlines",
            entityId: deadlineId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: nextCompleted ? ["status", "subtasks"] : ["status"],
            parentRef: { table: "courses", id: target.courseId },
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: nextCompleted
              ? `Hoàn thành: ${target.title}`
              : `Mở lại: ${target.title}`,
            patches: [
              {
                kind: "field_patch",
                table: "deadlines",
                entityId: deadlineId,
                previousFields: {
                  status: target.status,
                  subtasks: target.subtasks,
                },
              },
            ],
          });

          return { data: next, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateDeadline(
    deadlineId: string,
    patch: UpdateDeadlinePatch,
  ): Promise<{ readonly data: AcademicDeadlineRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.deadlines, db.syncOutbox],
        async () => {
          const target = await db.deadlines.get(deadlineId);
          if (!target || target.deletedAt !== null) return null;

          const next: AcademicDeadlineRecord = {
            ...target,
            kind: patch.kind ?? target.kind,
            courseId: patch.courseId ?? target.courseId,
            courseName:
              patch.courseName !== undefined && patch.courseName.trim().length > 0
                ? patch.courseName.trim()
                : target.courseName,
            title:
              patch.title !== undefined && patch.title.trim().length > 0
                ? patch.title.trim()
                : target.title,
            dueDate: patch.dueDate ?? target.dueDate,
            priority: patch.priority ?? target.priority,
            status: patch.status ?? target.status,
            subtasks: patch.subtasks ?? target.subtasks,
            updatedAt: now,
            syncStatus: "pending",
          };

          const changedFields: string[] = [];
          if (next.kind !== target.kind) changedFields.push("kind");
          if (next.courseId !== target.courseId) changedFields.push("courseId");
          if (next.courseName !== target.courseName) {
            changedFields.push("courseName");
          }
          if (next.title !== target.title) changedFields.push("title");
          if (next.dueDate !== target.dueDate) changedFields.push("dueDate");
          if (next.priority !== target.priority) changedFields.push("priority");
          if (next.status !== target.status) changedFields.push("status");
          if (patch.subtasks !== undefined) changedFields.push("subtasks");
          if (changedFields.length === 0) return target;

          await db.deadlines.put(next);
          await enqueueOutboxOp({
            entityTable: "deadlines",
            entityId: deadlineId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields,
            parentRef: { table: "courses", id: next.courseId },
            clientTimestamp: now,
          });
          return next;
        },
      );

      if (!updated) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async deleteDeadline(
    deadlineId: string,
  ): Promise<{ readonly data: AcademicDeadlineRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [
          db.deadlines,
          db.mediaAttachments,
          db.pendingBlobs,
          db.syncOutbox,
          db.undoJournal,
        ],
        async () => {
          const target = await db.deadlines.get(deadlineId);
          if (!target || target.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "deadlines",
            entityId: deadlineId,
            operation: "DELETE",
            payload: { id: deadlineId, deletedAt: now, updatedAt: now },
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: AcademicDeadlineRecord = {
            ...target,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };
          await db.deadlines.put(softDeleted);

          const mediaCascade = await cascadeSoftDeleteChildMediaInTx(
            "deadlines",
            deadlineId,
            now,
            { enqueueReadyDelete: outboxRes.action === "annihilated" },
          );

          const undoId = await recordUndoEntry({
            label: `Đã xóa: ${target.title}`,
            patches: [
              ...mediaCascade.undoPatches,
              {
                kind: "field_patch",
                table: "deadlines",
                entityId: deadlineId,
                previousFields: { deletedAt: null },
              },
            ],
          });

          return { data: softDeleted, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async addGradePreset(
    input: AddGradePresetInput,
  ): Promise<{ readonly data: GradeSimPresetRecord; readonly undoId: null }> {
    try {
      const now = nowSynced();
      const id = input.courseId?.trim() || createSafeId("gpa");
      const wCc = Math.max(0, Math.min(80, Math.round(input.weightAttendance ?? 20)));
      const wGk = Math.max(
        0,
        Math.min(Math.max(0, 90 - wCc), Math.round(input.weightMidterm ?? 30)),
      );
      const wCk = Math.max(10, 100 - wCc - wGk);
      const clampScore = (v: number) =>
        Math.max(0, Math.min(10, Math.round(v * 10) / 10));

      const record: GradeSimPresetRecord = {
        id,
        courseId: id,
        courseName: input.courseName.trim(),
        credits: Math.max(1, Math.min(20, Math.round(input.credits || 3))),
        weightAttendance: wCc,
        weightMidterm: wGk,
        weightFinal: wCk,
        scoreAttendance: clampScore(input.scoreAttendance ?? 8.5),
        scoreMidterm: clampScore(input.scoreMidterm ?? 7.5),
        scoreFinalMock: clampScore(input.scoreFinalMock ?? 8.0),
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      await db.transaction("rw", [db.gradeSimPresets, db.syncOutbox], async () => {
        await db.gradeSimPresets.put(record);
        await enqueueOutboxOp({
          entityTable: "gradeSimPresets",
          entityId: record.id,
          operation: "CREATE",
          payload: toPlainPayload(record),
          baseUpdatedAt: null,
          baseSnapshot: null,
          clientTimestamp: now,
        });
      });

      foregroundSyncEngine.scheduleFlush();
      return { data: record, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async deleteGradePreset(
    presetId: string,
  ): Promise<{ readonly data: GradeSimPresetRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const deleted = await db.transaction(
        "rw",
        [db.gradeSimPresets, db.syncOutbox],
        async () => {
          const target =
            (await db.gradeSimPresets.get(presetId)) ??
            (await db.gradeSimPresets
              .where("courseId")
              .equals(presetId)
              .filter((p) => p.deletedAt === null)
              .first());
          if (!target || target.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "gradeSimPresets",
            entityId: target.id,
            operation: "DELETE",
            payload: { id: target.id, deletedAt: now, updatedAt: now },
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: GradeSimPresetRecord = {
            ...target,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };
          await db.gradeSimPresets.put(softDeleted);
          return softDeleted;
        },
      );

      if (!deleted) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: deleted, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateGradePreset(
    courseId: string,
    patch: GradePresetPatch,
  ): Promise<{ readonly data: GradeSimPresetRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.gradeSimPresets, db.syncOutbox],
        async () => {
          const preset =
            (await db.gradeSimPresets.get(courseId)) ??
            (await db.gradeSimPresets
              .where("courseId")
              .equals(courseId)
              .filter((p) => p.deletedAt === null)
              .first());

          if (!preset || preset.deletedAt !== null) return null;

          let wCc = Math.max(
            0,
            Math.min(
              80,
              Math.round(patch.weightAttendance ?? preset.weightAttendance),
            ),
          );
          let wGk = Math.max(
            0,
            Math.min(
              80,
              Math.round(patch.weightMidterm ?? preset.weightMidterm),
            ),
          );
          if (wCc + wGk > 90) {
            if (patch.weightAttendance !== undefined) {
              wGk = Math.max(0, 90 - wCc);
            } else {
              wCc = Math.max(0, 90 - wGk);
            }
          }
          const wCk = Math.max(10, 100 - wCc - wGk);
          const clampScore = (v: number) =>
            Math.max(0, Math.min(10, Math.round(v * 10) / 10));

          const changedFields: string[] = [];
          if (
            patch.courseName !== undefined &&
            patch.courseName.trim().length > 0 &&
            patch.courseName.trim() !== preset.courseName
          ) {
            changedFields.push("courseName");
          }
          if (patch.credits !== undefined) {
            changedFields.push("credits");
          }
          if (
            patch.weightAttendance !== undefined ||
            patch.weightMidterm !== undefined
          ) {
            changedFields.push(
              "weightAttendance",
              "weightMidterm",
              "weightFinal",
            );
          }
          if (patch.scoreAttendance !== undefined) {
            changedFields.push("scoreAttendance");
          }
          if (patch.scoreMidterm !== undefined) {
            changedFields.push("scoreMidterm");
          }
          if (patch.scoreFinalMock !== undefined) {
            changedFields.push("scoreFinalMock");
          }

          const next: GradeSimPresetRecord = {
            ...preset,
            courseName:
              patch.courseName !== undefined && patch.courseName.trim().length > 0
                ? patch.courseName.trim()
                : preset.courseName,
            credits:
              patch.credits !== undefined
                ? Math.max(1, Math.min(20, Math.round(patch.credits)))
                : preset.credits,
            weightAttendance: wCc,
            weightMidterm: wGk,
            weightFinal: wCk,
            scoreAttendance: clampScore(
              patch.scoreAttendance ?? preset.scoreAttendance,
            ),
            scoreMidterm: clampScore(patch.scoreMidterm ?? preset.scoreMidterm),
            scoreFinalMock: clampScore(
              patch.scoreFinalMock ?? preset.scoreFinalMock,
            ),
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.gradeSimPresets.put(next);
          await enqueueOutboxOp({
            entityTable: "gradeSimPresets",
            entityId: next.id,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: preset.updatedAt,
            baseSnapshot: toPlainPayload(preset),
            changedFields,
            parentRef: { table: "courses", id: preset.courseId },
            clientTimestamp: now,
          });
          return next;
        },
      );

      if (!updated) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },
};
