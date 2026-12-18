import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
  ENTITY_TABLE_BY_PARENT_MODULE,
  db,
  getOrCreateDeviceId,
  nowSynced,
  resetStuckUploadingBlobsOnBoot,
} from "@/db/tanage-db";
import type {
  MediaAttachmentRecord,
  MediaParentModule,
  PendingBlobEntry,
  SyncRecordMeta,
} from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import { processPickedMediaFile } from "@/media/image-processor";
import {
  abortActiveMediaUpload,
  registerActiveMediaXhr,
  registerMediaFullCachePurger,
  unregisterActiveMediaXhr,
} from "@/media/media-abort-registry";
import { mediaUrlCache } from "@/media/media-url-cache";
import { tanageQueryClient } from "@/queries/query-client";
import { tanageKeys } from "@/queries/query-keys";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type {
  ApiErrorEnvelope,
  ConfirmUploadResponse,
  PresignUploadResponse,
} from "../../shared/contracts";

/* ============================================================================
 * Layer 7 Offline-First Presigned Direct Upload Engine
 * - Stores ArrayBuffer binaries in `TanageDB.pendingBlobs` for 100% offline UX
 * - Double orphan/Undo check immediately BEFORE `/presign-upload` AND `/confirm`
 *   so deleted/undone parents NEVER leak even 1 byte of the 250MB user quota
 * - Direct XHR PUT with `timeout = 55_000` & ONLY `requiredHeaders` (SigV4 safe)
 * ========================================================================== */

const PUT_TIMEOUT_MS = 55_000;
const BASE_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 60_000;

export interface MediaUploadProgressEntry {
  readonly percent: number;
  readonly phase: "presigning" | "uploading" | "confirming";
}

export interface MediaUploadEngineSnapshot {
  readonly activeAttachmentId: string | null;
  readonly progressById: Readonly<Record<string, MediaUploadProgressEntry>>;
}

class UploadAbortedError extends Error {
  constructor() {
    super("Upload aborted");
    this.name = "UploadAbortedError";
  }
}

type ParentRowLike = SyncRecordMeta & Record<string, unknown>;

async function hasPendingOutboxForParent(
  parentModule: MediaParentModule,
  parentEntityId: string,
): Promise<boolean> {
  const parentTable = ENTITY_TABLE_BY_PARENT_MODULE[parentModule];
  const statuses = ["pending", "failed", "in_flight"] as const;
  for (const status of statuses) {
    const found = await db.syncOutbox
      .where("[entityTable+entityId+status]")
      .equals([parentTable, parentEntityId, status])
      .first();
    if (found) return true;
  }
  return false;
}

async function checkParentAndAttachmentAlive(
  attachmentId: string,
): Promise<
  | { readonly alive: true; readonly attachment: MediaAttachmentRecord }
  | { readonly alive: false }
> {
  const attachment = await db.mediaAttachments.get(attachmentId);
  if (!attachment || attachment.deletedAt !== null) {
    return { alive: false };
  }
  const parentTable = ENTITY_TABLE_BY_PARENT_MODULE[attachment.parentModule];
  const parentRow = (await db
    .table<ParentRowLike, string>(parentTable)
    .get(attachment.parentEntityId)) as ParentRowLike | undefined;
  if (!parentRow || parentRow.deletedAt !== null) {
    return { alive: false };
  }
  return { alive: true, attachment };
}

function putBinaryWithXhr(params: {
  readonly attachmentId: string;
  readonly uploadUrl: string;
  readonly bytes: ArrayBuffer;
  readonly mimeType: string;
  readonly requiredHeaders: Readonly<Record<string, string>>;
  readonly onProgress: (percent: number) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    registerActiveMediaXhr(params.attachmentId, xhr);

    const cleanup = () => {
      unregisterActiveMediaXhr(params.attachmentId, xhr);
    };

    xhr.open("PUT", params.uploadUrl, true);
    xhr.timeout = PUT_TIMEOUT_MS;
    // Never attach session cookies to cross-origin S3/R2 PUT or token-authenticated local-put
    xhr.withCredentials = false;

    for (const [headerName, headerValue] of Object.entries(
      params.requiredHeaders,
    )) {
      xhr.setRequestHeader(headerName, headerValue);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.min(
          95,
          Math.max(5, Math.round((event.loaded / event.total) * 90) + 5),
        );
        params.onProgress(pct);
      }
    };

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        params.onProgress(96);
        resolve();
        return;
      }
      reject(
        new Error(
          `Kho lưu trữ từ chối tệp tải lên (HTTP ${xhr.status}).`,
        ),
      );
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error("Mất kết nối mạng khi đang đẩy tệp lên kho lưu trữ."));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(
        new Error("Quá thời gian 55 giây khi tải tệp. Hệ thống sẽ tự thử lại."),
      );
    };

    xhr.onabort = () => {
      cleanup();
      reject(new UploadAbortedError());
    };

    xhr.send(new Blob([params.bytes], { type: params.mimeType }));
  });
}

class MediaUploadEngine {
  private readonly rpcClient = createTanageRpcClient("");
  private readonly listeners = new Set<() => void>();
  private started = false;
  private isDraining = false;
  private drainRequestedWhileBusy = false;
  private retryTimer: number | null = null;
  private unsubOnline: (() => void) | null = null;
  private handleVisibilityChange: (() => void) | null = null;

  private snapshot: MediaUploadEngineSnapshot = {
    activeAttachmentId: null,
    progressById: {},
  };

  constructor() {
    registerMediaFullCachePurger(() => {
      this.clearRetryTimer();
      this.updateSnapshot({ activeAttachmentId: null, progressById: {} });
    });
  }

  getSnapshot = (): MediaUploadEngineSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private updateSnapshot(next: MediaUploadEngineSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setProgress(
    attachmentId: string,
    entry: MediaUploadProgressEntry | null,
  ): void {
    const nextMap = { ...this.snapshot.progressById };
    if (entry === null) {
      delete nextMap[attachmentId];
    } else {
      nextMap[attachmentId] = entry;
    }
    this.updateSnapshot({
      activeAttachmentId:
        entry === null
          ? this.snapshot.activeAttachmentId === attachmentId
            ? null
            : this.snapshot.activeAttachmentId
          : attachmentId,
      progressById: nextMap,
    });
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  start(): void {
    if (this.started || typeof window === "undefined") return;
    this.started = true;

    void resetStuckUploadingBlobsOnBoot()
      .catch(() => 0)
      .finally(() => {
        this.scheduleDrain();
      });

    this.unsubOnline = networkController.onBecomeOnline(() => {
      this.clearRetryTimer();
      this.scheduleDrain();
    });

    this.handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        this.scheduleDrain();
      }
    };
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
  }

  stop(): void {
    if (!this.started || typeof window === "undefined") return;
    this.started = false;
    this.clearRetryTimer();
    this.unsubOnline?.();
    this.unsubOnline = null;
    if (this.handleVisibilityChange) {
      document.removeEventListener(
        "visibilitychange",
        this.handleVisibilityChange,
      );
      this.handleVisibilityChange = null;
    }
  }

  scheduleDrain(delayMs = 80): void {
    if (typeof window === "undefined") return;
    if (this.isDraining) {
      this.drainRequestedWhileBusy = true;
      return;
    }
    this.clearRetryTimer();
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.drainQueue();
    }, delayMs);
  }

  async enqueueFilesForParent(
    parentModule: MediaParentModule,
    parentEntityId: string,
    files: readonly File[],
  ): Promise<{
    readonly added: readonly MediaAttachmentRecord[];
    readonly errors: readonly string[];
  }> {
    const added: MediaAttachmentRecord[] = [];
    const errors: string[] = [];

    for (const file of files) {
      try {
        const processed = await processPickedMediaFile(file);
        const now = nowSynced();
        const attachmentId = createSafeId("att");

        const attachment: MediaAttachmentRecord = {
          id: attachmentId,
          parentModule,
          parentEntityId,
          originalFileName: processed.originalFileName,
          mimeType: processed.mimeType,
          byteSize: processed.byteSize,
          width: processed.width,
          height: processed.height,
          sha256Hex: processed.sha256Hex,
          microThumbDataUrl: processed.microThumbDataUrl,
          status: "pending_upload",
          caption: null,
          createdAt: now,
          updatedAt: now,
          syncStatus: "pending",
          deletedAt: null,
          hasEverSynced: false,
        };

        const pendingBlob: PendingBlobEntry = {
          attachmentId,
          bytes: processed.bytes,
          mimeType: processed.mimeType,
          originalFileName: processed.originalFileName,
          byteSize: processed.byteSize,
          uploadState: "queued",
          retryCount: 0,
          nextRetryAt: 0,
          lastError: null,
          createdAt: now,
        };

        await db.transaction(
          "rw",
          [db.mediaAttachments, db.pendingBlobs],
          async () => {
            await db.mediaAttachments.put(attachment);
            await db.pendingBlobs.put(pendingBlob);
          },
        );

        added.push(attachment);
      } catch (error) {
        if (isQuotaExceededError(error)) {
          storageGuard.reportQuotaError(error);
          errors.push(
            "Bộ nhớ ngoại tuyến trên thiết bị đã đầy, không thể lưu thêm tệp chờ tải.",
          );
        } else {
          errors.push(
            error instanceof Error
              ? error.message
              : `Không thể xử lý tệp "${file.name}".`,
          );
        }
      }
    }

    if (added.length > 0) {
      await tanageQueryClient.invalidateQueries({
        queryKey: tanageKeys.media.byParent(parentModule, parentEntityId),
      });
      await tanageQueryClient.invalidateQueries({
        queryKey: tanageKeys.media.all,
      });
      this.scheduleDrain(40);
    }

    return { added, errors };
  }

  async retryFailedAttachment(attachmentId: string): Promise<void> {
    await db.transaction(
      "rw",
      [db.pendingBlobs, db.mediaAttachments],
      async () => {
        const blob = await db.pendingBlobs.get(attachmentId);
        if (!blob) return;
        await db.pendingBlobs.update(attachmentId, {
          uploadState: "queued",
          retryCount: 0,
          nextRetryAt: 0,
          lastError: null,
        });
        const att = await db.mediaAttachments.get(attachmentId);
        if (att && att.deletedAt === null) {
          await db.mediaAttachments.put({
            ...att,
            status: "pending_upload",
            updatedAt: nowSynced(),
          });
        }
      },
    );
    await tanageQueryClient.invalidateQueries({
      queryKey: tanageKeys.media.all,
    });
    this.scheduleDrain(20);
  }

  async retryAllFailed(): Promise<number> {
    const failedRows = await db.pendingBlobs
      .where("uploadState")
      .equals("failed")
      .toArray();
    if (failedRows.length === 0) {
      this.scheduleDrain(20);
      return 0;
    }

    await db.transaction(
      "rw",
      [db.pendingBlobs, db.mediaAttachments],
      async () => {
        for (const row of failedRows) {
          await db.pendingBlobs.update(row.attachmentId, {
            uploadState: "queued",
            retryCount: 0,
            nextRetryAt: 0,
            lastError: null,
          });
          const att = await db.mediaAttachments.get(row.attachmentId);
          if (att && att.deletedAt === null) {
            await db.mediaAttachments.put({
              ...att,
              status: "pending_upload",
              updatedAt: nowSynced(),
            });
          }
        }
      },
    );

    await tanageQueryClient.invalidateQueries({
      queryKey: tanageKeys.media.all,
    });
    this.scheduleDrain(20);
    return failedRows.length;
  }

  abortAttachment(attachmentId: string): void {
    abortActiveMediaUpload(attachmentId);
    this.setProgress(attachmentId, null);
  }

  private async cleanupOrphanLocalAttachment(
    attachmentId: string,
    revokeServerReservation: boolean,
  ): Promise<void> {
    if (revokeServerReservation && networkController.isEffectiveOnline()) {
      try {
        const deviceId = await getOrCreateDeviceId();
        await this.rpcClient.api.v1.media[":id"].$delete(
          { param: { id: attachmentId } },
          { headers: { "x-tanage-device-id": deviceId } },
        );
      } catch {
        // Server 15-min reclaim sweep still cleans any unconfirmed pending_upload
      }
    }

    mediaUrlCache.revokeLocalBlobUrl(attachmentId);
    await db.transaction(
      "rw",
      [db.pendingBlobs, db.mediaAttachments],
      async () => {
        await db.pendingBlobs.delete(attachmentId);
        await db.mediaAttachments.delete(attachmentId);
      },
    );
    this.setProgress(attachmentId, null);
    await tanageQueryClient.invalidateQueries({
      queryKey: tanageKeys.media.all,
    });
    await tanageQueryClient.invalidateQueries({
      queryKey: tanageKeys.media.quota(),
    });
  }

  async drainQueue(): Promise<void> {
    if (this.isDraining) {
      this.drainRequestedWhileBusy = true;
      return;
    }

    const transportMode = useDeviceSettingsStore.getState().syncTransportMode;
    if (
      transportMode === "loopback" ||
      foregroundSyncEngine.isAuthPaused() ||
      !networkController.isEffectiveOnline()
    ) {
      return;
    }

    this.isDraining = true;
    try {
      while (networkController.isEffectiveOnline()) {
        if (
          foregroundSyncEngine.isAuthPaused() ||
          useDeviceSettingsStore.getState().syncTransportMode === "loopback"
        ) {
          break;
        }

        const now = Date.now();
        const queuedRows = await db.pendingBlobs
          .where("uploadState")
          .equals("queued")
          .sortBy("createdAt");

        if (queuedRows.length === 0) break;

        const nextReady = queuedRows.find((row) => row.nextRetryAt <= now);
        if (!nextReady) {
          const earliestRetry = queuedRows.reduce(
            (min, row) => Math.min(min, row.nextRetryAt),
            queuedRows[0]!.nextRetryAt,
          );
          const waitMs = Math.max(500, earliestRetry - now);
          this.scheduleDrain(waitMs);
          break;
        }

        const shouldContinue = await this.uploadSingle(nextReady);
        if (!shouldContinue) break;
      }
    } finally {
      this.isDraining = false;
      if (this.drainRequestedWhileBusy) {
        this.drainRequestedWhileBusy = false;
        this.scheduleDrain(100);
      }
    }
  }

  private async uploadSingle(pending: PendingBlobEntry): Promise<boolean> {
    const attachmentId = pending.attachmentId;

    // Step 1: Check existence & parent liveness before touching network
    const initialCheck = await checkParentAndAttachmentAlive(attachmentId);
    if (!initialCheck.alive) {
      await this.cleanupOrphanLocalAttachment(attachmentId, false);
      return true;
    }

    // Step 2: Flush parent outbox first if parent has unsynced mutations
    const parentHasPendingOps = await hasPendingOutboxForParent(
      initialCheck.attachment.parentModule,
      initialCheck.attachment.parentEntityId,
    );
    if (parentHasPendingOps) {
      await foregroundSyncEngine.flushOutbox("mutation");
    }

    // Step 3: Double Orphan/Undo Guard #1 — immediately BEFORE POST /presign-upload
    const preSignCheck = await checkParentAndAttachmentAlive(attachmentId);
    if (!preSignCheck.alive) {
      await this.cleanupOrphanLocalAttachment(attachmentId, false);
      return true;
    }

    const liveAttachment = preSignCheck.attachment;
    await db.pendingBlobs.update(attachmentId, {
      uploadState: "uploading",
      lastError: null,
    });
    this.setProgress(attachmentId, { percent: 4, phase: "presigning" });

    let serverPresignCreated = false;

    try {
      const presignRes = await this.rpcClient.api.v1.media[
        "presign-upload"
      ].$post({
        json: {
          attachmentId: liveAttachment.id,
          parentModule: liveAttachment.parentModule,
          parentEntityId: liveAttachment.parentEntityId,
          originalFileName: liveAttachment.originalFileName,
          mimeType: liveAttachment.mimeType,
          byteSize: liveAttachment.byteSize,
          width: liveAttachment.width,
          height: liveAttachment.height,
          sha256Hex: liveAttachment.sha256Hex,
          microThumbDataUrl: liveAttachment.microThumbDataUrl,
          caption: liveAttachment.caption,
        },
      });

      if (presignRes.status === 401) {
        await db.pendingBlobs.update(attachmentId, { uploadState: "queued" });
        this.setProgress(attachmentId, null);
        return false;
      }

      if (presignRes.status === 413 || presignRes.status === 422) {
        const errEnvelope = (await presignRes.json()) as ApiErrorEnvelope;
        const message =
          errEnvelope.error?.message ||
          "Không thể cấp vé tải tệp (vượt hạn mức hoặc tệp không hợp lệ).";
        await this.markAttachmentFailed(attachmentId, message);
        toast.error(message, { duration: 4800 });
        return true;
      }

      if (presignRes.status !== 200) {
        throw new Error(`Lỗi cấp vé tải tệp (HTTP ${presignRes.status}).`);
      }

      const presignData = (await presignRes.json()) as PresignUploadResponse;
      serverPresignCreated = true;

      // Step 4: Direct PUT to S3/R2 or local-signed endpoint via XMLHttpRequest
      this.setProgress(attachmentId, { percent: 8, phase: "uploading" });
      await putBinaryWithXhr({
        attachmentId,
        uploadUrl: presignData.uploadUrl,
        bytes: pending.bytes,
        mimeType: pending.mimeType,
        requiredHeaders: presignData.requiredHeaders,
        onProgress: (percent) => {
          this.setProgress(attachmentId, { percent, phase: "uploading" });
        },
      });

      // Step 5: Double Orphan/Undo Guard #2 — immediately BEFORE POST /confirm
      // Re-verify parent & attachment liveness so Undo/Delete mid-upload reclaims quota!
      const preConfirmCheck = await checkParentAndAttachmentAlive(attachmentId);
      if (!preConfirmCheck.alive) {
        await this.cleanupOrphanLocalAttachment(attachmentId, true);
        return true;
      }

      // Step 6: Confirm upload (server executes HEAD verification & quota check)
      this.setProgress(attachmentId, { percent: 97, phase: "confirming" });
      const deviceId = await getOrCreateDeviceId();
      const confirmRes = await this.rpcClient.api.v1.media.confirm.$post(
        {
          json: {
            attachmentId,
            deviceId,
            sha256Hex: preConfirmCheck.attachment.sha256Hex,
            microThumbDataUrl: preConfirmCheck.attachment.microThumbDataUrl,
            caption: preConfirmCheck.attachment.caption,
          },
        },
        { headers: { "x-tanage-device-id": deviceId } },
      );

      if (confirmRes.status === 401) {
        await db.pendingBlobs.update(attachmentId, { uploadState: "queued" });
        this.setProgress(attachmentId, null);
        return false;
      }

      if (confirmRes.status === 413 || confirmRes.status === 422) {
        const errEnvelope = (await confirmRes.json()) as ApiErrorEnvelope;
        const message =
          errEnvelope.error?.message ||
          "Máy chủ từ chối xác nhận tệp tải lên.";
        await this.markAttachmentFailed(attachmentId, message);
        toast.error(message, { duration: 4800 });
        return true;
      }

      if (confirmRes.status !== 200) {
        throw new Error(`Lỗi xác nhận tệp (HTTP ${confirmRes.status}).`);
      }

      const confirmData = (await confirmRes.json()) as ConfirmUploadResponse;

      // Final check: if parent got deleted in the millisecond during /confirm
      const postConfirmCheck = await checkParentAndAttachmentAlive(attachmentId);
      if (!postConfirmCheck.alive) {
        await this.cleanupOrphanLocalAttachment(attachmentId, true);
        return true;
      }

      await db.transaction(
        "rw",
        [db.mediaAttachments, db.pendingBlobs],
        async () => {
          await db.mediaAttachments.put({
            ...confirmData.attachment,
            syncStatus: "synced",
            hasEverSynced: true,
          });
          await db.pendingBlobs.delete(attachmentId);
        },
      );

      mediaUrlCache.revokeLocalBlobUrl(attachmentId);
      foregroundSyncEngine.noteObservedServerCursor(confirmData.serverCursor);
      this.setProgress(attachmentId, null);

      await Promise.all([
        tanageQueryClient.invalidateQueries({
          queryKey: tanageKeys.media.byParent(
            confirmData.attachment.parentModule,
            confirmData.attachment.parentEntityId,
          ),
        }),
        tanageQueryClient.invalidateQueries({
          queryKey: tanageKeys.media.all,
        }),
        tanageQueryClient.invalidateQueries({
          queryKey: tanageKeys.media.quota(),
        }),
      ]);

      return true;
    } catch (error) {
      if (error instanceof UploadAbortedError) {
        // Parent deleted / account purged / attachment removed while PUT was in-flight
        const stillAlive = await checkParentAndAttachmentAlive(attachmentId);
        if (!stillAlive.alive) {
          await this.cleanupOrphanLocalAttachment(
            attachmentId,
            serverPresignCreated,
          );
          return true;
        }
        const stillHasBlob = await db.pendingBlobs.get(attachmentId);
        if (stillHasBlob) {
          await db.pendingBlobs.update(attachmentId, { uploadState: "queued" });
        }
        this.setProgress(attachmentId, null);
        return false;
      }

      const message =
        error instanceof Error
          ? error.message
          : "Không thể tải tệp lên kho lưu trữ.";

      const nextRetryCount = pending.retryCount + 1;
      const delayMs = Math.min(
        MAX_RETRY_DELAY_MS,
        BASE_RETRY_DELAY_MS * Math.pow(2, Math.min(nextRetryCount, 5)),
      );

      const stillHasBlob = await db.pendingBlobs.get(attachmentId);
      if (stillHasBlob) {
        await db.pendingBlobs.update(attachmentId, {
          uploadState: "queued",
          retryCount: nextRetryCount,
          nextRetryAt: Date.now() + delayMs,
          lastError: message,
        });
      }

      this.setProgress(attachmentId, null);
      await tanageQueryClient.invalidateQueries({
        queryKey: tanageKeys.media.all,
      });

      if (networkController.isEffectiveOnline()) {
        this.scheduleDrain(delayMs);
      }
      return false;
    }
  }

  private async markAttachmentFailed(
    attachmentId: string,
    message: string,
  ): Promise<void> {
    await db.transaction(
      "rw",
      [db.pendingBlobs, db.mediaAttachments],
      async () => {
        const blob = await db.pendingBlobs.get(attachmentId);
        if (blob) {
          await db.pendingBlobs.update(attachmentId, {
            uploadState: "failed",
            lastError: message,
          });
        }
        const att = await db.mediaAttachments.get(attachmentId);
        if (att && att.deletedAt === null) {
          await db.mediaAttachments.put({
            ...att,
            status: "failed",
            updatedAt: nowSynced(),
          });
        }
      },
    );
    this.setProgress(attachmentId, null);
    await tanageQueryClient.invalidateQueries({
      queryKey: tanageKeys.media.all,
    });
  }
}

export const mediaUploadEngine = new MediaUploadEngine();

export function useMediaUploadState(): MediaUploadEngineSnapshot {
  return useSyncExternalStore(
    mediaUploadEngine.subscribe,
    mediaUploadEngine.getSnapshot,
    mediaUploadEngine.getSnapshot,
  );
}
