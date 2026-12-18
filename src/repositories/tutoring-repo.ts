import Dexie from "dexie";
import {
  cascadeSoftDeleteChildMediaInTx,
  enqueueOutboxOp,
  recordUndoEntry,
} from "@/db/journal-ops";
import { APP_META_KEYS, db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  TutoringClassRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import {
  addDaysToDateKey,
  getDayOfWeekFromDateKey,
  getTodayDateKeyVN,
} from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import {
  getClassRecurringSlots,
  getWeekBoundsVN,
  normalizeRecurringSlots,
} from "@/lib/tutoring-schedule";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type {
  DayOfWeek,
  LessonLogEntry,
  TuitionPaymentRecord,
  TutoringClassItem,
  TutoringRecurringSlot,
  TutoringSessionMode,
  TutoringSessionStatus,
  UnderstandingLevel,
} from "@/types/domain";

export interface TutoringOverviewData {
  readonly tutoringClasses: readonly TutoringClassRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
}

export interface RecurringTutoringScheduleInput {
  readonly daysOfWeek: readonly DayOfWeek[];
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly mode: TutoringSessionMode;
  readonly weeksCount?: number;
  readonly topicPrefix?: string;
}

export interface AddTutoringClassInput {
  readonly studentName: string;
  readonly subject: string;
  readonly phone: string;
  readonly feePerSession: number;
  readonly cycleLength: number;
  readonly initialTaughtInCycle?: number;
  readonly nextHomework?: string;
  readonly recurringSlots?: readonly TutoringRecurringSlot[];
  readonly autoGenerateCurrentWeek?: boolean;
  /** @deprecated Prefer `recurringSlots` */
  readonly recurringSchedule?: RecurringTutoringScheduleInput;
}

export type TutoringClassProfilePatch = Partial<
  Pick<
    TutoringClassItem,
    | "studentName"
    | "subject"
    | "phone"
    | "feePerSession"
    | "cycleLength"
    | "taughtInCycle"
    | "unpaidAmount"
    | "nextHomework"
    | "understanding"
    | "recurringSlots"
  >
>;

export interface TutoringWeeklySyncResult {
  readonly prunedFutureCount: number;
  readonly inferredClassesCount: number;
  readonly createdCurrentWeekCount: number;
}

export interface AddTutoringSessionInput {
  readonly classId: string;
  readonly dateKey: string;
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly mode: TutoringSessionMode;
  readonly topic: string;
  readonly sessionNote?: string;
}

export interface UpdateTutoringSessionPatch {
  readonly classId?: string;
  readonly dateKey?: string;
  readonly startTimeHm?: string;
  readonly durationMin?: number;
  readonly mode?: TutoringSessionMode;
  readonly status?: TutoringSessionStatus;
  readonly topic?: string;
  readonly sessionNote?: string;
}

export interface SaveLessonLogInput {
  readonly dateKey: string;
  readonly topic: string;
  readonly understanding: UnderstandingLevel;
  readonly homework: string;
}

export interface CompletedSessionPayload {
  readonly session: TutoringSessionRecord;
  readonly tutoringClass: TutoringClassRecord;
}

function handleWriteError(error: unknown): never {
  if (isQuotaExceededError(error)) {
    storageGuard.reportQuotaError(error);
  }
  throw error;
}

function readMaterializedWeekMap(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

function inferRecurringSlotsFromSessions(
  sessions: readonly TutoringSessionRecord[],
): readonly TutoringRecurringSlot[] {
  const byDowTime = new Map<string, TutoringRecurringSlot>();
  for (const s of sessions) {
    if (s.deletedAt !== null || s.status !== "scheduled") continue;
    const dow = getDayOfWeekFromDateKey(s.dateKey);
    const key = `${dow}@${s.startTimeHm}`;
    byDowTime.set(key, {
      dayOfWeek: dow,
      startTimeHm: s.startTimeHm,
      durationMin: s.durationMin,
      mode: s.mode,
    });
  }
  return normalizeRecurringSlots(Array.from(byDowTime.values()));
}

let inFlightWeeklySync: Promise<TutoringWeeklySyncResult> | null = null;

export const tutoringRepo = {
  async readTutoringClasses(): Promise<TutoringClassRecord[]> {
    return db.tutoringClasses
      .orderBy("updatedAt")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readTutoringSessions(): Promise<TutoringSessionRecord[]> {
    const rows = await db.tutoringSessions
      .orderBy("[dateKey+status]")
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) =>
      `${a.dateKey}${a.startTimeHm}`.localeCompare(
        `${b.dateKey}${b.startTimeHm}`,
      ),
    );
  },

  async readSessionsByClass(classId: string): Promise<TutoringSessionRecord[]> {
    return db.tutoringSessions
      .where("[classId+dateKey]")
      .between([classId, Dexie.minKey], [classId, Dexie.maxKey])
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readTutoringOverview(): Promise<TutoringOverviewData> {
    const [tutoringClasses, tutoringSessions] = await Promise.all([
      this.readTutoringClasses(),
      this.readTutoringSessions(),
    ]);
    return { tutoringClasses, tutoringSessions };
  },

  async addTutoringClass(
    input: AddTutoringClassInput,
  ): Promise<{
    readonly data: TutoringClassRecord;
    readonly generatedSessionsCount: number;
    readonly undoId: null;
  }> {
    try {
      const now = nowSynced();
      const classId = createSafeId("cls");
      const safeFee = Math.max(0, Math.round(input.feePerSession));
      const safeCycle = Math.max(1, Math.min(60, Math.round(input.cycleLength)));
      const initialTaught = Math.max(
        0,
        Math.min(safeCycle, Math.round(input.initialTaughtInCycle ?? 0)),
      );

      const resolvedSlots =
        input.recurringSlots !== undefined
          ? normalizeRecurringSlots(input.recurringSlots)
          : input.recurringSchedule && input.recurringSchedule.daysOfWeek.length > 0
            ? normalizeRecurringSlots(
                input.recurringSchedule.daysOfWeek.map((dow) => ({
                  dayOfWeek: dow,
                  startTimeHm: input.recurringSchedule!.startTimeHm,
                  durationMin: input.recurringSchedule!.durationMin,
                  mode: input.recurringSchedule!.mode,
                })),
              )
            : [];

      const record: TutoringClassRecord = {
        id: classId,
        studentName: input.studentName.trim(),
        subject: input.subject.trim(),
        phone: input.phone.trim(),
        feePerSession: safeFee,
        cycleLength: safeCycle,
        taughtInCycle: initialTaught,
        unpaidAmount: initialTaught * safeFee,
        collectedByMonth: {},
        cycleEpoch: 0,
        paymentHistory: [],
        lessonLogs: [],
        understanding: 4,
        nextHomework: input.nextHomework?.trim() ?? "",
        recurringSlots: resolvedSlots,
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      const today = getTodayDateKeyVN(new Date(now));
      const { weekDateKeys, mondayKey } = getWeekBoundsVN(today);
      const generatedSessions: TutoringSessionRecord[] = [];
      const shouldGenerateCurrentWeek = input.autoGenerateCurrentWeek !== false;

      if (shouldGenerateCurrentWeek && resolvedSlots.length > 0) {
        for (const dateKey of weekDateKeys) {
          if (dateKey < today) continue;
          const dow = getDayOfWeekFromDateKey(dateKey);
          for (const slot of resolvedSlots) {
            if (slot.dayOfWeek !== dow) continue;
            generatedSessions.push({
              id: createSafeId("ses"),
              classId,
              dateKey,
              startTimeHm: slot.startTimeHm,
              durationMin: slot.durationMin,
              mode: slot.mode,
              status: "scheduled",
              makeupDateTimeLabel: null,
              rescheduledFromDateKey: null,
              topic:
                input.recurringSchedule?.topicPrefix?.trim() ||
                `Buổi học ${record.subject}`,
              sessionNote: "",
              updatedAt: now,
              syncStatus: "pending",
              deletedAt: null,
              hasEverSynced: false,
            });
          }
        }
      }

      await db.transaction(
        "rw",
        [db.tutoringClasses, db.tutoringSessions, db.syncOutbox, db.appMeta],
        async () => {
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

          for (const session of generatedSessions) {
            await db.tutoringSessions.put(session);
            await enqueueOutboxOp({
              entityTable: "tutoringSessions",
              entityId: session.id,
              operation: "CREATE",
              payload: toPlainPayload(session),
              baseUpdatedAt: null,
              baseSnapshot: null,
              parentRef: { table: "tutoringClasses", id: classId },
              clientTimestamp: now,
            });
          }

          const metaRow = await db.appMeta.get(
            APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
          );
          const weekMap = readMaterializedWeekMap(metaRow?.value);
          weekMap[classId] = mondayKey;
          await db.appMeta.put({
            key: APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
            value: weekMap,
          });
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return {
        data: record,
        generatedSessionsCount: generatedSessions.length,
        undoId: null,
      };
    } catch (error) {
      handleWriteError(error);
    }
  },

  /**
   * 1. One-time migration (`TUTORING_FUTURE_PRUNED_V1`):
   *    Infers weekly `recurringSlots` from existing repeating future `scheduled` sessions
   *    (for classes created under the legacy 4-week generator) and soft-deletes excess
   *    uncompleted `scheduled` sessions beyond the current week's Sunday (preserving all
   *    current/past sessions, completed sessions, and makeup_pending sessions).
   * 2. Idempotent weekly rollover (`TUTORING_LAST_MATERIALIZED_WEEK`):
   *    Materializes current-week sessions ONLY for classes whose `recurringSlots` have
   *    not yet been materialized for the current Monday–Sunday week, never recreating
   *    sessions that were already created, rescheduled, or deleted in the same week.
   */
  async syncCurrentWeekRecurringSessions(
    nowDate = new Date(),
  ): Promise<TutoringWeeklySyncResult> {
    if (inFlightWeeklySync) {
      return inFlightWeeklySync;
    }

    const run = (async (): Promise<TutoringWeeklySyncResult> => {
      try {
        const now = nowSynced();
        const today = getTodayDateKeyVN(nowDate);
        const { weekDateKeys, mondayKey, sundayKey } = getWeekBoundsVN(today);

        const result = await db.transaction(
          "rw",
          [db.tutoringClasses, db.tutoringSessions, db.syncOutbox, db.appMeta],
          async () => {
            const [prunedMeta, weekMapMeta, allClasses, allSessions] =
              await Promise.all([
                db.appMeta.get(APP_META_KEYS.TUTORING_FUTURE_PRUNED_V1),
                db.appMeta.get(APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK),
                db.tutoringClasses.toArray(),
                db.tutoringSessions.toArray(),
              ]);

            const activeClasses = allClasses.filter((c) => c.deletedAt === null);
            const weekMap = readMaterializedWeekMap(weekMapMeta?.value);
            let weekMapDirty = false;
            let prunedFutureCount = 0;
            let inferredClassesCount = 0;
            let createdCurrentWeekCount = 0;

            const sessionsByClass = new Map<string, TutoringSessionRecord[]>();
            for (const ses of allSessions) {
              const bucket = sessionsByClass.get(ses.classId);
              if (bucket) bucket.push(ses);
              else sessionsByClass.set(ses.classId, [ses]);
            }

            // Phase 1: One-time legacy future-week pruning & recurring slot inference
            if (!prunedMeta) {
              const activeClassMap = new Map(activeClasses.map((c) => [c.id, c]));

              for (const cls of activeClasses) {
                const clsSessions = sessionsByClass.get(cls.id) ?? [];
                const futureScheduled = clsSessions.filter(
                  (s) =>
                    s.deletedAt === null &&
                    s.status === "scheduled" &&
                    s.dateKey > sundayKey,
                );

                if (
                  futureScheduled.length > 0 &&
                  getClassRecurringSlots(cls).length === 0
                ) {
                  const inferred = inferRecurringSlotsFromSessions(futureScheduled);
                  if (inferred.length > 0) {
                    const updatedClass: TutoringClassRecord = {
                      ...cls,
                      recurringSlots: inferred,
                      updatedAt: now,
                      syncStatus: "pending",
                    };
                    await db.tutoringClasses.put(updatedClass);
                    await enqueueOutboxOp({
                      entityTable: "tutoringClasses",
                      entityId: cls.id,
                      operation: "UPDATE",
                      payload: toPlainPayload(updatedClass),
                      baseUpdatedAt: cls.updatedAt,
                      baseSnapshot: toPlainPayload(cls),
                      changedFields: ["recurringSlots"],
                      clientTimestamp: now,
                    });
                    activeClassMap.set(cls.id, updatedClass);
                    inferredClassesCount += 1;
                  }
                }

                if (futureScheduled.length > 0) {
                  for (const excess of futureScheduled) {
                    const outboxRes = await enqueueOutboxOp({
                      entityTable: "tutoringSessions",
                      entityId: excess.id,
                      operation: "DELETE",
                      payload: { id: excess.id, deletedAt: now, updatedAt: now },
                      baseUpdatedAt: excess.updatedAt,
                      baseSnapshot: toPlainPayload(excess),
                      changedFields: ["deletedAt"],
                      parentRef: { table: "tutoringClasses", id: cls.id },
                      clientTimestamp: now,
                    });
                    const deletedRow: TutoringSessionRecord = {
                      ...excess,
                      deletedAt: now,
                      updatedAt: now,
                      syncStatus:
                        outboxRes.action === "annihilated" ? "synced" : "pending",
                    };
                    await db.tutoringSessions.put(deletedRow);
                    prunedFutureCount += 1;
                  }

                  // Prevent Phase 2 from backfilling earlier days of this week as overdue
                  if (!weekMap[cls.id]) {
                    weekMap[cls.id] = mondayKey;
                    weekMapDirty = true;
                  }
                }
              }

              // Also prune any orphaned active future scheduled sessions for non-active classes
              for (const ses of allSessions) {
                if (
                  ses.deletedAt !== null ||
                  ses.status !== "scheduled" ||
                  ses.dateKey <= sundayKey ||
                  activeClassMap.has(ses.classId)
                ) {
                  continue;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "tutoringSessions",
                  entityId: ses.id,
                  operation: "DELETE",
                  payload: { id: ses.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: ses.updatedAt,
                  baseSnapshot: toPlainPayload(ses),
                  changedFields: ["deletedAt"],
                  parentRef: { table: "tutoringClasses", id: ses.classId },
                  clientTimestamp: now,
                });
                await db.tutoringSessions.put({
                  ...ses,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                });
                prunedFutureCount += 1;
              }

              // Refresh activeClasses array with inferred recurringSlots
              activeClasses.splice(
                0,
                activeClasses.length,
                ...Array.from(activeClassMap.values()),
              );

              await db.appMeta.put({
                key: APP_META_KEYS.TUTORING_FUTURE_PRUNED_V1,
                value: now,
              });
            }

            // Phase 2: Weekly rollover materialization (only current week Mon–Sun)
            for (const cls of activeClasses) {
              const slots = normalizeRecurringSlots(getClassRecurringSlots(cls));
              if (slots.length === 0) continue;

              const previousWeekKey = weekMap[cls.id];
              if (previousWeekKey === mondayKey) continue;

              // First-ever materialization on this device starts from `today` (never creating
              // phantom overdue sessions); genuine week rollovers cover the full week from Monday.
              const rangeStart = previousWeekKey ? mondayKey : today;
              const clsSessions = sessionsByClass.get(cls.id) ?? [];

              const occupiedDateTimeKeys = new Set<string>();
              const occupiedDates = new Set<string>();
              for (const ses of clsSessions) {
                if (ses.dateKey >= mondayKey && ses.dateKey <= sundayKey) {
                  occupiedDateTimeKeys.add(`${ses.dateKey}@${ses.startTimeHm}`);
                  occupiedDates.add(ses.dateKey);
                }
                if (
                  ses.rescheduledFromDateKey &&
                  ses.rescheduledFromDateKey >= mondayKey &&
                  ses.rescheduledFromDateKey <= sundayKey
                ) {
                  occupiedDates.add(ses.rescheduledFromDateKey);
                }
              }

              for (const dateKey of weekDateKeys) {
                if (dateKey < rangeStart) continue;
                const dow = getDayOfWeekFromDateKey(dateKey);
                for (const slot of slots) {
                  if (slot.dayOfWeek !== dow) continue;
                  const dtKey = `${dateKey}@${slot.startTimeHm}`;
                  if (
                    occupiedDateTimeKeys.has(dtKey) ||
                    occupiedDates.has(dateKey)
                  ) {
                    continue;
                  }

                  const session: TutoringSessionRecord = {
                    id: createSafeId("ses"),
                    classId: cls.id,
                    dateKey,
                    startTimeHm: slot.startTimeHm,
                    durationMin: slot.durationMin,
                    mode: slot.mode,
                    status: "scheduled",
                    makeupDateTimeLabel: null,
                    rescheduledFromDateKey: null,
                    topic: `Buổi học ${cls.subject}`,
                    sessionNote: "",
                    updatedAt: now,
                    syncStatus: "pending",
                    deletedAt: null,
                    hasEverSynced: false,
                  };

                  await db.tutoringSessions.put(session);
                  await enqueueOutboxOp({
                    entityTable: "tutoringSessions",
                    entityId: session.id,
                    operation: "CREATE",
                    payload: toPlainPayload(session),
                    baseUpdatedAt: null,
                    baseSnapshot: null,
                    parentRef: { table: "tutoringClasses", id: cls.id },
                    clientTimestamp: now,
                  });
                  occupiedDateTimeKeys.add(dtKey);
                  createdCurrentWeekCount += 1;
                }
              }

              weekMap[cls.id] = mondayKey;
              weekMapDirty = true;
            }

            if (weekMapDirty) {
              await db.appMeta.put({
                key: APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
                value: weekMap,
              });
            }

            return {
              prunedFutureCount,
              inferredClassesCount,
              createdCurrentWeekCount,
            };
          },
        );

        if (
          result.prunedFutureCount > 0 ||
          result.inferredClassesCount > 0 ||
          result.createdCurrentWeekCount > 0
        ) {
          foregroundSyncEngine.scheduleFlush();
        }
        return result;
      } catch (error) {
        handleWriteError(error);
      }
    })();

    inFlightWeeklySync = run;
    try {
      return await run;
    } finally {
      if (inFlightWeeklySync === run) {
        inFlightWeeklySync = null;
      }
    }
  },

  async generateRecurringSessionsForClass(
    classId: string,
    recurring: RecurringTutoringScheduleInput,
  ): Promise<{ readonly createdCount: number }> {
    if (recurring.daysOfWeek.length === 0) return { createdCount: 0 };
    try {
      const now = nowSynced();
      const createdCount = await db.transaction(
        "rw",
        [db.tutoringClasses, db.tutoringSessions, db.syncOutbox],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null) return 0;

          const existing = await db.tutoringSessions
            .where("[classId+dateKey]")
            .between([classId, Dexie.minKey], [classId, Dexie.maxKey])
            .filter((s) => s.deletedAt === null)
            .toArray();
          const existingDateTimeKeys = new Set(
            existing.map((s) => `${s.dateKey}@${s.startTimeHm}`),
          );

          const daySet = new Set(recurring.daysOfWeek);
          const weeks = Math.max(1, Math.min(4, Math.round(recurring.weeksCount ?? 1)));
          const today = getTodayDateKeyVN(new Date(now));
          let count = 0;

          for (let offset = 0; offset < weeks * 7; offset += 1) {
            const dateKey = addDaysToDateKey(today, offset);
            if (!daySet.has(getDayOfWeekFromDateKey(dateKey))) continue;
            const slotKey = `${dateKey}@${recurring.startTimeHm}`;
            if (existingDateTimeKeys.has(slotKey)) continue;

            const session: TutoringSessionRecord = {
              id: createSafeId("ses"),
              classId,
              dateKey,
              startTimeHm: recurring.startTimeHm,
              durationMin: Math.max(
                30,
                Math.min(240, Math.round(recurring.durationMin)),
              ),
              mode: recurring.mode,
              status: "scheduled",
              makeupDateTimeLabel: null,
              rescheduledFromDateKey: null,
              topic: recurring.topicPrefix?.trim() || `Buổi học ${cls.subject}`,
              sessionNote: "",
              updatedAt: now,
              syncStatus: "pending",
              deletedAt: null,
              hasEverSynced: false,
            };

            await db.tutoringSessions.put(session);
            await enqueueOutboxOp({
              entityTable: "tutoringSessions",
              entityId: session.id,
              operation: "CREATE",
              payload: toPlainPayload(session),
              baseUpdatedAt: null,
              baseSnapshot: null,
              parentRef: { table: "tutoringClasses", id: classId },
              clientTimestamp: now,
            });
            count += 1;
          }

          return count;
        },
      );

      if (createdCount > 0) foregroundSyncEngine.scheduleFlush();
      return { createdCount };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async deleteTutoringClass(
    classId: string,
  ): Promise<{ readonly data: TutoringClassRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const deleted = await db.transaction(
        "rw",
        [
          db.tutoringClasses,
          db.tutoringSessions,
          db.mediaAttachments,
          db.pendingBlobs,
          db.syncOutbox,
        ],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: classId,
            operation: "DELETE",
            payload: { id: classId, deletedAt: now, updatedAt: now },
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: TutoringClassRecord = {
            ...cls,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };
          await db.tutoringClasses.put(softDeleted);

          // Soft-delete upcoming uncompleted sessions belonging to this class
          const childSessions = await db.tutoringSessions
            .where("[classId+dateKey]")
            .between([classId, Dexie.minKey], [classId, Dexie.maxKey])
            .filter((s) => s.deletedAt === null && s.status !== "completed")
            .toArray();

          for (const session of childSessions) {
            const sOutbox = await enqueueOutboxOp({
              entityTable: "tutoringSessions",
              entityId: session.id,
              operation: "DELETE",
              payload: { id: session.id, deletedAt: now, updatedAt: now },
              baseUpdatedAt: session.updatedAt,
              baseSnapshot: toPlainPayload(session),
              changedFields: ["deletedAt"],
              parentRef: { table: "tutoringClasses", id: classId },
              clientTimestamp: now,
            });
            await db.tutoringSessions.put({
              ...session,
              deletedAt: now,
              updatedAt: now,
              syncStatus: sOutbox.action === "annihilated" ? "synced" : "pending",
            });
          }

          await cascadeSoftDeleteChildMediaInTx("tutoringClasses", classId, now, {
            enqueueReadyDelete: outboxRes.action === "annihilated",
          });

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

  async updateTutoringClassProfile(
    classId: string,
    patch: TutoringClassProfilePatch,
  ): Promise<{ readonly data: TutoringClassRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const today = getTodayDateKeyVN(new Date(now));
      const { weekDateKeys, mondayKey, sundayKey } = getWeekBoundsVN(today);
      const updated = await db.transaction(
        "rw",
        [db.tutoringClasses, db.tutoringSessions, db.syncOutbox, db.appMeta],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null) return null;

          const changedFields = (
            Object.keys(patch) as (keyof TutoringClassProfilePatch)[]
          ).filter((key) => patch[key] !== undefined);

          const nextRecurringSlots =
            patch.recurringSlots !== undefined
              ? normalizeRecurringSlots(patch.recurringSlots)
              : cls.recurringSlots;

          const next: TutoringClassRecord = {
            ...cls,
            ...patch,
            studentName:
              patch.studentName !== undefined && patch.studentName.trim().length > 0
                ? patch.studentName.trim()
                : cls.studentName,
            subject:
              patch.subject !== undefined && patch.subject.trim().length > 0
                ? patch.subject.trim()
                : cls.subject,
            phone: patch.phone !== undefined ? patch.phone.trim() : cls.phone,
            feePerSession:
              patch.feePerSession !== undefined
                ? Math.max(0, Math.round(patch.feePerSession))
                : cls.feePerSession,
            cycleLength:
              patch.cycleLength !== undefined
                ? Math.max(1, Math.min(60, Math.round(patch.cycleLength)))
                : cls.cycleLength,
            taughtInCycle:
              patch.taughtInCycle !== undefined
                ? Math.max(0, Math.round(patch.taughtInCycle))
                : cls.taughtInCycle,
            unpaidAmount:
              patch.unpaidAmount !== undefined
                ? Math.max(0, Math.round(patch.unpaidAmount))
                : cls.unpaidAmount,
            recurringSlots: nextRecurringSlots,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringClasses.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: classId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields,
            clientTimestamp: now,
          });

          // When recurringSlots is explicitly edited, synchronize remaining uncompleted
          // `scheduled` sessions of THIS week (today .. Sunday) cleanly without touching
          // completed sessions, makeup sessions, past days, or unrelated manual sessions.
          if (patch.recurringSlots !== undefined) {
            const oldSlots = normalizeRecurringSlots(getClassRecurringSlots(cls));
            const newSlots = nextRecurringSlots ?? [];
            const oldSlotKeys = new Set(
              oldSlots.map((s) => `${s.dayOfWeek}@${s.startTimeHm}`),
            );
            const oldSlotDays = new Set(oldSlots.map((s) => s.dayOfWeek));

            const classSessions = await db.tutoringSessions
              .where("[classId+dateKey]")
              .between([classId, Dexie.minKey], [classId, Dexie.maxKey])
              .filter((s) => s.deletedAt === null)
              .toArray();

            const remainingScheduled = classSessions.filter(
              (s) =>
                s.status === "scheduled" &&
                s.dateKey >= today &&
                s.dateKey <= sundayKey,
            );
            const protectedDates = new Set<string>();
            for (const s of classSessions) {
              if (s.dateKey >= today && s.dateKey <= sundayKey && s.status !== "scheduled") {
                protectedDates.add(s.dateKey);
              }
              if (
                s.rescheduledFromDateKey &&
                s.rescheduledFromDateKey >= today &&
                s.rescheduledFromDateKey <= sundayKey
              ) {
                protectedDates.add(s.rescheduledFromDateKey);
              }
            }

            const matchedSessionIds = new Set<string>();
            for (const dateKey of weekDateKeys) {
              if (dateKey < today) continue;
              const dow = getDayOfWeekFromDateKey(dateKey);
              const desiredOnDay = newSlots.filter((s) => s.dayOfWeek === dow);
              if (desiredOnDay.length === 0) continue;

              const existingOnDay = remainingScheduled.filter(
                (s) => s.dateKey === dateKey && !matchedSessionIds.has(s.id),
              );

              for (const slot of desiredOnDay) {
                const exactMatch = existingOnDay.find(
                  (s) =>
                    !matchedSessionIds.has(s.id) &&
                    s.startTimeHm === slot.startTimeHm,
                );
                const sameDayReusable =
                  exactMatch ??
                  existingOnDay.find(
                    (s) =>
                      !matchedSessionIds.has(s.id) &&
                      (oldSlotKeys.has(`${dow}@${s.startTimeHm}`) ||
                        oldSlotDays.has(dow)),
                  );

                if (sameDayReusable) {
                  matchedSessionIds.add(sameDayReusable.id);
                  const changed: string[] = [];
                  if (sameDayReusable.startTimeHm !== slot.startTimeHm) {
                    changed.push("startTimeHm");
                  }
                  if (sameDayReusable.durationMin !== slot.durationMin) {
                    changed.push("durationMin");
                  }
                  if (sameDayReusable.mode !== slot.mode) {
                    changed.push("mode");
                  }
                  if (changed.length > 0) {
                    const updatedSession: TutoringSessionRecord = {
                      ...sameDayReusable,
                      startTimeHm: slot.startTimeHm,
                      durationMin: slot.durationMin,
                      mode: slot.mode,
                      updatedAt: now,
                      syncStatus: "pending",
                    };
                    await db.tutoringSessions.put(updatedSession);
                    await enqueueOutboxOp({
                      entityTable: "tutoringSessions",
                      entityId: sameDayReusable.id,
                      operation: "UPDATE",
                      payload: toPlainPayload(updatedSession),
                      baseUpdatedAt: sameDayReusable.updatedAt,
                      baseSnapshot: toPlainPayload(sameDayReusable),
                      changedFields: changed,
                      parentRef: { table: "tutoringClasses", id: classId },
                      clientTimestamp: now,
                    });
                  }
                } else if (!protectedDates.has(dateKey)) {
                  const newSession: TutoringSessionRecord = {
                    id: createSafeId("ses"),
                    classId,
                    dateKey,
                    startTimeHm: slot.startTimeHm,
                    durationMin: slot.durationMin,
                    mode: slot.mode,
                    status: "scheduled",
                    makeupDateTimeLabel: null,
                    rescheduledFromDateKey: null,
                    topic: `Buổi học ${next.subject}`,
                    sessionNote: "",
                    updatedAt: now,
                    syncStatus: "pending",
                    deletedAt: null,
                    hasEverSynced: false,
                  };
                  await db.tutoringSessions.put(newSession);
                  await enqueueOutboxOp({
                    entityTable: "tutoringSessions",
                    entityId: newSession.id,
                    operation: "CREATE",
                    payload: toPlainPayload(newSession),
                    baseUpdatedAt: null,
                    baseSnapshot: null,
                    parentRef: { table: "tutoringClasses", id: classId },
                    clientTimestamp: now,
                  });
                }
              }
            }

            // Soft-delete stale uncompleted scheduled sessions from old recurring slots that were removed
            for (const ses of remainingScheduled) {
              if (matchedSessionIds.has(ses.id)) continue;
              const dow = getDayOfWeekFromDateKey(ses.dateKey);
              if (!oldSlotKeys.has(`${dow}@${ses.startTimeHm}`)) continue;
              const outboxRes = await enqueueOutboxOp({
                entityTable: "tutoringSessions",
                entityId: ses.id,
                operation: "DELETE",
                payload: { id: ses.id, deletedAt: now, updatedAt: now },
                baseUpdatedAt: ses.updatedAt,
                baseSnapshot: toPlainPayload(ses),
                changedFields: ["deletedAt"],
                parentRef: { table: "tutoringClasses", id: classId },
                clientTimestamp: now,
              });
              await db.tutoringSessions.put({
                ...ses,
                deletedAt: now,
                updatedAt: now,
                syncStatus:
                  outboxRes.action === "annihilated" ? "synced" : "pending",
              });
            }

            const metaRow = await db.appMeta.get(
              APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
            );
            const weekMap = readMaterializedWeekMap(metaRow?.value);
            weekMap[classId] = mondayKey;
            await db.appMeta.put({
              key: APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
              value: weekMap,
            });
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

  async addTutoringSession(
    input: AddTutoringSessionInput,
  ): Promise<{ readonly data: TutoringSessionRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const created = await db.transaction(
        "rw",
        [db.tutoringClasses, db.tutoringSessions, db.syncOutbox],
        async () => {
          const cls = await db.tutoringClasses.get(input.classId);
          if (!cls || cls.deletedAt !== null) return null;

          const sessionId = createSafeId("ses");
          const session: TutoringSessionRecord = {
            id: sessionId,
            classId: input.classId,
            dateKey: input.dateKey,
            startTimeHm: input.startTimeHm,
            durationMin: Math.max(
              30,
              Math.min(240, Math.round(input.durationMin)),
            ),
            mode: input.mode,
            status: "scheduled",
            makeupDateTimeLabel: null,
            rescheduledFromDateKey: null,
            topic: input.topic.trim() || `Chuyên đề ${cls.subject}`,
            sessionNote: input.sessionNote?.trim() || "",
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
            hasEverSynced: false,
          };

          await db.tutoringSessions.put(session);
          await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
            operation: "CREATE",
            payload: toPlainPayload(session),
            baseUpdatedAt: null,
            baseSnapshot: null,
            parentRef: { table: "tutoringClasses", id: input.classId },
            clientTimestamp: now,
          });
          return session;
        },
      );

      if (!created) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: created, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateTutoringSessionNote(
    sessionId: string,
    sessionNote: string,
    topic?: string,
  ): Promise<{ readonly data: TutoringSessionRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.tutoringSessions, db.syncOutbox],
        async () => {
          const session = await db.tutoringSessions.get(sessionId);
          if (!session || session.deletedAt !== null) return null;

          const hasTopicUpdate = topic !== undefined && topic.trim().length > 0;
          const next: TutoringSessionRecord = {
            ...session,
            sessionNote: sessionNote.trim(),
            topic: hasTopicUpdate ? topic.trim() : session.topic,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringSessions.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: session.updatedAt,
            baseSnapshot: toPlainPayload(session),
            changedFields: hasTopicUpdate
              ? ["sessionNote", "topic"]
              : ["sessionNote"],
            parentRef: { table: "tutoringClasses", id: session.classId },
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

  async updateTutoringSession(
    sessionId: string,
    patch: UpdateTutoringSessionPatch,
  ): Promise<{ readonly data: TutoringSessionRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.tutoringSessions, db.syncOutbox],
        async () => {
          const session = await db.tutoringSessions.get(sessionId);
          if (!session || session.deletedAt !== null) return null;

          const next: TutoringSessionRecord = {
            ...session,
            classId: patch.classId ?? session.classId,
            dateKey: patch.dateKey ?? session.dateKey,
            startTimeHm: patch.startTimeHm ?? session.startTimeHm,
            durationMin:
              patch.durationMin !== undefined
                ? Math.max(30, Math.min(240, Math.round(patch.durationMin)))
                : session.durationMin,
            mode: patch.mode ?? session.mode,
            status: patch.status ?? session.status,
            topic:
              patch.topic !== undefined && patch.topic.trim().length > 0
                ? patch.topic.trim()
                : session.topic,
            sessionNote:
              patch.sessionNote !== undefined
                ? patch.sessionNote.trim()
                : session.sessionNote,
            updatedAt: now,
            syncStatus: "pending",
          };

          const changedFields: string[] = [];
          if (next.classId !== session.classId) changedFields.push("classId");
          if (next.dateKey !== session.dateKey) changedFields.push("dateKey");
          if (next.startTimeHm !== session.startTimeHm) {
            changedFields.push("startTimeHm");
          }
          if (next.durationMin !== session.durationMin) {
            changedFields.push("durationMin");
          }
          if (next.mode !== session.mode) changedFields.push("mode");
          if (next.status !== session.status) changedFields.push("status");
          if (next.topic !== session.topic) changedFields.push("topic");
          if (next.sessionNote !== session.sessionNote) {
            changedFields.push("sessionNote");
          }
          if (changedFields.length === 0) return session;

          await db.tutoringSessions.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: session.updatedAt,
            baseSnapshot: toPlainPayload(session),
            changedFields,
            parentRef: { table: "tutoringClasses", id: next.classId },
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

  async deleteTutoringSession(
    sessionId: string,
  ): Promise<{ readonly data: TutoringSessionRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.tutoringSessions, db.syncOutbox, db.undoJournal],
        async () => {
          const session = await db.tutoringSessions.get(sessionId);
          if (!session || session.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
            operation: "DELETE",
            payload: { id: sessionId, deletedAt: now, updatedAt: now },
            baseUpdatedAt: session.updatedAt,
            baseSnapshot: toPlainPayload(session),
            changedFields: ["deletedAt"],
            parentRef: { table: "tutoringClasses", id: session.classId },
            clientTimestamp: now,
          });

          const softDeleted: TutoringSessionRecord = {
            ...session,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };
          await db.tutoringSessions.put(softDeleted);

          const undoId = await recordUndoEntry({
            label: `Đã xóa ca dạy: ${session.topic}`,
            patches: [
              {
                kind: "field_patch",
                table: "tutoringSessions",
                entityId: sessionId,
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

  /**
   * Atomically marks a scheduled/makeup tutoring session completed, increments
   * taughtInCycle (+1) & unpaidAmount (+feePerSession), and writes a cycleEpoch-guarded
   * numeric_delta undo entry so out-of-order undos never clobber sibling check-ins.
   */
  async completeTutoringSession(
    sessionId: string,
  ): Promise<{ readonly data: CompletedSessionPayload; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [
          db.tutoringSessions,
          db.tutoringClasses,
          db.syncOutbox,
          db.undoJournal,
        ],
        async () => {
          const session = await db.tutoringSessions.get(sessionId);
          if (
            !session ||
            session.deletedAt !== null ||
            session.status === "completed"
          ) {
            return null;
          }

          const cls = await db.tutoringClasses.get(session.classId);
          if (!cls || cls.deletedAt !== null) return null;

          const feeDelta = cls.feePerSession;
          const nextSession: TutoringSessionRecord = {
            ...session,
            status: "completed",
            updatedAt: now,
            syncStatus: "pending",
          };
          const nextClass: TutoringClassRecord = {
            ...cls,
            taughtInCycle: cls.taughtInCycle + 1,
            unpaidAmount: cls.unpaidAmount + feeDelta,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringSessions.put(nextSession);
          await db.tutoringClasses.put(nextClass);

          await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
            operation: "UPDATE",
            payload: toPlainPayload(nextSession),
            baseUpdatedAt: session.updatedAt,
            baseSnapshot: toPlainPayload(session),
            changedFields: ["status"],
            parentRef: { table: "tutoringClasses", id: session.classId },
            clientTimestamp: now,
          });
          await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: cls.id,
            operation: "UPDATE",
            payload: toPlainPayload(nextClass),
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields: ["taughtInCycle", "unpaidAmount"],
            numericDeltas: {
              taughtInCycle: 1,
              unpaidAmount: feeDelta,
            },
            clientTimestamp: now,
          });

          const undoId = await recordUndoEntry({
            label: `Chốt ca dạy: ${cls.studentName}`,
            precondition: {
              table: "tutoringClasses",
              entityId: cls.id,
              field: "cycleEpoch",
              expectedValue: cls.cycleEpoch,
              conflictMessage:
                "Chu kỳ học phí đã được chốt thanh toán — vui lòng hoàn tác giao dịch thu phí trước",
            },
            patches: [
              {
                kind: "field_patch",
                table: "tutoringSessions",
                entityId: sessionId,
                previousFields: { status: session.status },
              },
              {
                kind: "numeric_delta",
                table: "tutoringClasses",
                entityId: cls.id,
                deltas: {
                  taughtInCycle: 1,
                  unpaidAmount: feeDelta,
                },
                minZeroFields: ["taughtInCycle", "unpaidAmount"],
              },
            ],
          });

          return {
            data: { session: nextSession, tutoringClass: nextClass },
            undoId,
          };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async quickCompleteClassSessionToday(
    classId: string,
    todayDateKey: string,
    startTimeHm = "18:30",
    mode: TutoringSessionMode = "Offline",
    topic = "",
  ): Promise<{
    readonly data: CompletedSessionPayload;
    readonly usedExisting: boolean;
    readonly undoId: string;
  } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [
          db.tutoringSessions,
          db.tutoringClasses,
          db.syncOutbox,
          db.undoJournal,
        ],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null) return null;

          const existingScheduled = await db.tutoringSessions
            .where("[classId+dateKey]")
            .equals([classId, todayDateKey])
            .filter(
              (s) => s.deletedAt === null && s.status === "scheduled",
            )
            .first();

          const feeDelta = cls.feePerSession;
          const nextClass: TutoringClassRecord = {
            ...cls,
            taughtInCycle: cls.taughtInCycle + 1,
            unpaidAmount: cls.unpaidAmount + feeDelta,
            updatedAt: now,
            syncStatus: "pending",
          };

          if (existingScheduled) {
            const nextSession: TutoringSessionRecord = {
              ...existingScheduled,
              status: "completed",
              updatedAt: now,
              syncStatus: "pending",
            };

            await db.tutoringSessions.put(nextSession);
            await db.tutoringClasses.put(nextClass);

            await enqueueOutboxOp({
              entityTable: "tutoringSessions",
              entityId: existingScheduled.id,
              operation: "UPDATE",
              payload: toPlainPayload(nextSession),
              baseUpdatedAt: existingScheduled.updatedAt,
              baseSnapshot: toPlainPayload(existingScheduled),
              changedFields: ["status"],
              parentRef: { table: "tutoringClasses", id: cls.id },
              clientTimestamp: now,
            });
            await enqueueOutboxOp({
              entityTable: "tutoringClasses",
              entityId: cls.id,
              operation: "UPDATE",
              payload: toPlainPayload(nextClass),
              baseUpdatedAt: cls.updatedAt,
              baseSnapshot: toPlainPayload(cls),
              changedFields: ["taughtInCycle", "unpaidAmount"],
              numericDeltas: {
                taughtInCycle: 1,
                unpaidAmount: feeDelta,
              },
              clientTimestamp: now,
            });

            const undoId = await recordUndoEntry({
              label: `Chốt ca dạy: ${cls.studentName}`,
              precondition: {
                table: "tutoringClasses",
                entityId: cls.id,
                field: "cycleEpoch",
                expectedValue: cls.cycleEpoch,
                conflictMessage:
                  "Chu kỳ học phí đã được chốt thanh toán — vui lòng hoàn tác giao dịch thu phí trước",
              },
              patches: [
                {
                  kind: "field_patch",
                  table: "tutoringSessions",
                  entityId: existingScheduled.id,
                  previousFields: { status: existingScheduled.status },
                },
                {
                  kind: "numeric_delta",
                  table: "tutoringClasses",
                  entityId: cls.id,
                  deltas: {
                    taughtInCycle: 1,
                    unpaidAmount: feeDelta,
                  },
                  minZeroFields: ["taughtInCycle", "unpaidAmount"],
                },
              ],
            });

            return {
              data: { session: nextSession, tutoringClass: nextClass },
              usedExisting: true,
              undoId,
            };
          }

          const sessionId = createSafeId("ses");
          const adHocSession: TutoringSessionRecord = {
            id: sessionId,
            classId,
            dateKey: todayDateKey,
            startTimeHm,
            durationMin: 90,
            mode,
            status: "completed",
            makeupDateTimeLabel: null,
            rescheduledFromDateKey: null,
            topic: topic.trim() || `Buổi dạy phát sinh — ${cls.subject}`,
            sessionNote: "Chốt nhanh từ QuickCapture",
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
            hasEverSynced: false,
          };

          await db.tutoringSessions.put(adHocSession);
          await db.tutoringClasses.put(nextClass);

          await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
            operation: "CREATE",
            payload: toPlainPayload(adHocSession),
            baseUpdatedAt: null,
            baseSnapshot: null,
            parentRef: { table: "tutoringClasses", id: classId },
            clientTimestamp: now,
          });
          await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: cls.id,
            operation: "UPDATE",
            payload: toPlainPayload(nextClass),
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields: ["taughtInCycle", "unpaidAmount"],
            numericDeltas: {
              taughtInCycle: 1,
              unpaidAmount: feeDelta,
            },
            clientTimestamp: now,
          });

          const undoId = await recordUndoEntry({
            label: `Chốt nhanh ca dạy: ${cls.studentName}`,
            precondition: {
              table: "tutoringClasses",
              entityId: cls.id,
              field: "cycleEpoch",
              expectedValue: cls.cycleEpoch,
              conflictMessage:
                "Chu kỳ học phí đã được chốt thanh toán — vui lòng hoàn tác giao dịch thu phí trước",
            },
            patches: [
              {
                kind: "create_inverse",
                table: "tutoringSessions",
                entityId: sessionId,
              },
              {
                kind: "numeric_delta",
                table: "tutoringClasses",
                entityId: cls.id,
                deltas: {
                  taughtInCycle: 1,
                  unpaidAmount: feeDelta,
                },
                minZeroFields: ["taughtInCycle", "unpaidAmount"],
              },
            ],
          });

          return {
            data: { session: adHocSession, tutoringClass: nextClass },
            usedExisting: false,
            undoId,
          };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async rescheduleTutoringSession(
    sessionId: string,
    targetDateKey: string,
    targetStartTimeHm: string,
    makeupDateTimeLabel: string,
  ): Promise<{ readonly data: TutoringSessionRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.tutoringSessions, db.syncOutbox, db.undoJournal],
        async () => {
          const session = await db.tutoringSessions.get(sessionId);
          if (
            !session ||
            session.deletedAt !== null ||
            session.status === "completed"
          ) {
            return null;
          }

          const next: TutoringSessionRecord = {
            ...session,
            rescheduledFromDateKey:
              session.rescheduledFromDateKey ?? session.dateKey,
            dateKey: targetDateKey,
            startTimeHm: targetStartTimeHm,
            status: "makeup_pending",
            makeupDateTimeLabel,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringSessions.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringSessions",
            entityId: sessionId,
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
          const undoId = await recordUndoEntry({
            label: `Xếp lịch dạy bù: ${makeupDateTimeLabel}`,
            patches: [
              {
                kind: "field_patch",
                table: "tutoringSessions",
                entityId: sessionId,
                previousFields: {
                  dateKey: session.dateKey,
                  startTimeHm: session.startTimeHm,
                  status: session.status,
                  makeupDateTimeLabel: session.makeupDateTimeLabel,
                  rescheduledFromDateKey: session.rescheduledFromDateKey,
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

  async collectTuitionForClass(
    classId: string,
    currentMonthKey: string,
    note = "Gạch nợ chu kỳ học phí",
  ): Promise<{ readonly data: TutoringClassRecord; readonly undoId: string } | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.tutoringClasses, db.syncOutbox, db.undoJournal],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null || cls.unpaidAmount <= 0) {
            return null;
          }

          const paymentId = createSafeId("pay");
          const paidAmount = cls.unpaidAmount;
          const sessionsCovered =
            cls.feePerSession > 0
              ? Math.round(paidAmount / cls.feePerSession)
              : cls.taughtInCycle;
          const nextCycleEpoch = cls.cycleEpoch + 1;

          const paymentRecord: TuitionPaymentRecord = {
            id: paymentId,
            paidAt: now,
            monthKey: currentMonthKey,
            amount: paidAmount,
            sessionsCovered,
            cycleEpoch: nextCycleEpoch,
            note,
          };

          const prevCollected = cls.collectedByMonth[currentMonthKey] ?? 0;
          const nextCollectedByMonth: Record<string, number> = {
            ...cls.collectedByMonth,
            [currentMonthKey]: prevCollected + paidAmount,
          };

          const next: TutoringClassRecord = {
            ...cls,
            unpaidAmount: 0,
            taughtInCycle: 0,
            cycleEpoch: nextCycleEpoch,
            collectedByMonth: nextCollectedByMonth,
            paymentHistory: [paymentRecord, ...cls.paymentHistory],
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringClasses.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: classId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields: [
              "unpaidAmount",
              "taughtInCycle",
              "cycleEpoch",
              "collectedByMonth",
              "paymentHistory",
            ],
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: `Đã nhận học phí: ${cls.studentName}`,
            precondition: {
              table: "tutoringClasses",
              entityId: classId,
              field: "cycleEpoch",
              expectedValue: nextCycleEpoch,
              conflictMessage:
                "Chu kỳ học phí đã có thay đổi mới hơn — không thể hoàn tác giao dịch gạch nợ này.",
            },
            patches: [
              {
                kind: "field_patch",
                table: "tutoringClasses",
                entityId: classId,
                previousFields: {
                  unpaidAmount: cls.unpaidAmount,
                  taughtInCycle: cls.taughtInCycle,
                  cycleEpoch: cls.cycleEpoch,
                  collectedByMonth: cls.collectedByMonth,
                  paymentHistory: cls.paymentHistory,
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

  async saveLessonLog(
    classId: string,
    input: SaveLessonLogInput,
  ): Promise<{ readonly data: TutoringClassRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.tutoringClasses, db.syncOutbox],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null) return null;

          const trimmedHomework = input.homework.trim();
          const entry: LessonLogEntry = {
            id: createSafeId("log"),
            dateKey: input.dateKey,
            topic: input.topic.trim() || "Tổng hợp kiến thức buổi học",
            understanding: input.understanding,
            homework: trimmedHomework,
            createdAt: now,
          };

          const next: TutoringClassRecord = {
            ...cls,
            understanding: input.understanding,
            nextHomework: trimmedHomework || cls.nextHomework,
            lessonLogs: [entry, ...cls.lessonLogs],
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringClasses.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: classId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields:
              trimmedHomework.length > 0
                ? ["understanding", "nextHomework", "lessonLogs"]
                : ["understanding", "lessonLogs"],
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

  async deleteLessonLog(
    classId: string,
    logId: string,
  ): Promise<{ readonly data: TutoringClassRecord; readonly undoId: null } | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.tutoringClasses, db.syncOutbox],
        async () => {
          const cls = await db.tutoringClasses.get(classId);
          if (!cls || cls.deletedAt !== null) return null;

          const nextLogs = cls.lessonLogs.filter((l) => l.id !== logId);
          if (nextLogs.length === cls.lessonLogs.length) return cls;

          const next: TutoringClassRecord = {
            ...cls,
            lessonLogs: nextLogs,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.tutoringClasses.put(next);
          await enqueueOutboxOp({
            entityTable: "tutoringClasses",
            entityId: classId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: cls.updatedAt,
            baseSnapshot: toPlainPayload(cls),
            changedFields: ["lessonLogs"],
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
