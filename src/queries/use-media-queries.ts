import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { enqueueOutboxOp, recordUndoEntry } from "@/db/journal-ops";
import {
  ENTITY_TABLE_BY_PARENT_MODULE,
  db,
  nowSynced,
  toPlainPayload,
} from "@/db/tanage-db";
import type {
  MediaAttachmentRecord,
  MediaParentModule,
  PendingBlobUploadState,
} from "@/db/tanage-db";
import { mediaUploadEngine } from "@/media/media-upload-engine";
import { mediaUrlCache } from "@/media/media-url-cache";
import { tanageKeys } from "@/queries/query-keys";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import type { StorageQuotaSummary } from "../../shared/contracts";

const rpcClient = createTanageRpcClient("");

export interface HydratedMediaAttachment {
  readonly record: MediaAttachmentRecord;
  readonly hasLocalBlob: boolean;
  readonly localUploadState: PendingBlobUploadState | null;
  readonly localLastError: string | null;
  readonly localRetryCount: number;
}

export interface LocalPendingMediaSummary {
  readonly totalCount: number;
  readonly queuedCount: number;
  readonly uploadingCount: number;
  readonly failedCount: number;
  readonly totalBytes: number;
}

export async function readAttachmentsForParent(
  parentModule: MediaParentModule,
  parentEntityId: string,
): Promise<HydratedMediaAttachment[]> {
  const rows = await db.mediaAttachments
    .where("[parentModule+parentEntityId]")
    .equals([parentModule, parentEntityId])
    .filter((row) => row.deletedAt === null)
    .toArray();

  rows.sort((a, b) => a.createdAt - b.createdAt);

  if (rows.length === 0) return [];

  const pendingMatches = await Promise.all(
    rows.map((row) => db.pendingBlobs.get(row.id)),
  );

  return rows.map((record, idx) => {
    const pending = pendingMatches[idx];
    return {
      record,
      hasLocalBlob: pending !== undefined,
      localUploadState: pending?.uploadState ?? null,
      localLastError: pending?.lastError ?? null,
      localRetryCount: pending?.retryCount ?? 0,
    };
  });
}

export async function readLocalPendingMediaSummary(): Promise<LocalPendingMediaSummary> {
  const rows = await db.pendingBlobs.toArray();
  let queuedCount = 0;
  let uploadingCount = 0;
  let failedCount = 0;
  let totalBytes = 0;

  for (const row of rows) {
    totalBytes += row.byteSize;
    if (row.uploadState === "queued") queuedCount += 1;
    else if (row.uploadState === "uploading") uploadingCount += 1;
    else if (row.uploadState === "failed") failedCount += 1;
  }

  return {
    totalCount: rows.length,
    queuedCount,
    uploadingCount,
    failedCount,
    totalBytes,
  };
}

export function useParentAttachmentsQuery(
  parentModule: MediaParentModule,
  parentEntityId: string,
  enabled = true,
) {
  return useQuery({
    queryKey: tanageKeys.media.byParent(parentModule, parentEntityId),
    queryFn: () => readAttachmentsForParent(parentModule, parentEntityId),
    enabled: enabled && parentEntityId.trim().length > 0,
  });
}

export function useLocalPendingMediaSummaryQuery(enabled = true) {
  return useQuery({
    queryKey: [...tanageKeys.media.all, "local-pending-summary"] as const,
    queryFn: readLocalPendingMediaSummary,
    enabled,
  });
}

export function useStorageQuotaQuery(enabled = true) {
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);

  return useQuery<StorageQuotaSummary | null>({
    queryKey: tanageKeys.media.quota(),
    enabled: enabled && syncTransportMode === "hono_rpc",
    staleTime: 15_000,
    queryFn: async () => {
      if (
        !networkController.isEffectiveOnline() ||
        foregroundSyncEngine.isAuthPaused()
      ) {
        return null;
      }
      const res = await rpcClient.api.v1.media.quota.$get();
      if (res.status !== 200) {
        return null;
      }
      return (await res.json()) as StorageQuotaSummary;
    },
  });
}

/**
 * Smart Caption Mutation (Layer 7 Offline Race Guard):
 * - When `status === "pending_upload"` (or `"failed"`): updates `TanageDB.mediaAttachments`
 *   directly WITHOUT enqueuing into `syncOutbox` (the newest caption is sent cleanly inside
 *   `/presign-upload` and `/confirm`).
 * - Only when `status === "ready"`: updates locally + enqueues `UPDATE` (`["caption"]`)
 *   into `syncOutbox` and schedules foreground sync.
 */
export function useUpdateAttachmentCaptionMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    MediaAttachmentRecord | null,
    Error,
    { readonly attachmentId: string; readonly caption: string }
  >({
    mutationFn: async ({ attachmentId, caption }) => {
      const trimmed = caption.trim().slice(0, 240);
      const nextCaption = trimmed.length > 0 ? trimmed : null;
      const now = nowSynced();

      let shouldFlush = false;

      const updated = await db.transaction(
        "rw",
        [db.mediaAttachments, db.syncOutbox],
        async () => {
          const target = await db.mediaAttachments.get(attachmentId);
          if (!target || target.deletedAt !== null) return null;

          const nextRecord: MediaAttachmentRecord = {
            ...target,
            caption: nextCaption,
            updatedAt: now,
            syncStatus: target.status === "ready" ? "pending" : target.syncStatus,
          };

          await db.mediaAttachments.put(nextRecord);

          // Strictly ONLY push caption edits to syncOutbox once confirmed `"ready"` on server
          if (target.status === "ready") {
            const parentTable =
              ENTITY_TABLE_BY_PARENT_MODULE[target.parentModule];
            await enqueueOutboxOp({
              entityTable: "mediaAttachments",
              entityId: target.id,
              operation: "UPDATE",
              payload: toPlainPayload(nextRecord),
              baseUpdatedAt: target.updatedAt,
              baseSnapshot: toPlainPayload(target),
              changedFields: ["caption"],
              parentRef: { table: parentTable, id: target.parentEntityId },
              clientTimestamp: now,
            });
            shouldFlush = true;
          }

          return nextRecord;
        },
      );

      if (shouldFlush) {
        foregroundSyncEngine.scheduleFlush();
      }
      return updated;
    },
    onSuccess: async (updated) => {
      if (updated) {
        await queryClient.invalidateQueries({
          queryKey: tanageKeys.media.byParent(
            updated.parentModule,
            updated.parentEntityId,
          ),
        });
      }
      await queryClient.invalidateQueries({ queryKey: tanageKeys.media.all });
    },
  });
}

/**
 * Smart Attachment Delete Mutation:
 * - `"pending_upload"` / `"failed"`: aborts in-flight XHR, revokes local blob URL,
 *   and hard-deletes from both `pendingBlobs` and `mediaAttachments` (zero quota leak).
 * - `"ready"`: soft-deletes locally, enqueues `DELETE` into `syncOutbox`, and records
 *   an Undo journal entry (protected by 30-minute delayed physical purge + JIT check).
 */
export function useDeleteAttachmentMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    {
      readonly attachment: MediaAttachmentRecord;
      readonly undoId: string | null;
    } | null,
    Error,
    { readonly attachmentId: string }
  >({
    mutationFn: async ({ attachmentId }) => {
      const target = await db.mediaAttachments.get(attachmentId);
      if (!target || target.deletedAt !== null) return null;

      if (target.status !== "ready") {
        mediaUploadEngine.abortAttachment(attachmentId);
        mediaUrlCache.revokeLocalBlobUrl(attachmentId);
        await db.transaction(
          "rw",
          [db.mediaAttachments, db.pendingBlobs],
          async () => {
            await db.pendingBlobs.delete(attachmentId);
            await db.mediaAttachments.delete(attachmentId);
          },
        );
        return { attachment: target, undoId: null };
      }

      const now = nowSynced();
      const parentTable = ENTITY_TABLE_BY_PARENT_MODULE[target.parentModule];

      const undoId = await db.transaction(
        "rw",
        [db.mediaAttachments, db.syncOutbox, db.undoJournal],
        async () => {
          const fresh = await db.mediaAttachments.get(attachmentId);
          if (!fresh || fresh.deletedAt !== null) return null;

          const softDeleted: MediaAttachmentRecord = {
            ...fresh,
            deletedAt: now,
            updatedAt: now,
            syncStatus: "pending",
            hasEverSynced: true,
          };

          await db.mediaAttachments.put(softDeleted);
          await enqueueOutboxOp({
            entityTable: "mediaAttachments",
            entityId: fresh.id,
            operation: "DELETE",
            payload: {
              id: fresh.id,
              deletedAt: now,
              updatedAt: now,
            },
            baseUpdatedAt: fresh.updatedAt,
            baseSnapshot: toPlainPayload(fresh),
            changedFields: ["deletedAt"],
            parentRef: { table: parentTable, id: fresh.parentEntityId },
            clientTimestamp: now,
          });

          return recordUndoEntry({
            label: `Xóa tệp đính kèm: ${fresh.originalFileName}`,
            patches: [
              {
                kind: "field_patch",
                table: "mediaAttachments",
                entityId: fresh.id,
                previousFields: { deletedAt: null },
              },
            ],
          });
        },
      );

      mediaUrlCache.revokeLocalBlobUrl(attachmentId);
      foregroundSyncEngine.scheduleFlush();
      return { attachment: target, undoId };
    },
    onSuccess: async (result) => {
      if (result) {
        if (result.undoId) {
          showOptimisticUndoToast(
            `Đã xóa tệp: ${result.attachment.originalFileName}`,
            result.undoId,
            (id) => undoMutation.mutate(id),
          );
        }
        await queryClient.invalidateQueries({
          queryKey: tanageKeys.media.byParent(
            result.attachment.parentModule,
            result.attachment.parentEntityId,
          ),
        });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: tanageKeys.media.all }),
        queryClient.invalidateQueries({ queryKey: tanageKeys.media.quota() }),
      ]);
    },
  });
}
