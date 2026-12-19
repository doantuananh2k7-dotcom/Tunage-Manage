import Dexie from "dexie";
import { CHAT_EXPENSE_CATEGORY_TO_VI } from "../../../shared/contracts";
import type { ChatProposedAction } from "../../../shared/contracts";
import { enqueueOutboxOp, recordUndoEntry } from "@/db/journal-ops";
import { db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  EntityTableName,
  ExpenseRecord,
  SnippetBugRecord,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
  UndoPatch,
} from "@/db/tanage-db";
import {
  formatDateKeyWithWeekdayVN,
  getMonthKeyFromDateKey,
} from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import { tanageQueryClient } from "@/queries/query-client";
import { tableToDomainQueryKey } from "@/queries/query-keys";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";

/* ============================================================================
 * Tanage TA-Bot — Atomic 1-Tap Batch Commit + Single Compensating Undo Journal
 *
 * AI NEVER writes directly to IndexedDB. Only after the user reviews, edits,
 * selects, and taps "Lưu" does this module apply all checked proposals inside
 * ONE atomic Dexie transaction, enqueueing syncOutbox ops and recording a
 * single combined UndoJournalEntry so 1 click on "Hoàn tác" rolls back the
 * entire batch cleanly.
 * ========================================================================== */

export interface BatchCommitResult {
  readonly committedCount: number;
  readonly skippedCount: number;
  readonly undoId: string | null;
  readonly affectedTables: readonly EntityTableName[];
  readonly summaryLabel: string;
}

export async function commitChatProposalsBatch(
  actions: readonly ChatProposedAction[],
): Promise<BatchCommitResult> {
  if (actions.length === 0) {
    return {
      committedCount: 0,
      skippedCount: 0,
      undoId: null,
      affectedTables: [],
      summaryLabel: "Không có mục nào được chọn để lưu.",
    };
  }

  try {
    const now = nowSynced();

    const txOutcome = await db.transaction(
      "rw",
      [
        db.timeBlocks,
        db.expenses,
        db.courses,
        db.deadlines,
        db.snippets,
        db.tutoringClasses,
        db.tutoringSessions,
        db.syncOutbox,
        db.undoJournal,
      ],
      async () => {
        const undoPatches: UndoPatch[] = [];
        const touchedTables = new Set<EntityTableName>();
        let committedCount = 0;
        let skippedCount = 0;

        for (const action of actions) {
          switch (action.type) {
            case "create_time_block": {
              const blockId = createSafeId("tb");
              const sameDay = await db.timeBlocks
                .where("[dateKey+order]")
                .between(
                  [action.dateKey, Dexie.minKey],
                  [action.dateKey, Dexie.maxKey],
                )
                .filter((b) => b.deletedAt === null)
                .toArray();
              const maxOrder = sameDay.reduce(
                (acc, b) => Math.max(acc, b.order),
                -1,
              );

              const record: TimeBlockRecord = {
                id: blockId,
                dateKey: action.dateKey,
                order: maxOrder + 1,
                startTimeHm: action.startTimeHm,
                durationMin: Math.max(
                  15,
                  Math.min(360, Math.round(action.durationMin)),
                ),
                title: action.title.trim(),
                category: action.category,
                completed: false,
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };

              await db.timeBlocks.put(record);
              await enqueueOutboxOp({
                entityTable: "timeBlocks",
                entityId: blockId,
                operation: "CREATE",
                payload: toPlainPayload(record),
                baseUpdatedAt: null,
                baseSnapshot: null,
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "create_inverse",
                table: "timeBlocks",
                entityId: blockId,
              });
              touchedTables.add("timeBlocks");
              committedCount += 1;
              break;
            }

            case "log_expense": {
              const cleanAmount = Math.round(action.amount);
              if (
                !Number.isFinite(cleanAmount) ||
                cleanAmount <= 0 ||
                cleanAmount > 500_000_000
              ) {
                skippedCount += 1;
                break;
              }
              const expenseId = createSafeId("exp");
              const viCategory =
                CHAT_EXPENSE_CATEGORY_TO_VI[action.category] ?? "Sinh hoạt";

              const record: ExpenseRecord = {
                id: expenseId,
                dateKey: action.dateKey,
                monthKey: getMonthKeyFromDateKey(action.dateKey),
                amount: cleanAmount,
                category: viCategory,
                note: action.note.trim() || viCategory,
                createdAt: now,
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };

              await db.expenses.put(record);
              await enqueueOutboxOp({
                entityTable: "expenses",
                entityId: expenseId,
                operation: "CREATE",
                payload: toPlainPayload(record),
                baseUpdatedAt: null,
                baseSnapshot: null,
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "create_inverse",
                table: "expenses",
                entityId: expenseId,
              });
              touchedTables.add("expenses");
              committedCount += 1;
              break;
            }

            case "schedule_tutoring_session": {
              const cls = await db.tutoringClasses.get(action.classId);
              if (!cls || cls.deletedAt !== null) {
                skippedCount += 1;
                break;
              }

              const sessionId = createSafeId("ses");
              const makeupLabel =
                action.status === "makeup_pending"
                  ? `${action.startTimeHm} ${formatDateKeyWithWeekdayVN(action.dateKey)}`
                  : null;

              const record: TutoringSessionRecord = {
                id: sessionId,
                classId: action.classId,
                dateKey: action.dateKey,
                startTimeHm: action.startTimeHm,
                durationMin: Math.max(
                  30,
                  Math.min(240, Math.round(action.durationMin)),
                ),
                mode: action.mode,
                status: action.status,
                makeupDateTimeLabel: makeupLabel,
                rescheduledFromDateKey: null,
                topic:
                  action.topic?.trim() ||
                  (action.status === "makeup_pending"
                    ? `Dạy bù ${cls.subject}`
                    : `Buổi học ${cls.subject}`),
                sessionNote: "",
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };

              await db.tutoringSessions.put(record);
              await enqueueOutboxOp({
                entityTable: "tutoringSessions",
                entityId: sessionId,
                operation: "CREATE",
                payload: toPlainPayload(record),
                baseUpdatedAt: null,
                baseSnapshot: null,
                parentRef: { table: "tutoringClasses", id: cls.id },
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "create_inverse",
                table: "tutoringSessions",
                entityId: sessionId,
              });
              touchedTables.add("tutoringSessions");
              committedCount += 1;
              break;
            }

            case "reschedule_schedule_item": {
              if (action.itemKind === "time_block") {
                const target = await db.timeBlocks.get(action.itemId);
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }

                let nextOrder = target.order;
                if (action.toDateKey !== target.dateKey) {
                  const targetDay = await db.timeBlocks
                    .where("[dateKey+order]")
                    .between(
                      [action.toDateKey, Dexie.minKey],
                      [action.toDateKey, Dexie.maxKey],
                    )
                    .filter((b) => b.deletedAt === null && b.id !== target.id)
                    .toArray();
                  nextOrder =
                    targetDay.reduce((acc, b) => Math.max(acc, b.order), -1) + 1;
                }

                const next: TimeBlockRecord = {
                  ...target,
                  dateKey: action.toDateKey,
                  startTimeHm: action.toStartTimeHm,
                  order: nextOrder,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.timeBlocks.put(next);
                await enqueueOutboxOp({
                  entityTable: "timeBlocks",
                  entityId: target.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: ["dateKey", "startTimeHm", "order"],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "timeBlocks",
                  entityId: target.id,
                  previousFields: {
                    dateKey: target.dateKey,
                    startTimeHm: target.startTimeHm,
                    order: target.order,
                  },
                });
                touchedTables.add("timeBlocks");
                committedCount += 1;
              } else {
                const session = await db.tutoringSessions.get(action.itemId);
                if (
                  !session ||
                  session.deletedAt !== null ||
                  session.status === "completed"
                ) {
                  skippedCount += 1;
                  break;
                }

                const makeupLabel = `${action.toStartTimeHm} ${formatDateKeyWithWeekdayVN(action.toDateKey)}`;
                const next: TutoringSessionRecord = {
                  ...session,
                  rescheduledFromDateKey:
                    session.rescheduledFromDateKey ?? session.dateKey,
                  dateKey: action.toDateKey,
                  startTimeHm: action.toStartTimeHm,
                  status: "makeup_pending",
                  makeupDateTimeLabel: makeupLabel,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.tutoringSessions.put(next);
                await enqueueOutboxOp({
                  entityTable: "tutoringSessions",
                  entityId: session.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: session.updatedAt,
                  baseSnapshot: toPlainPayload(session),
                  changedFields: [
                    "rescheduledFromDateKey",
                    "dateKey",
                    "startTimeHm",
                    "status",
                    "makeupDateTimeLabel",
                  ],
                  parentRef: { table: "tutoringClasses", id: session.classId },
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringSessions",
                  entityId: session.id,
                  previousFields: {
                    dateKey: session.dateKey,
                    startTimeHm: session.startTimeHm,
                    status: session.status,
                    makeupDateTimeLabel: session.makeupDateTimeLabel,
                    rescheduledFromDateKey: session.rescheduledFromDateKey,
                  },
                });
                touchedTables.add("tutoringSessions");
                committedCount += 1;
              }
              break;
            }

            case "create_academic_deadline": {
              const course = await db.courses.get(action.courseId);
              if (!course || course.deletedAt !== null) {
                skippedCount += 1;
                break;
              }
              const deadlineId = createSafeId("dl");
              const record: AcademicDeadlineRecord = {
                id: deadlineId,
                kind: action.kind,
                courseId: course.id,
                courseName: course.name,
                title: action.title.trim(),
                dueDate: action.dueDateIso,
                priority: action.kind === "exam" ? "high" : "medium",
                status: "pending",
                subtasks: action.subtasks
                  .slice(0, 6)
                  .map((st) => ({
                    id: createSafeId("st"),
                    title: st.trim(),
                    done: false,
                  }))
                  .filter((st) => st.title.length > 0),
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };

              await db.deadlines.put(record);
              await enqueueOutboxOp({
                entityTable: "deadlines",
                entityId: deadlineId,
                operation: "CREATE",
                payload: toPlainPayload(record),
                baseUpdatedAt: null,
                baseSnapshot: null,
                parentRef: { table: "courses", id: course.id },
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "create_inverse",
                table: "deadlines",
                entityId: deadlineId,
              });
              touchedTables.add("deadlines");
              committedCount += 1;
              break;
            }

            case "save_codelab_snippet": {
              const snippetId = createSafeId("sn");
              const record: SnippetBugRecord = {
                id: snippetId,
                techTag: action.techTag,
                title: action.title.trim(),
                resolution: action.solution.trim(),
                code: action.code,
                starred: false,
                createdAt: now,
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };

              await db.snippets.put(record);
              await enqueueOutboxOp({
                entityTable: "snippets",
                entityId: snippetId,
                operation: "CREATE",
                payload: toPlainPayload(record),
                baseUpdatedAt: null,
                baseSnapshot: null,
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "create_inverse",
                table: "snippets",
                entityId: snippetId,
              });
              touchedTables.add("snippets");
              committedCount += 1;
              break;
            }

            case "upsert_academic_course": {
              const existing = action.courseId
                ? await db.courses.get(action.courseId)
                : undefined;

              if (existing && existing.deletedAt === null) {
                const next: CourseScheduleRecord = {
                  ...existing,
                  code: action.code.trim() || existing.code,
                  name: action.name.trim() || existing.name,
                  dayOfWeek: action.dayOfWeek,
                  startTimeHm: action.startTimeHm,
                  endTimeHm: action.endTimeHm,
                  periodLabel: action.periodLabel.trim(),
                  room: action.room.trim(),
                  lecturer: action.lecturer.trim(),
                  bringNote: action.bringNote.trim(),
                  credits: Math.max(1, Math.min(20, Math.round(action.credits))),
                  maxAllowedAbsences: Math.max(
                    1,
                    Math.min(50, Math.round(action.maxAllowedAbsences)),
                  ),
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.courses.put(next);
                await enqueueOutboxOp({
                  entityTable: "courses",
                  entityId: existing.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: existing.updatedAt,
                  baseSnapshot: toPlainPayload(existing),
                  changedFields: [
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
                    "maxAllowedAbsences",
                  ],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "courses",
                  entityId: existing.id,
                  previousFields: {
                    code: existing.code,
                    name: existing.name,
                    dayOfWeek: existing.dayOfWeek,
                    startTimeHm: existing.startTimeHm,
                    endTimeHm: existing.endTimeHm,
                    periodLabel: existing.periodLabel,
                    room: existing.room,
                    lecturer: existing.lecturer,
                    bringNote: existing.bringNote,
                    credits: existing.credits,
                    maxAllowedAbsences: existing.maxAllowedAbsences,
                  },
                });
                touchedTables.add("courses");
                committedCount += 1;
              } else {
                const courseId = createSafeId("crs");
                const record: CourseScheduleRecord = {
                  id: courseId,
                  code: action.code.trim(),
                  name: action.name.trim(),
                  dayOfWeek: action.dayOfWeek,
                  startTimeHm: action.startTimeHm,
                  endTimeHm: action.endTimeHm,
                  periodLabel: action.periodLabel.trim(),
                  room: action.room.trim(),
                  lecturer: action.lecturer.trim(),
                  bringNote: action.bringNote.trim(),
                  credits: Math.max(1, Math.min(20, Math.round(action.credits))),
                  syllabusNote: "",
                  attendedCount: 0,
                  lastCheckInDateKey: null,
                  absentCount: 0,
                  maxAllowedAbsences: Math.max(
                    1,
                    Math.min(50, Math.round(action.maxAllowedAbsences)),
                  ),
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                  hasEverSynced: false,
                };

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
                undoPatches.push({
                  kind: "create_inverse",
                  table: "courses",
                  entityId: courseId,
                });
                touchedTables.add("courses");
                committedCount += 1;
              }
              break;
            }

            case "delete_academic_course": {
              const target = await db.courses.get(action.courseId);
              if (!target || target.deletedAt !== null) {
                skippedCount += 1;
                break;
              }
              const next: CourseScheduleRecord = {
                ...target,
                deletedAt: now,
                updatedAt: now,
                syncStatus: "pending",
              };
              await db.courses.put(next);
              await enqueueOutboxOp({
                entityTable: "courses",
                entityId: target.id,
                operation: "DELETE",
                payload: toPlainPayload(next),
                baseUpdatedAt: target.updatedAt,
                baseSnapshot: toPlainPayload(target),
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "field_patch",
                table: "courses",
                entityId: target.id,
                previousFields: {
                  deletedAt: target.deletedAt,
                },
              });
              touchedTables.add("courses");
              committedCount += 1;
              break;
            }

            case "create_tutoring_class": {
              const classId = createSafeId("cls");
              const recurringSlots =
                action.dayOfWeek && action.startTimeHm
                  ? [
                      {
                        dayOfWeek: action.dayOfWeek,
                        startTimeHm: action.startTimeHm,
                        durationMin: Math.max(
                          30,
                          Math.min(240, Math.round(action.durationMin)),
                        ),
                        mode: action.mode,
                      },
                    ]
                  : [];

              const record: TutoringClassRecord = {
                id: classId,
                studentName: action.studentName.trim(),
                subject: action.subject.trim(),
                phone: "",
                feePerSession: Math.max(0, Math.round(action.feePerSession)),
                cycleLength: Math.max(
                  1,
                  Math.min(60, Math.round(action.cycleLength)),
                ),
                taughtInCycle: 0,
                unpaidAmount: 0,
                collectedByMonth: {},
                cycleEpoch: 1,
                paymentHistory: [],
                lessonLogs: [],
                understanding: 4,
                nextHomework: "",
                recurringSlots,
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };

              await db.tutoringClasses.put(record);
              await enqueueOutboxOp({
                entityTable: "tutoringClasses",
                entityId: classId,
                operation: "CREATE",
                payload: toPlainPayload(record),
                baseUpdatedAt: null,
                baseSnapshot: null,
                clientTimestamp: now,
              });
              undoPatches.push({
                kind: "create_inverse",
                table: "tutoringClasses",
                entityId: classId,
              });
              touchedTables.add("tutoringClasses");
              committedCount += 1;
              break;
            }
          }
        }

        const summaryLabel =
          committedCount === 1
            ? "Đã lưu 1 đề xuất từ TA-Bot"
            : `Đã lưu ${committedCount} đề xuất từ TA-Bot`;

        const undoId =
          undoPatches.length > 0
            ? await recordUndoEntry({
                label: summaryLabel,
                patches: undoPatches,
              })
            : null;

        return {
          committedCount,
          skippedCount,
          undoId,
          affectedTables: [...touchedTables],
          summaryLabel,
        };
      },
    );

    if (txOutcome.committedCount > 0) {
      foregroundSyncEngine.scheduleFlush();
      const seenDomains = new Set<string>();
      await Promise.all(
        txOutcome.affectedTables.map((table) => {
          const domainKey = tableToDomainQueryKey(table);
          const serialized = domainKey.join(":");
          if (seenDomains.has(serialized)) return Promise.resolve();
          seenDomains.add(serialized);
          return tanageQueryClient.invalidateQueries({ queryKey: domainKey });
        }),
      );
    }

    return txOutcome;
  } catch (error) {
    if (isQuotaExceededError(error)) {
      storageGuard.reportQuotaError(error);
    }
    throw error;
  }
}

/* ============================================================================
 * Pure Headless Batch Save & Undo Coordinator (Testable without DOM/IndexedDB)
 * ========================================================================== */

export interface ChatProposalCommitControllerDeps {
  readonly commitBatch: (
    actions: readonly ChatProposedAction[],
  ) => Promise<BatchCommitResult>;
  readonly executeUndo: (undoId: string) => Promise<{
    readonly ok: boolean;
    readonly message: string;
  }>;
  readonly showUndoToast: (
    message: string,
    undoId: string | null,
    onUndo: (id: string) => void,
  ) => void;
}

export async function runOneTapBatchSaveWithUndo(
  selectedActions: readonly ChatProposedAction[],
  deps: ChatProposalCommitControllerDeps,
): Promise<BatchCommitResult> {
  const result = await deps.commitBatch(selectedActions);
  if (result.committedCount > 0) {
    deps.showUndoToast(result.summaryLabel, result.undoId, (id) => {
      void deps.executeUndo(id);
    });
  }
  return result;
}
