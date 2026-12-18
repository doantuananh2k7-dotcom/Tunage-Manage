import Dexie from "dexie";
import {
  cascadeSoftDeleteChildMediaInTx,
  enqueueOutboxOp,
  recordUndoEntry,
} from "@/db/journal-ops";
import { createDefaultDailyVitalsRecord } from "@/db/seed";
import { db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  DailyVitalsRecord,
  ExpenseRecord,
  TimeBlockRecord,
} from "@/db/tanage-db";
import {
  addDaysToDateKey,
  formatMinutesToHm,
  getCurrentTimeMinutesVN,
  getMonthKeyFromDateKey,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type { TimeBlockCategory } from "@/types/domain";

export interface RoutineOverviewData {
  readonly dateKey: string;
  readonly monthKey: string;
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly allTimeBlocks: readonly TimeBlockRecord[];
  readonly expenses: readonly ExpenseRecord[];
  readonly vitals: DailyVitalsRecord;
}

export interface AddTimeBlockInput {
  readonly dateKey: string;
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly title: string;
  readonly category: TimeBlockCategory;
  readonly note?: string;
}

export interface UpdateTimeBlockPatch {
  readonly dateKey?: string;
  readonly startTimeHm?: string;
  readonly durationMin?: number;
  readonly title?: string;
  readonly category?: TimeBlockCategory;
  readonly note?: string;
  readonly completed?: boolean;
}

export interface AddExpenseInput {
  readonly dateKey: string;
  readonly amount: number;
  readonly category: string;
  readonly note: string;
}

export interface UpdateExpensePatch {
  readonly dateKey?: string;
  readonly amount?: number;
  readonly category?: string;
  readonly note?: string;
}

export interface UpdateBudgetsInput {
  readonly dailyBudget: number;
  readonly monthlyBudget: number;
}

export interface RepoMutationResult<T> {
  readonly data: T;
  readonly undoId: string | null;
}

function handleWriteError(error: unknown): never {
  if (isQuotaExceededError(error)) {
    storageGuard.reportQuotaError(error);
  }
  throw error;
}

export const routineRepo = {
  async readTimeBlocksByDate(dateKey: string): Promise<TimeBlockRecord[]> {
    return db.timeBlocks
      .where("[dateKey+order]")
      .between([dateKey, Dexie.minKey], [dateKey, Dexie.maxKey])
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readAllTimeBlocks(): Promise<TimeBlockRecord[]> {
    return db.timeBlocks
      .orderBy("[dateKey+order]")
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readExpensesByDate(dateKey: string): Promise<ExpenseRecord[]> {
    return db.expenses
      .where("[dateKey+createdAt]")
      .between([dateKey, Dexie.minKey], [dateKey, Dexie.maxKey])
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readExpensesByMonth(monthKey: string): Promise<ExpenseRecord[]> {
    const rows = await db.expenses
      .where("monthKey")
      .equals(monthKey)
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  },

  async readAllExpenses(): Promise<ExpenseRecord[]> {
    const rows = await db.expenses
      .orderBy("updatedAt")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  },

  async readDailyVitals(dateKey: string): Promise<DailyVitalsRecord> {
    const found = await db.dailyVitals.get(dateKey);
    if (!found || found.deletedAt !== null) {
      return createDefaultDailyVitalsRecord(dateKey);
    }
    return found;
  },

  async readRoutineOverview(dateKey: string): Promise<RoutineOverviewData> {
    const monthKey = getMonthKeyFromDateKey(dateKey);
    const [timeBlocks, allTimeBlocks, expenses, vitals] = await Promise.all([
      this.readTimeBlocksByDate(dateKey),
      this.readAllTimeBlocks(),
      this.readAllExpenses(),
      this.readDailyVitals(dateKey),
    ]);
    return {
      dateKey,
      monthKey,
      timeBlocks,
      allTimeBlocks,
      expenses,
      vitals,
    };
  },

  async addTimeBlock(
    input: AddTimeBlockInput,
  ): Promise<RepoMutationResult<TimeBlockRecord>> {
    try {
      const now = nowSynced();
      const blockId = createSafeId("tb");

      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const sameDayBlocks = await db.timeBlocks
            .where("[dateKey+order]")
            .between(
              [input.dateKey, Dexie.minKey],
              [input.dateKey, Dexie.maxKey],
            )
            .filter((b) => b.deletedAt === null)
            .toArray();

          const maxOrder = sameDayBlocks.reduce(
            (acc, item) => Math.max(acc, item.order),
            -1,
          );

          const record: TimeBlockRecord = {
            id: blockId,
            dateKey: input.dateKey,
            order: maxOrder + 1,
            startTimeHm: input.startTimeHm,
            durationMin: Math.max(
              15,
              Math.min(480, Math.round(input.durationMin)),
            ),
            title: input.title.trim(),
            category: input.category,
            completed: false,
            note: input.note?.trim() || undefined,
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
          const undoId = await recordUndoEntry({
            label: `Thêm khung giờ: ${record.title}`,
            patches: [
              {
                kind: "create_inverse",
                table: "timeBlocks",
                entityId: blockId,
              },
            ],
          });

          return { data: record, undoId };
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async toggleTimeBlockCompleted(
    blockId: string,
  ): Promise<RepoMutationResult<TimeBlockRecord> | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          const prevCompleted = target.completed;
          const updated: TimeBlockRecord = {
            ...target,
            completed: !prevCompleted,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.timeBlocks.put(updated);
          await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["completed"],
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: prevCompleted ? "Mở lại khung giờ" : "Hoàn thành khung giờ",
            patches: [
              {
                kind: "field_patch",
                table: "timeBlocks",
                entityId: blockId,
                previousFields: { completed: prevCompleted },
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

  async reorderTimeBlocksForDate(
    dateKey: string,
    orderedIds: readonly string[],
  ): Promise<RepoMutationResult<readonly TimeBlockRecord[]>> {
    try {
      const now = nowSynced();
      const orderMap = new Map<string, number>();
      orderedIds.forEach((id, idx) => {
        orderMap.set(id, idx);
      });

      const updatedBlocks = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox],
        async () => {
          const existing = await db.timeBlocks
            .where("[dateKey+order]")
            .between([dateKey, Dexie.minKey], [dateKey, Dexie.maxKey])
            .filter((b) => b.deletedAt === null)
            .toArray();

          const changed: TimeBlockRecord[] = [];
          for (const block of existing) {
            const nextOrder = orderMap.get(block.id);
            if (nextOrder === undefined || nextOrder === block.order) continue;
            const nextBlock: TimeBlockRecord = {
              ...block,
              order: nextOrder,
              updatedAt: now,
              syncStatus: "pending",
            };
            await db.timeBlocks.put(nextBlock);
            await enqueueOutboxOp({
              entityTable: "timeBlocks",
              entityId: nextBlock.id,
              operation: "UPDATE",
              payload: toPlainPayload(nextBlock),
              baseUpdatedAt: block.updatedAt,
              baseSnapshot: toPlainPayload(block),
              changedFields: ["order"],
              clientTimestamp: now,
            });
            changed.push(nextBlock);
          }

          return existing
            .map((b) => {
              const nextOrder = orderMap.get(b.id);
              return nextOrder !== undefined ? { ...b, order: nextOrder } : b;
            })
            .sort((a, b) => a.order - b.order);
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: updatedBlocks, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async rescheduleTimeBlock(
    blockId: string,
    mode: "plus15" | "plus30" | "evening" | "tomorrow",
  ): Promise<
    (RepoMutationResult<TimeBlockRecord> & { readonly summary: string }) | null
  > {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          let nextDateKey = target.dateKey;
          let nextStartTimeHm = target.startTimeHm;
          let needsTailOrder = false;

          if (mode === "plus15" || mode === "plus30") {
            const delta = mode === "plus15" ? 15 : 30;
            const newStartMin = parseHmToMinutes(target.startTimeHm) + delta;
            if (newStartMin >= 1440) {
              nextDateKey = addDaysToDateKey(target.dateKey, 1);
              nextStartTimeHm = formatMinutesToHm(newStartMin % 1440);
              needsTailOrder = true;
            } else {
              nextStartTimeHm = formatMinutesToHm(newStartMin);
            }
          } else if (mode === "evening") {
            const nowMin = getCurrentTimeMinutesVN();
            if (nowMin < 19 * 60 + 30) {
              nextStartTimeHm = "19:30";
            } else if (nowMin < 21 * 60) {
              nextStartTimeHm = "21:00";
            } else {
              nextDateKey = addDaysToDateKey(target.dateKey, 1);
              nextStartTimeHm = "08:00";
              needsTailOrder = true;
            }
          } else {
            nextDateKey = addDaysToDateKey(target.dateKey, 1);
            nextStartTimeHm = target.startTimeHm;
            needsTailOrder = true;
          }

          let nextOrder = target.order;
          if (needsTailOrder) {
            const targetDayBlocks = await db.timeBlocks
              .where("[dateKey+order]")
              .between([nextDateKey, Dexie.minKey], [nextDateKey, Dexie.maxKey])
              .filter((b) => b.deletedAt === null && b.id !== blockId)
              .toArray();
            const maxOrder = targetDayBlocks.reduce(
              (acc, b) => Math.max(acc, b.order),
              -1,
            );
            nextOrder = maxOrder + 1;
          }

          const updated: TimeBlockRecord = {
            ...target,
            dateKey: nextDateKey,
            startTimeHm: nextStartTimeHm,
            order: nextOrder,
            updatedAt: now,
            syncStatus: "pending",
          };

          const changedFields: string[] = [];
          if (nextDateKey !== target.dateKey) changedFields.push("dateKey");
          if (nextStartTimeHm !== target.startTimeHm) {
            changedFields.push("startTimeHm");
          }
          if (nextOrder !== target.order) changedFields.push("order");
          if (changedFields.length === 0) changedFields.push("startTimeHm");

          await db.timeBlocks.put(updated);
          await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields,
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: `Dời lịch: ${target.title}`,
            patches: [
              {
                kind: "field_patch",
                table: "timeBlocks",
                entityId: blockId,
                previousFields: {
                  dateKey: target.dateKey,
                  startTimeHm: target.startTimeHm,
                  order: target.order,
                },
              },
            ],
          });

          const summary =
            nextDateKey !== target.dateKey
              ? `Đã dời sang ${nextStartTimeHm} ngày mai`
              : `Đã dời sang ${nextStartTimeHm}`;

          return { data: updated, undoId, summary };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateTimeBlock(
    blockId: string,
    patch: UpdateTimeBlockPatch,
  ): Promise<RepoMutationResult<TimeBlockRecord> | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          const nextDateKey = patch.dateKey ?? target.dateKey;
          let nextOrder = target.order;
          if (nextDateKey !== target.dateKey) {
            const targetDayBlocks = await db.timeBlocks
              .where("[dateKey+order]")
              .between([nextDateKey, Dexie.minKey], [nextDateKey, Dexie.maxKey])
              .filter((b) => b.deletedAt === null && b.id !== blockId)
              .toArray();
            nextOrder =
              targetDayBlocks.reduce((acc, b) => Math.max(acc, b.order), -1) + 1;
          }

          const nextTitle =
            patch.title !== undefined && patch.title.trim().length > 0
              ? patch.title.trim()
              : target.title;
          const nextDuration =
            patch.durationMin !== undefined
              ? Math.max(15, Math.min(720, Math.round(patch.durationMin)))
              : target.durationMin;
          const nextNote =
            patch.note !== undefined
              ? patch.note.trim() || undefined
              : target.note;

          const next: TimeBlockRecord = {
            ...target,
            dateKey: nextDateKey,
            order: nextOrder,
            startTimeHm: patch.startTimeHm ?? target.startTimeHm,
            durationMin: nextDuration,
            title: nextTitle,
            category: patch.category ?? target.category,
            completed: patch.completed ?? target.completed,
            note: nextNote,
            updatedAt: now,
            syncStatus: "pending",
          };

          const changedFields: string[] = [];
          if (next.dateKey !== target.dateKey) changedFields.push("dateKey");
          if (next.order !== target.order) changedFields.push("order");
          if (next.startTimeHm !== target.startTimeHm) {
            changedFields.push("startTimeHm");
          }
          if (next.durationMin !== target.durationMin) {
            changedFields.push("durationMin");
          }
          if (next.title !== target.title) changedFields.push("title");
          if (next.category !== target.category) changedFields.push("category");
          if (next.completed !== target.completed) {
            changedFields.push("completed");
          }
          if (next.note !== target.note) changedFields.push("note");
          if (changedFields.length === 0) return target;

          await db.timeBlocks.put(next);
          await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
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

  async deleteTimeBlock(
    blockId: string,
  ): Promise<RepoMutationResult<TimeBlockRecord> | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "DELETE",
            payload: {
              id: blockId,
              deletedAt: now,
              updatedAt: now,
            },
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: TimeBlockRecord = {
            ...target,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };

          await db.timeBlocks.put(softDeleted);
          const undoId = await recordUndoEntry({
            label: `Đã xóa khung giờ: ${target.title}`,
            patches: [
              {
                kind: "field_patch",
                table: "timeBlocks",
                entityId: blockId,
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

  async addExpense(
    input: AddExpenseInput,
  ): Promise<RepoMutationResult<ExpenseRecord> | null> {
    const cleanAmount = Math.round(input.amount);
    if (
      !Number.isFinite(cleanAmount) ||
      cleanAmount < 1_000 ||
      cleanAmount > 500_000_000
    ) {
      return null;
    }

    try {
      const now = nowSynced();
      const expenseId = createSafeId("exp");
      const record: ExpenseRecord = {
        id: expenseId,
        dateKey: input.dateKey,
        monthKey: getMonthKeyFromDateKey(input.dateKey),
        amount: cleanAmount,
        category: input.category.trim() || "Sinh hoạt",
        note: input.note.trim() || input.category.trim() || "Chi tiêu nhanh",
        createdAt: now,
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      const undoId = await db.transaction(
        "rw",
        [db.expenses, db.syncOutbox, db.undoJournal],
        async () => {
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
          return recordUndoEntry({
            label: `Chi tiêu ${record.note}`,
            patches: [
              {
                kind: "create_inverse",
                table: "expenses",
                entityId: expenseId,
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

  async updateExpense(
    expenseId: string,
    patch: UpdateExpensePatch,
  ): Promise<RepoMutationResult<ExpenseRecord> | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.expenses, db.syncOutbox],
        async () => {
          const target = await db.expenses.get(expenseId);
          if (!target || target.deletedAt !== null) return null;

          const nextDateKey = patch.dateKey ?? target.dateKey;
          const nextMonthKey = getMonthKeyFromDateKey(nextDateKey);
          const rawAmount =
            patch.amount !== undefined ? Math.round(patch.amount) : target.amount;
          if (!Number.isFinite(rawAmount) || rawAmount < 1_000 || rawAmount > 500_000_000) {
            return null;
          }

          const nextCategory =
            patch.category !== undefined && patch.category.trim().length > 0
              ? patch.category.trim()
              : target.category;
          const nextNote =
            patch.note !== undefined
              ? patch.note.trim() || nextCategory
              : target.note;

          const next: ExpenseRecord = {
            ...target,
            dateKey: nextDateKey,
            monthKey: nextMonthKey,
            amount: rawAmount,
            category: nextCategory,
            note: nextNote,
            updatedAt: now,
            syncStatus: "pending",
          };

          const changedFields: string[] = [];
          if (next.dateKey !== target.dateKey) changedFields.push("dateKey");
          if (next.monthKey !== target.monthKey) changedFields.push("monthKey");
          if (next.amount !== target.amount) changedFields.push("amount");
          if (next.category !== target.category) changedFields.push("category");
          if (next.note !== target.note) changedFields.push("note");
          if (changedFields.length === 0) return target;

          await db.expenses.put(next);
          await enqueueOutboxOp({
            entityTable: "expenses",
            entityId: expenseId,
            operation: "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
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

  async deleteExpense(
    expenseId: string,
  ): Promise<RepoMutationResult<ExpenseRecord> | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [
          db.expenses,
          db.mediaAttachments,
          db.pendingBlobs,
          db.syncOutbox,
          db.undoJournal,
        ],
        async () => {
          const target = await db.expenses.get(expenseId);
          if (!target || target.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "expenses",
            entityId: expenseId,
            operation: "DELETE",
            payload: {
              id: expenseId,
              deletedAt: now,
              updatedAt: now,
            },
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: ExpenseRecord = {
            ...target,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
            hasEverSynced: target.hasEverSynced ?? false,
          };

          await db.expenses.put(softDeleted);

          // Cascade cleanup: abort/purge pending_upload media & soft-delete ready media with Undo patches
          const mediaCascade = await cascadeSoftDeleteChildMediaInTx(
            "expenses",
            expenseId,
            now,
            { enqueueReadyDelete: outboxRes.action === "annihilated" },
          );

          const undoId = await recordUndoEntry({
            label: `Xóa khoản chi: ${target.note}`,
            patches: [
              // Put child media restore patches first so reverse unwind restores parent first
              ...mediaCascade.undoPatches,
              {
                kind: "field_patch",
                table: "expenses",
                entityId: expenseId,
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

  async addWaterMl(
    dateKey: string,
    deltaMl: number,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox, db.undoJournal],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? existing
              : createDefaultDailyVitalsRecord(dateKey, now);

          const nextWater = Math.max(0, Math.min(10_000, base.waterMl + deltaMl));
          const appliedDelta = nextWater - base.waterMl;

          const updated: DailyVitalsRecord = {
            ...base,
            id: dateKey,
            dateKey,
            waterMl: nextWater,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(updated);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : existing.deletedAt !== null
                ? ["waterMl", "deletedAt"]
                : ["waterMl"],
            numericDeltas: isNew ? undefined : { waterMl: appliedDelta },
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label:
              appliedDelta >= 0
                ? `Nước uống +${appliedDelta}ml`
                : `Nước uống ${appliedDelta}ml`,
            patches: [
              {
                kind: "numeric_delta",
                table: "dailyVitals",
                entityId: dateKey,
                deltas: { waterMl: appliedDelta },
                minZeroFields: ["waterMl"],
              },
            ],
          });

          return { data: updated, undoId };
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async adjustSleepHours(
    dateKey: string,
    deltaHours: number,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? existing
              : createDefaultDailyVitalsRecord(dateKey, now);

          const nextSleep = Math.max(
            0,
            Math.min(24, Math.round((base.sleepHours + deltaHours) * 2) / 2),
          );

          const next: DailyVitalsRecord = {
            ...base,
            id: dateKey,
            dateKey,
            sleepHours: nextSleep,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : existing.deletedAt !== null
                ? ["sleepHours", "deletedAt"]
                : ["sleepHours"],
            clientTimestamp: now,
          });
          return next;
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async toggleWorkoutDone(
    dateKey: string,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? existing
              : createDefaultDailyVitalsRecord(dateKey, now);

          const nextDone = !base.workoutDone;
          const nextStreak = nextDone
            ? base.streakDays + 1
            : Math.max(0, base.streakDays - 1);

          const next: DailyVitalsRecord = {
            ...base,
            id: dateKey,
            dateKey,
            workoutDone: nextDone,
            streakDays: nextStreak,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : existing.deletedAt !== null
                ? ["workoutDone", "streakDays", "deletedAt"]
                : ["workoutDone", "streakDays"],
            clientTimestamp: now,
          });
          return next;
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateBudgets(
    dateKey: string,
    input: UpdateBudgetsInput,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const safeDaily = Math.max(10_000, Math.min(50_000_000, Math.round(input.dailyBudget)));
      const safeMonthly = Math.max(
        safeDaily,
        Math.min(500_000_000, Math.round(input.monthlyBudget)),
      );

      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? existing
              : createDefaultDailyVitalsRecord(dateKey, now);

          const next: DailyVitalsRecord = {
            ...base,
            id: dateKey,
            dateKey,
            dailyBudget: safeDaily,
            monthlyBudget: safeMonthly,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : existing.deletedAt !== null
                ? ["dailyBudget", "monthlyBudget", "deletedAt"]
                : ["dailyBudget", "monthlyBudget"],
            clientTimestamp: now,
          });
          return next;
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  /**
   * Idempotent Pomodoro Focus Credit Bridge (cross-tab & crash-safe):
   * Atomically checks `appMeta.get("credited_pomo:" + sessionId)` inside the SAME
   * Dexie rw transaction that increments `dailyVitals.focusMinutes` for `dateKey`.
   */
  async creditCompletedFocusMinutes(
    dateKey: string,
    minutes: number,
    sessionId: string,
  ): Promise<{
    readonly credited: boolean;
    readonly minutesAdded: number;
    readonly data: DailyVitalsRecord | null;
  }> {
    const safeMinutes = Math.max(1, Math.round(minutes));
    const creditKey = `credited_pomo:${sessionId}`;

    try {
      const now = nowSynced();
      const outcome = await db.transaction(
        "rw",
        [db.appMeta, db.dailyVitals, db.syncOutbox],
        async () => {
          const alreadyCredited = await db.appMeta.get(creditKey);
          if (alreadyCredited) {
            return {
              credited: false,
              minutesAdded: 0,
              data: null,
            };
          }

          await db.appMeta.put({ key: creditKey, value: now });

          const existing = await db.dailyVitals.get(dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? existing
              : createDefaultDailyVitalsRecord(dateKey, now);

          const updated: DailyVitalsRecord = {
            ...base,
            id: dateKey,
            dateKey,
            focusMinutes: base.focusMinutes + safeMinutes,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(updated);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : existing.deletedAt !== null
                ? ["focusMinutes", "deletedAt"]
                : ["focusMinutes"],
            numericDeltas: isNew ? undefined : { focusMinutes: safeMinutes },
            clientTimestamp: now,
          });

          return {
            credited: true,
            minutesAdded: safeMinutes,
            data: updated,
          };
        },
      );

      if (outcome.credited) {
        foregroundSyncEngine.scheduleFlush();
      }
      return outcome;
    } catch (error) {
      handleWriteError(error);
    }
  },
};
