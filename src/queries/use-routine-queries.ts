import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import type {
  DailyVitalsRecord,
  ExpenseRecord,
  TimeBlockRecord,
} from "@/db/tanage-db";
import { getMonthKeyFromDateKey } from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import { tanageKeys, tanageMutationKeys } from "@/queries/query-keys";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { routineRepo } from "@/repositories/routine-repo";
import type {
  AddExpenseInput,
  AddTimeBlockInput,
  RoutineOverviewData,
  UpdateBudgetsInput,
  UpdateExpensePatch,
  UpdateTimeBlockPatch,
} from "@/repositories/routine-repo";

type OverviewSnapshot = readonly [QueryKey, RoutineOverviewData | undefined][];

interface RoutineMutationContext {
  readonly previousOverviews: OverviewSnapshot;
}

export function useRoutineOverviewQuery(dateKey: string) {
  return useQuery({
    queryKey: tanageKeys.routine.overview(dateKey),
    queryFn: () => routineRepo.readRoutineOverview(dateKey),
  });
}

export function useAllTimeBlocksQuery(enabled = true) {
  return useQuery({
    queryKey: tanageKeys.routine.allTimeBlocks(),
    queryFn: () => routineRepo.readAllTimeBlocks(),
    enabled,
  });
}

export function useAllExpensesQuery(enabled = true) {
  return useQuery({
    queryKey: tanageKeys.routine.allExpenses(),
    queryFn: () => routineRepo.readAllExpenses(),
    enabled,
  });
}

export function useDailyVitalsQuery(dateKey: string) {
  return useQuery({
    queryKey: tanageKeys.routine.vitals(dateKey),
    queryFn: () => routineRepo.readDailyVitals(dateKey),
  });
}

export function useAddExpenseMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.addExpense>>,
    Error,
    AddExpenseInput & { readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: (input) => routineRepo.addExpense(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      const cleanAmount = Math.round(input.amount);
      if (Number.isFinite(cleanAmount) && cleanAmount >= 1_000) {
        const now = Date.now();
        const optimisticExpense: ExpenseRecord = {
          id: createSafeId("opt_exp"),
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

        queryClient.setQueriesData<RoutineOverviewData>(
          { queryKey: ["tanage", "routine", "overview"] },
          (old) =>
            old
              ? {
                  ...old,
                  expenses: [optimisticExpense, ...old.expenses],
                }
              : old,
        );
      }

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã ghi chi tiêu: ${res.data.note}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useUpdateExpenseMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.updateExpense>>,
    Error,
    { readonly expenseId: string; readonly patch: UpdateExpensePatch }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ expenseId, patch }) =>
      routineRepo.updateExpense(expenseId, patch),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useDeleteExpenseMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.deleteExpense>>,
    Error,
    { readonly expenseId: string; readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ expenseId }) => routineRepo.deleteExpense(expenseId),
    onMutate: async ({ expenseId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      queryClient.setQueriesData<RoutineOverviewData>(
        { queryKey: ["tanage", "routine", "overview"] },
        (old) =>
          old
            ? {
                ...old,
                expenses: old.expenses.filter((e) => e.id !== expenseId),
              }
            : old,
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã xóa khoản chi: ${res.data.note}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
        void queryClient.invalidateQueries({ queryKey: tanageKeys.media.all });
      }
    },
  });
}

export function useUpdateBudgetsMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.updateBudgets>>,
    Error,
    { readonly dateKey: string; readonly input: UpdateBudgetsInput }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, input }) =>
      routineRepo.updateBudgets(dateKey, input),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useAddWaterMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.addWaterMl>>,
    Error,
    { readonly dateKey: string; readonly deltaMl: number; readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, deltaMl }) =>
      routineRepo.addWaterMl(dateKey, deltaMl),
    onMutate: async ({ dateKey, deltaMl }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      queryClient.setQueryData<RoutineOverviewData>(
        tanageKeys.routine.overview(dateKey),
        (old) => {
          if (!old) return old;
          return {
            ...old,
            vitals: {
              ...old.vitals,
              waterMl: Math.max(0, Math.min(10_000, old.vitals.waterMl + deltaMl)),
            },
          };
        },
      );
      queryClient.setQueryData<DailyVitalsRecord>(
        tanageKeys.routine.vitals(dateKey),
        (old) =>
          old
            ? {
                ...old,
                waterMl: Math.max(0, Math.min(10_000, old.waterMl + deltaMl)),
              }
            : old,
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSuccess: (res, vars) => {
      if (!vars.silentToast) {
        const msg =
          vars.deltaMl >= 0
            ? `Đã thêm +${vars.deltaMl}ml nước`
            : `Đã giảm ${Math.abs(vars.deltaMl)}ml nước`;
        showOptimisticUndoToast(msg, res.undoId, (id) =>
          undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useAdjustSleepMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.adjustSleepHours>>,
    Error,
    { readonly dateKey: string; readonly deltaHours: number },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, deltaHours }) =>
      routineRepo.adjustSleepHours(dateKey, deltaHours),
    onMutate: async ({ dateKey, deltaHours }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      queryClient.setQueryData<RoutineOverviewData>(
        tanageKeys.routine.overview(dateKey),
        (old) => {
          if (!old) return old;
          const nextSleep = Math.max(
            0,
            Math.min(24, Math.round((old.vitals.sleepHours + deltaHours) * 2) / 2),
          );
          return {
            ...old,
            vitals: { ...old.vitals, sleepHours: nextSleep },
          };
        },
      );
      queryClient.setQueryData<DailyVitalsRecord>(
        tanageKeys.routine.vitals(dateKey),
        (old) => {
          if (!old) return old;
          const nextSleep = Math.max(
            0,
            Math.min(24, Math.round((old.sleepHours + deltaHours) * 2) / 2),
          );
          return { ...old, sleepHours: nextSleep };
        },
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useToggleWorkoutMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.toggleWorkoutDone>>,
    Error,
    { readonly dateKey: string },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey }) => routineRepo.toggleWorkoutDone(dateKey),
    onMutate: async ({ dateKey }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      queryClient.setQueryData<RoutineOverviewData>(
        tanageKeys.routine.overview(dateKey),
        (old) => {
          if (!old) return old;
          const nextDone = !old.vitals.workoutDone;
          return {
            ...old,
            vitals: {
              ...old.vitals,
              workoutDone: nextDone,
              streakDays: nextDone
                ? old.vitals.streakDays + 1
                : Math.max(0, old.vitals.streakDays - 1),
            } satisfies DailyVitalsRecord,
          };
        },
      );
      queryClient.setQueryData<DailyVitalsRecord>(
        tanageKeys.routine.vitals(dateKey),
        (old) => {
          if (!old) return old;
          const nextDone = !old.workoutDone;
          return {
            ...old,
            workoutDone: nextDone,
            streakDays: nextDone
              ? old.streakDays + 1
              : Math.max(0, old.streakDays - 1),
          };
        },
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useAddTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.addTimeBlock>>,
    Error,
    AddTimeBlockInput & { readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: (input) => routineRepo.addTimeBlock(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      const now = Date.now();
      queryClient.setQueryData<RoutineOverviewData>(
        tanageKeys.routine.overview(input.dateKey),
        (old) => {
          if (!old) return old;
          const maxOrder = old.timeBlocks.reduce(
            (acc, b) => Math.max(acc, b.order),
            -1,
          );
          const optimisticBlock: TimeBlockRecord = {
            id: createSafeId("opt_tb"),
            dateKey: input.dateKey,
            order: maxOrder + 1,
            startTimeHm: input.startTimeHm,
            durationMin: Math.max(15, Math.min(480, Math.round(input.durationMin))),
            title: input.title.trim(),
            category: input.category,
            completed: false,
            note: input.note?.trim() || undefined,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
            hasEverSynced: false,
          };
          return {
            ...old,
            timeBlocks: [...old.timeBlocks, optimisticBlock],
            allTimeBlocks: [...old.allTimeBlocks, optimisticBlock],
          };
        },
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSuccess: (res, vars) => {
      if (!vars.silentToast) {
        showOptimisticUndoToast(
          `Đã thêm lịch: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useUpdateTimeBlockMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.updateTimeBlock>>,
    Error,
    { readonly blockId: string; readonly patch: UpdateTimeBlockPatch }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId, patch }) =>
      routineRepo.updateTimeBlock(blockId, patch),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useDeleteTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.deleteTimeBlock>>,
    Error,
    { readonly blockId: string; readonly silentToast?: boolean }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId }) => routineRepo.deleteTimeBlock(blockId),
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã xóa: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useToggleTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.toggleTimeBlockCompleted>>,
    Error,
    { readonly blockId: string; readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId }) => routineRepo.toggleTimeBlockCompleted(blockId),
    onMutate: async ({ blockId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      queryClient.setQueriesData<RoutineOverviewData>(
        { queryKey: ["tanage", "routine", "overview"] },
        (old) =>
          old
            ? {
                ...old,
                timeBlocks: old.timeBlocks.map((b) =>
                  b.id === blockId ? { ...b, completed: !b.completed } : b,
                ),
                allTimeBlocks: old.allTimeBlocks.map((b) =>
                  b.id === blockId ? { ...b, completed: !b.completed } : b,
                ),
              }
            : old,
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          res.data.completed
            ? `Hoàn thành: ${res.data.title}`
            : `Mở lại: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useReorderTimeBlocksMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.reorderTimeBlocksForDate>>,
    Error,
    { readonly dateKey: string; readonly orderedIds: readonly string[] },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, orderedIds }) =>
      routineRepo.reorderTimeBlocksForDate(dateKey, orderedIds),
    onMutate: async ({ dateKey, orderedIds }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      const orderMap = new Map(orderedIds.map((id, i) => [id, i]));
      queryClient.setQueryData<RoutineOverviewData>(
        tanageKeys.routine.overview(dateKey),
        (old) => {
          if (!old) return old;
          const nextBlocks = old.timeBlocks
            .map((b) => {
              const ord = orderMap.get(b.id);
              return ord !== undefined ? { ...b, order: ord } : b;
            })
            .sort((a, b) => a.order - b.order);
          return {
            ...old,
            timeBlocks: nextBlocks,
          };
        },
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}

export function useRescheduleTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.rescheduleTimeBlock>>,
    Error,
    {
      readonly blockId: string;
      readonly mode: "plus15" | "plus30" | "evening" | "tomorrow";
      readonly silentToast?: boolean;
    }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId, mode }) =>
      routineRepo.rescheduleTimeBlock(blockId, mode),
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(res.summary, res.undoId, (id) =>
          undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.routine }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      }
    },
  });
}
