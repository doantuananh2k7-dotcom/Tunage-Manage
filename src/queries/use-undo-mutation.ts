import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { executeUndo } from "@/db/journal-ops";
import type { ExecuteUndoResult } from "@/db/journal-ops";
import { haptics } from "@/lib/haptics";
import {
  tableToDomainQueryKey,
  tanageMutationKeys,
} from "@/queries/query-keys";
import { foregroundSyncEngine } from "@/sync/foreground-sync";

export function useUndoMutation() {
  const queryClient = useQueryClient();

  return useMutation<ExecuteUndoResult, Error, string>({
    mutationKey: tanageMutationKeys.undo,
    mutationFn: (undoId) => executeUndo(undoId),
    onSuccess: async (result) => {
      if (result.ok) {
        haptics.tick();
        const seenDomains = new Set<string>();
        await Promise.all(
          result.affectedTables.map((table) => {
            const domainKey = tableToDomainQueryKey(table);
            const serialized = domainKey.join(":");
            if (seenDomains.has(serialized)) return Promise.resolve();
            seenDomains.add(serialized);
            return queryClient.invalidateQueries({ queryKey: domainKey });
          }),
        );
        foregroundSyncEngine.scheduleFlush();
        toast.info(result.message, { duration: 2200 });
      } else {
        haptics.warning();
        toast.error(result.message, { duration: 3800 });
      }
    },
    onError: (error) => {
      haptics.warning();
      toast.error(error.message || "Không thể hoàn tác giao dịch này.", {
        duration: 3800,
      });
    },
  });
}

export function showOptimisticUndoToast(
  message: string,
  undoId: string | null,
  triggerUndo: (id: string) => void,
): void {
  if (!undoId) {
    toast.success(message, { duration: 2400 });
    return;
  }

  toast.success(message, {
    duration: 4500,
    action: {
      label: "Hoàn tác",
      onClick: () => {
        triggerUndo(undoId);
      },
    },
  });
}
