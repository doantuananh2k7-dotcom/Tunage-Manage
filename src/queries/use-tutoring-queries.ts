import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { tanageKeys, tanageMutationKeys } from "@/queries/query-keys";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { tutoringRepo } from "@/repositories/tutoring-repo";
import type {
  AddTutoringClassInput,
  AddTutoringSessionInput,
  RecurringTutoringScheduleInput,
  SaveLessonLogInput,
  TutoringClassProfilePatch,
  TutoringOverviewData,
  UpdateTutoringSessionPatch,
} from "@/repositories/tutoring-repo";
import type { TutoringSessionMode } from "@/types/domain";

interface TutoringMutationContext {
  readonly previousOverview: TutoringOverviewData | undefined;
}

export function useTutoringOverviewQuery() {
  return useQuery({
    queryKey: tanageKeys.tutoring.overview(),
    queryFn: () => tutoringRepo.readTutoringOverview(),
  });
}

/**
 * Ensures one-time future-week cleanup & current-week recurring session materialization
 * stays up to date for `todayDateKey` (invalidating tutoring queries only if data changed).
 */
export function useEnsureCurrentWeekTutoringSync(
  todayDateKey: string,
  enabled = true,
) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;

    void tutoringRepo
      .syncCurrentWeekRecurringSessions()
      .then((res) => {
        if (!active) return;
        if (
          res.prunedFutureCount > 0 ||
          res.inferredClassesCount > 0 ||
          res.createdCurrentWeekCount > 0
        ) {
          void queryClient.invalidateQueries({
            queryKey: tanageKeys.tutoring.all,
          });
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, [enabled, queryClient, todayDateKey]);
}

export function useAddTutoringClassMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.addTutoringClass>>,
    Error,
    AddTutoringClassInput
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: (input) => tutoringRepo.addTutoringClass(input),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useGenerateRecurringSessionsMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.generateRecurringSessionsForClass>>,
    Error,
    {
      readonly classId: string;
      readonly recurring: RecurringTutoringScheduleInput;
    }
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId, recurring }) =>
      tutoringRepo.generateRecurringSessionsForClass(classId, recurring),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useDeleteTutoringClassMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.deleteTutoringClass>>,
    Error,
    { readonly classId: string }
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId }) => tutoringRepo.deleteTutoringClass(classId),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
        void queryClient.invalidateQueries({ queryKey: tanageKeys.media.all });
      }
    },
  });
}

export function useUpdateTutoringClassProfileMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.updateTutoringClassProfile>>,
    Error,
    { readonly classId: string; readonly patch: TutoringClassProfilePatch },
    TutoringMutationContext
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId, patch }) =>
      tutoringRepo.updateTutoringClassProfile(classId, patch),
    onMutate: async ({ classId, patch }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.tutoring.all });
      const previousOverview = queryClient.getQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
      );

      queryClient.setQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
        (old) =>
          old
            ? {
                ...old,
                tutoringClasses: old.tutoringClasses.map((cls) =>
                  cls.id === classId ? { ...cls, ...patch } : cls,
                ),
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.tutoring.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useAddTutoringSessionMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.addTutoringSession>>,
    Error,
    AddTutoringSessionInput
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: (input) => tutoringRepo.addTutoringSession(input),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useUpdateTutoringSessionMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.updateTutoringSession>>,
    Error,
    { readonly sessionId: string; readonly patch: UpdateTutoringSessionPatch }
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ sessionId, patch }) =>
      tutoringRepo.updateTutoringSession(sessionId, patch),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useDeleteTutoringSessionMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.deleteTutoringSession>>,
    Error,
    { readonly sessionId: string; readonly silentToast?: boolean }
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ sessionId }) => tutoringRepo.deleteTutoringSession(sessionId),
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã xóa ca dạy: ${res.data.topic}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useUpdateTutoringSessionNoteMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.updateTutoringSessionNote>>,
    Error,
    {
      readonly sessionId: string;
      readonly sessionNote: string;
      readonly topic?: string;
    },
    TutoringMutationContext
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ sessionId, sessionNote, topic }) =>
      tutoringRepo.updateTutoringSessionNote(sessionId, sessionNote, topic),
    onMutate: async ({ sessionId, sessionNote, topic }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.tutoring.all });
      const previousOverview = queryClient.getQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
      );

      queryClient.setQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
        (old) =>
          old
            ? {
                ...old,
                tutoringSessions: old.tutoringSessions.map((s) =>
                  s.id === sessionId
                    ? {
                        ...s,
                        sessionNote: sessionNote.trim(),
                        topic:
                          topic !== undefined && topic.trim().length > 0
                            ? topic.trim()
                            : s.topic,
                      }
                    : s,
                ),
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.tutoring.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useCompleteTutoringSessionMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.completeTutoringSession>>,
    Error,
    { readonly sessionId: string; readonly silentToast?: boolean },
    TutoringMutationContext
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ sessionId }) => tutoringRepo.completeTutoringSession(sessionId),
    onMutate: async ({ sessionId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.tutoring.all });
      const previousOverview = queryClient.getQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
      );

      queryClient.setQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
        (old) => {
          if (!old) return old;
          const targetSession = old.tutoringSessions.find(
            (s) => s.id === sessionId,
          );
          if (!targetSession || targetSession.status === "completed") return old;
          return {
            ...old,
            tutoringSessions: old.tutoringSessions.map((s) =>
              s.id === sessionId ? { ...s, status: "completed" } : s,
            ),
            tutoringClasses: old.tutoringClasses.map((c) =>
              c.id === targetSession.classId
                ? {
                    ...c,
                    taughtInCycle: c.taughtInCycle + 1,
                    unpaidAmount: c.unpaidAmount + c.feePerSession,
                  }
                : c,
            ),
          };
        },
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.tutoring.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã chốt ca dạy: ${res.data.tutoringClass.studentName}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useQuickCompleteClassSessionMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.quickCompleteClassSessionToday>>,
    Error,
    {
      readonly classId: string;
      readonly todayDateKey: string;
      readonly startTimeHm?: string;
      readonly mode?: TutoringSessionMode;
      readonly topic?: string;
      readonly silentToast?: boolean;
    },
    TutoringMutationContext
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId, todayDateKey, startTimeHm, mode, topic }) =>
      tutoringRepo.quickCompleteClassSessionToday(
        classId,
        todayDateKey,
        startTimeHm,
        mode,
        topic,
      ),
    onMutate: async ({ classId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.tutoring.all });
      const previousOverview = queryClient.getQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
      );

      queryClient.setQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
        (old) =>
          old
            ? {
                ...old,
                tutoringClasses: old.tutoringClasses.map((c) =>
                  c.id === classId
                    ? {
                        ...c,
                        taughtInCycle: c.taughtInCycle + 1,
                        unpaidAmount: c.unpaidAmount + c.feePerSession,
                      }
                    : c,
                ),
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.tutoring.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã chốt nhanh ca dạy: ${res.data.tutoringClass.studentName}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useRescheduleTutoringSessionMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.rescheduleTutoringSession>>,
    Error,
    {
      readonly sessionId: string;
      readonly targetDateKey: string;
      readonly targetStartTimeHm: string;
      readonly makeupDateTimeLabel: string;
      readonly silentToast?: boolean;
    },
    TutoringMutationContext
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({
      sessionId,
      targetDateKey,
      targetStartTimeHm,
      makeupDateTimeLabel,
    }) =>
      tutoringRepo.rescheduleTutoringSession(
        sessionId,
        targetDateKey,
        targetStartTimeHm,
        makeupDateTimeLabel,
      ),
    onMutate: async ({
      sessionId,
      targetDateKey,
      targetStartTimeHm,
      makeupDateTimeLabel,
    }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.tutoring.all });
      const previousOverview = queryClient.getQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
      );

      queryClient.setQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
        (old) =>
          old
            ? {
                ...old,
                tutoringSessions: old.tutoringSessions.map((s) =>
                  s.id === sessionId
                    ? {
                        ...s,
                        rescheduledFromDateKey:
                          s.rescheduledFromDateKey ?? s.dateKey,
                        dateKey: targetDateKey,
                        startTimeHm: targetStartTimeHm,
                        status: "makeup_pending",
                        makeupDateTimeLabel,
                      }
                    : s,
                ),
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.tutoring.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã xếp lịch dạy bù: ${vars.makeupDateTimeLabel}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useCollectTuitionMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.collectTuitionForClass>>,
    Error,
    {
      readonly classId: string;
      readonly currentMonthKey: string;
      readonly note?: string;
      readonly silentToast?: boolean;
    },
    TutoringMutationContext
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId, currentMonthKey, note }) =>
      tutoringRepo.collectTuitionForClass(classId, currentMonthKey, note),
    onMutate: async ({ classId, currentMonthKey }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.tutoring.all });
      const previousOverview = queryClient.getQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
      );

      queryClient.setQueryData<TutoringOverviewData>(
        tanageKeys.tutoring.overview(),
        (old) =>
          old
            ? {
                ...old,
                tutoringClasses: old.tutoringClasses.map((c) => {
                  if (c.id !== classId || c.unpaidAmount <= 0) return c;
                  const prevCollected = c.collectedByMonth[currentMonthKey] ?? 0;
                  return {
                    ...c,
                    unpaidAmount: 0,
                    taughtInCycle: 0,
                    cycleEpoch: c.cycleEpoch + 1,
                    collectedByMonth: {
                      ...c.collectedByMonth,
                      [currentMonthKey]: prevCollected + c.unpaidAmount,
                    },
                  };
                }),
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.tutoring.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã nhận học phí: ${res.data.studentName}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useSaveLessonLogMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.saveLessonLog>>,
    Error,
    { readonly classId: string; readonly input: SaveLessonLogInput }
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId, input }) =>
      tutoringRepo.saveLessonLog(classId, input),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}

export function useDeleteLessonLogMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof tutoringRepo.deleteLessonLog>>,
    Error,
    { readonly classId: string; readonly logId: string }
  >({
    mutationKey: tanageMutationKeys.tutoring,
    mutationFn: ({ classId, logId }) =>
      tutoringRepo.deleteLessonLog(classId, logId),
    onSettled: () => {
      if (
        queryClient.isMutating({ mutationKey: tanageMutationKeys.tutoring }) <= 1
      ) {
        void queryClient.invalidateQueries({ queryKey: tanageKeys.tutoring.all });
      }
    },
  });
}
