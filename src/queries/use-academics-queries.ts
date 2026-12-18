import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AcademicDeadlineRecord } from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import { tanageKeys, tanageMutationKeys } from "@/queries/query-keys";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { academicsRepo } from "@/repositories/academics-repo";
import type {
  AcademicsOverviewData,
  AddCourseInput,
  AddDeadlineInput,
  AddGradePresetInput,
  CourseMetaPatch,
  GradePresetPatch,
  UpdateCoursePatch,
  UpdateDeadlinePatch,
} from "@/repositories/academics-repo";

interface AcademicsMutationContext {
  readonly previousOverview: AcademicsOverviewData | undefined;
}

export function useAcademicsOverviewQuery() {
  return useQuery({
    queryKey: tanageKeys.academics.overview(),
    queryFn: () => academicsRepo.readAcademicsOverview(),
  });
}

export function useAddCourseMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.addCourse>>,
    Error,
    AddCourseInput & { readonly silentToast?: boolean }
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: (input) => academicsRepo.addCourse(input),
    onSuccess: (res, vars) => {
      if (!vars.silentToast) {
        showOptimisticUndoToast(
          `Đã thêm môn: ${res.data.name}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useUpdateCourseMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.updateCourse>>,
    Error,
    { readonly courseId: string; readonly patch: UpdateCoursePatch }
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ courseId, patch }) =>
      academicsRepo.updateCourse(courseId, patch),
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useDeleteCourseMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.deleteCourse>>,
    Error,
    { readonly courseId: string; readonly silentToast?: boolean }
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ courseId }) => academicsRepo.deleteCourse(courseId),
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã xóa môn: ${res.data.name}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useCheckInCourseMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.checkInCourseAttended>>,
    Error,
    {
      readonly courseId: string;
      readonly todayDateKey: string;
      readonly silentToast?: boolean;
    },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ courseId, todayDateKey }) =>
      academicsRepo.checkInCourseAttended(courseId, todayDateKey),
    onMutate: async ({ courseId, todayDateKey }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                courses: old.courses.map((c) =>
                  c.id === courseId && c.lastCheckInDateKey !== todayDateKey
                    ? {
                        ...c,
                        attendedCount: c.attendedCount + 1,
                        lastCheckInDateKey: todayDateKey,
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
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã điểm danh có mặt: ${res.data.name}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useRecordCourseAbsenceMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.recordCourseAbsence>>,
    Error,
    {
      readonly courseId: string;
      readonly todayDateKey: string;
      readonly silentToast?: boolean;
    },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ courseId, todayDateKey }) =>
      academicsRepo.recordCourseAbsence(courseId, todayDateKey),
    onMutate: async ({ courseId, todayDateKey }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                courses: old.courses.map((c) =>
                  c.id === courseId && c.lastCheckInDateKey !== todayDateKey
                    ? {
                        ...c,
                        absentCount: c.absentCount + 1,
                        lastCheckInDateKey: todayDateKey,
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
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã ghi nhận +1 buổi nghỉ: ${res.data.name}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useUpdateCourseMetaMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.updateCourseMeta>>,
    Error,
    { readonly courseId: string; readonly patch: CourseMetaPatch },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ courseId, patch }) =>
      academicsRepo.updateCourseMeta(courseId, patch),
    onMutate: async ({ courseId, patch }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                courses: old.courses.map((c) =>
                  c.id === courseId ? { ...c, ...patch } : c,
                ),
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useAddDeadlineMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.addDeadline>>,
    Error,
    AddDeadlineInput & { readonly silentToast?: boolean },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: (input) => academicsRepo.addDeadline(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      const now = Date.now();
      const optimistic: AcademicDeadlineRecord = {
        id: createSafeId("opt_dl"),
        kind: input.kind,
        courseId: input.courseId,
        courseName: input.courseName,
        title: input.title.trim(),
        dueDate: input.dueDate,
        priority: input.priority,
        status: "pending",
        subtasks: (input.subtasks ?? [])
          .map((st) => ({
            id: createSafeId("opt_st"),
            title: st.title.trim(),
            done: Boolean(st.done),
          }))
          .filter((st) => st.title.length > 0),
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                deadlines: [optimistic, ...old.deadlines],
              }
            : old,
      );

      return { previousOverview };
    },
    onError: (_err, _vars, ctx) => {
      if (
        ctx &&
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSuccess: (res, vars) => {
      if (!vars.silentToast) {
        showOptimisticUndoToast(
          `Đã thêm: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useUpdateDeadlineMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.updateDeadline>>,
    Error,
    { readonly deadlineId: string; readonly patch: UpdateDeadlinePatch }
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ deadlineId, patch }) =>
      academicsRepo.updateDeadline(deadlineId, patch),
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useDeleteDeadlineMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.deleteDeadline>>,
    Error,
    { readonly deadlineId: string; readonly silentToast?: boolean }
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ deadlineId }) => academicsRepo.deleteDeadline(deadlineId),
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
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
        void queryClient.invalidateQueries({ queryKey: tanageKeys.media.all });
      }
    },
  });
}

export function useToggleDeadlineSubtaskMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.toggleDeadlineSubtask>>,
    Error,
    { readonly deadlineId: string; readonly subtaskId: string },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ deadlineId, subtaskId }) =>
      academicsRepo.toggleDeadlineSubtask(deadlineId, subtaskId),
    onMutate: async ({ deadlineId, subtaskId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                deadlines: old.deadlines.map((dl) => {
                  if (dl.id !== deadlineId) return dl;
                  const nextSubtasks = dl.subtasks.map((st) =>
                    st.id === subtaskId ? { ...st, done: !st.done } : st,
                  );
                  const allDone =
                    nextSubtasks.length > 0 &&
                    nextSubtasks.every((st) => st.done);
                  return {
                    ...dl,
                    status: allDone
                      ? "completed"
                      : dl.status === "completed"
                        ? "pending"
                        : dl.status,
                    subtasks: nextSubtasks,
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
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useCompleteDeadlineMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.completeDeadline>>,
    Error,
    { readonly deadlineId: string; readonly silentToast?: boolean },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ deadlineId }) => academicsRepo.completeDeadline(deadlineId),
    onMutate: async ({ deadlineId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                deadlines: old.deadlines.map((dl) => {
                  if (dl.id !== deadlineId) return dl;
                  const nextCompleted = dl.status !== "completed";
                  return {
                    ...dl,
                    status: nextCompleted ? "completed" : "pending",
                    subtasks: nextCompleted
                      ? dl.subtasks.map((st) => ({ ...st, done: true }))
                      : dl.subtasks,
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
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          res.data.status === "completed"
            ? `Đã hoàn thành: ${res.data.title}`
            : `Đã mở lại: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useAddGradePresetMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.addGradePreset>>,
    Error,
    AddGradePresetInput
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: (input) => academicsRepo.addGradePreset(input),
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useDeleteGradePresetMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.deleteGradePreset>>,
    Error,
    { readonly presetId: string }
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ presetId }) => academicsRepo.deleteGradePreset(presetId),
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}

export function useUpdateGradePresetMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    Awaited<ReturnType<typeof academicsRepo.updateGradePreset>>,
    Error,
    { readonly courseId: string; readonly patch: GradePresetPatch },
    AcademicsMutationContext
  >({
    mutationKey: tanageMutationKeys.academics,
    mutationFn: ({ courseId, patch }) =>
      academicsRepo.updateGradePreset(courseId, patch),
    onMutate: async ({ courseId, patch }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.academics.all });
      const previousOverview = queryClient.getQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
      );

      queryClient.setQueryData<AcademicsOverviewData>(
        tanageKeys.academics.overview(),
        (old) =>
          old
            ? {
                ...old,
                gradePresets: old.gradePresets.map((preset) => {
                  if (preset.courseId !== courseId && preset.id !== courseId) {
                    return preset;
                  }
                  let wCc = Math.max(
                    0,
                    Math.min(
                      80,
                      Math.round(
                        patch.weightAttendance ?? preset.weightAttendance,
                      ),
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
                  return {
                    ...preset,
                    courseName: patch.courseName ?? preset.courseName,
                    credits: patch.credits ?? preset.credits,
                    weightAttendance: wCc,
                    weightMidterm: wGk,
                    weightFinal: wCk,
                    scoreAttendance:
                      patch.scoreAttendance ?? preset.scoreAttendance,
                    scoreMidterm: patch.scoreMidterm ?? preset.scoreMidterm,
                    scoreFinalMock:
                      patch.scoreFinalMock ?? preset.scoreFinalMock,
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
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        queryClient.setQueryData(
          tanageKeys.academics.overview(),
          ctx.previousOverview,
        );
      } else {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
    onSettled: () => {
      if (
        queryClient.isMutating({
          mutationKey: tanageMutationKeys.academics,
        }) <= 1
      ) {
        void queryClient.invalidateQueries({
          queryKey: tanageKeys.academics.all,
        });
      }
    },
  });
}
