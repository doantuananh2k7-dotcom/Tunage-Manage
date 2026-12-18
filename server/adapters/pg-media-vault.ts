import crypto from "node:crypto";
import { and, count, eq, gte, inArray, isNotNull, isNull, lt, ne, sum } from "drizzle-orm";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_PENDING_UPLOADS_PER_USER,
  MAX_USER_STORAGE_QUOTA_BYTES,
  PRESIGNED_GET_TTL_SEC,
  PRESIGNED_PUT_TTL_SEC,
} from "../../shared/contracts";
import type {
  ConfirmUploadResponse,
  DeleteMediaResponse,
  DownloadUrlResponse,
  MediaDbBackend,
  MediaMimeType,
  MediaParentModule,
  MediaStorageBackend,
  PresignUploadResponse,
  StorageQuotaSummary,
} from "../../shared/contracts";
import { mediaAttachmentRowToRecord } from "../db/domain-codecs";
import {
  mediaAttachments,
  syncChangeLedger,
  tenantSyncHeads,
} from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  ConfirmUploadForUserInput,
  GetDownloadUrlForUserInput,
  JobQueuePort,
  LocalGetStreamInput,
  LocalGetStreamResult,
  LocalPutStreamInput,
  LocalPutStreamResult,
  MediaReclaimSummary,
  MediaVaultPort,
  MediaVaultResult,
  PresignUploadForUserInput,
  RealtimeBrokerPort,
  SoftDeleteMediaForUserInput,
} from "../ports";
import { LocalSignedDiskStorageAdapter } from "./local-signed-storage";
import { MEDIA_CASCADE_PURGE_DELAY_MS } from "./pg-journal-store";
import {
  S3PresignedStorageAdapter,
  resolveS3ConfigFromEnv,
} from "./s3-presigned-storage";
import type { ObjectStorageAdapter } from "./s3-presigned-storage";

const PENDING_UPLOAD_TTL_MS = 20 * 60_000; // 20 minutes

const EXTENSION_BY_MIME: Readonly<Record<MediaMimeType, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

function generateAttachmentId(): string {
  return `att_${crypto.randomBytes(9).toString("hex")}`;
}

function buildIsolatedObjectKey(
  userId: string,
  parentModule: MediaParentModule,
  attachmentId: string,
  mimeType: MediaMimeType,
  nowMs: number,
): string {
  const dt = new Date(nowMs);
  const yyyy = String(dt.getUTCFullYear());
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const safeExt = EXTENSION_BY_MIME[mimeType];
  return `tenants/${userId}/${parentModule}/${yyyy}-${mm}/${attachmentId}.${safeExt}`;
}

export interface PgMediaVaultOptions {
  readonly db: TanagePgDatabase;
  readonly dbBackend: MediaDbBackend;
  readonly storage: ObjectStorageAdapter;
  readonly realtimeBroker: RealtimeBrokerPort;
  readonly jobQueue: JobQueuePort;
}

export function createObjectStorageAdapter(options: {
  readonly localSigningSecret: string;
  readonly localBaseDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ObjectStorageAdapter {
  const env = options.env ?? process.env;
  const s3Config = resolveS3ConfigFromEnv(env);
  if (s3Config) {
    return new S3PresignedStorageAdapter(s3Config);
  }
  return new LocalSignedDiskStorageAdapter({
    secret: options.localSigningSecret,
    baseDir: options.localBaseDir,
    env,
  });
}

/**
 * Layer 7 Isolated Per-User Media Vault (`MediaVaultPort`):
 * - Strict tenant isolation: EVERY lookup filters by `(user_id, id)`; any cross-user
 *   access ALWAYS returns `404 NOT_FOUND` (even for `owner`)
 * - Anti-TOCTOU 250MB Quota Lock: both `presignUpload` and `confirmUpload` lock the
 *   user's `tenant_sync_heads` row via `.for("update")` and wrap every SQL `SUM`/`COUNT`
 *   with `Number(...)`
 * - Zero Double-Counting at `/confirm`: excludes `id != attachmentId` when summing
 *   active bytes so `reservedPendingBytes` is never added twice
 * - Replay Protection on `/local-put`: strictly rejects PUT unless DB row is currently
 *   `status === "pending_upload" && deleted_at IS NULL`
 */
export class PgMediaVault implements MediaVaultPort {
  readonly storageBackend: MediaStorageBackend;

  private readonly db: TanagePgDatabase;
  private readonly dbBackend: MediaDbBackend;
  private readonly storage: ObjectStorageAdapter;
  private readonly realtimeBroker: RealtimeBrokerPort;
  private readonly jobQueue: JobQueuePort;

  constructor(options: PgMediaVaultOptions) {
    this.db = options.db;
    this.dbBackend = options.dbBackend;
    this.storage = options.storage;
    this.storageBackend = options.storage.storageBackend;
    this.realtimeBroker = options.realtimeBroker;
    this.jobQueue = options.jobQueue;
  }

  async getQuotaSummary(userId: string): Promise<StorageQuotaSummary> {
    const [readyStats, pendingStats] = await Promise.all([
      this.db
        .select({
          totalBytes: sum(mediaAttachments.byteSize),
          filesCount: count(),
        })
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.status, "ready"),
            isNull(mediaAttachments.deletedAt),
          ),
        ),
      this.db
        .select({
          totalBytes: sum(mediaAttachments.byteSize),
        })
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.status, "pending_upload"),
            isNull(mediaAttachments.deletedAt),
          ),
        ),
    ]);

    return {
      ok: true,
      usedBytes: Number(readyStats[0]?.totalBytes ?? 0),
      reservedPendingBytes: Number(pendingStats[0]?.totalBytes ?? 0),
      maxQuotaBytes: MAX_USER_STORAGE_QUOTA_BYTES,
      readyFilesCount: Number(readyStats[0]?.filesCount ?? 0),
      dbBackend: this.dbBackend,
      storageBackend: this.storageBackend,
    };
  }

  async presignUpload(
    input: PresignUploadForUserInput,
  ): Promise<MediaVaultResult<PresignUploadResponse>> {
    const { userId, request, publicBaseOrigin } = input;
    const nowMs = Date.now();

    if (request.byteSize <= 0 || request.byteSize > MAX_ATTACHMENT_BYTES) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        message: "Dung lượng tệp vượt quá giới hạn tối đa 10 MB.",
      };
    }

    const attachmentId = request.attachmentId?.trim() || generateAttachmentId();
    const objectKey = buildIsolatedObjectKey(
      userId,
      request.parentModule,
      attachmentId,
      request.mimeType,
      nowMs,
    );

    const txResult = await this.db.transaction(async (tx) => {
      // Lock per-user sync head row to serialize concurrent presign quota checks (anti-TOCTOU)
      await tx
        .insert(tenantSyncHeads)
        .values({
          userId,
          currentCursor: 0,
          minRetainedCursor: 0,
          updatedAt: nowMs,
        })
        .onConflictDoNothing();

      await tx
        .select({ userId: tenantSyncHeads.userId })
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, userId))
        .for("update");

      const [existingSelf] = await tx
        .select()
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.id, attachmentId),
          ),
        )
        .limit(1);

      if (
        existingSelf &&
        existingSelf.status === "ready" &&
        existingSelf.deletedAt === null
      ) {
        return {
          ok: false as const,
          status: 400 as const,
          code: "BAD_REQUEST" as const,
          message: "Mã tệp đính kèm này đã được xác nhận hoàn tất trước đó.",
        };
      }

      // Limit concurrent pending_upload slots in the last 20 minutes (<= 15)
      const pendingWindowCutoff = nowMs - PENDING_UPLOAD_TTL_MS;
      const [pendingCountRow] = await tx
        .select({ cnt: count() })
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.status, "pending_upload"),
            isNull(mediaAttachments.deletedAt),
            gte(mediaAttachments.createdAt, pendingWindowCutoff),
            ne(mediaAttachments.id, attachmentId),
          ),
        );

      const activePendingCount = Number(pendingCountRow?.cnt ?? 0);
      if (activePendingCount >= MAX_PENDING_UPLOADS_PER_USER) {
        return {
          ok: false as const,
          status: 429 as const,
          code: "TOO_MANY_REQUESTS" as const,
          message: `Bạn đang có quá nhiều phiên tải tệp chờ xác nhận (${MAX_PENDING_UPLOADS_PER_USER} phiên trong 20 phút). Vui lòng chờ hoàn tất hoặc thử lại sau.`,
        };
      }

      // Compute usedBytes + reservedPendingBytes (excluding current attachmentId on retry)
      const [usedRow] = await tx
        .select({ total: sum(mediaAttachments.byteSize) })
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.status, "ready"),
            isNull(mediaAttachments.deletedAt),
            ne(mediaAttachments.id, attachmentId),
          ),
        );

      const [pendingBytesRow] = await tx
        .select({ total: sum(mediaAttachments.byteSize) })
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.status, "pending_upload"),
            isNull(mediaAttachments.deletedAt),
            ne(mediaAttachments.id, attachmentId),
          ),
        );

      const usedBytes = Number(usedRow?.total ?? 0);
      const reservedPendingBytes = Number(pendingBytesRow?.total ?? 0);
      if (
        usedBytes + reservedPendingBytes + request.byteSize >
        MAX_USER_STORAGE_QUOTA_BYTES
      ) {
        return {
          ok: false as const,
          status: 413 as const,
          code: "STORAGE_QUOTA_EXCEEDED" as const,
          message:
            "Kho lưu trữ cá nhân đã đạt trần 250 MB. Hãy xóa bớt tệp cũ trước khi tải tệp mới.",
        };
      }

      const effectiveObjectKey = existingSelf?.objectKey ?? objectKey;
      const effectiveCreatedAt = existingSelf
        ? Number(existingSelf.createdAt)
        : nowMs;

      const [savedRow] = await tx
        .insert(mediaAttachments)
        .values({
          userId,
          id: attachmentId,
          parentModule: request.parentModule,
          parentEntityId: request.parentEntityId,
          objectKey: effectiveObjectKey,
          storageBackend: this.storageBackend,
          originalFileName: request.originalFileName,
          mimeType: request.mimeType,
          byteSize: request.byteSize,
          width: request.width ?? null,
          height: request.height ?? null,
          sha256Hex: request.sha256Hex ?? null,
          microThumbDataUrl: request.microThumbDataUrl ?? null,
          status: "pending_upload",
          caption: request.caption ?? null,
          createdAt: effectiveCreatedAt,
          verifiedAt: null,
          updatedAt: nowMs,
          deletedAt: null,
        })
        .onConflictDoUpdate({
          target: [mediaAttachments.userId, mediaAttachments.id],
          set: {
            parentModule: request.parentModule,
            parentEntityId: request.parentEntityId,
            storageBackend: this.storageBackend,
            originalFileName: request.originalFileName,
            mimeType: request.mimeType,
            byteSize: request.byteSize,
            width: request.width ?? null,
            height: request.height ?? null,
            sha256Hex: request.sha256Hex ?? null,
            microThumbDataUrl: request.microThumbDataUrl ?? null,
            status: "pending_upload",
            caption: request.caption ?? null,
            verifiedAt: null,
            updatedAt: nowMs,
            deletedAt: null,
          },
        })
        .returning();

      return {
        ok: true as const,
        row: savedRow!,
      };
    });

    if (!txResult.ok) {
      return txResult;
    }

    const ticket = await this.storage.createPresignedPut({
      attachmentId: txResult.row.id,
      userId,
      objectKey: txResult.row.objectKey,
      mimeType: txResult.row.mimeType as MediaMimeType,
      expiresSec: PRESIGNED_PUT_TTL_SEC,
      publicBaseOrigin,
    });

    return {
      ok: true,
      data: {
        ok: true,
        attachment: mediaAttachmentRowToRecord(txResult.row),
        uploadUrl: ticket.uploadUrl,
        method: "PUT",
        requiredHeaders: { ...ticket.requiredHeaders },
        expiresAt: ticket.expiresAt,
        storageBackend: this.storageBackend,
      },
    };
  }

  async confirmUpload(
    input: ConfirmUploadForUserInput,
  ): Promise<MediaVaultResult<ConfirmUploadResponse>> {
    const { userId, request, originDeviceId } = input;

    const [existing] = await this.db
      .select()
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          eq(mediaAttachments.id, request.attachmentId),
        ),
      )
      .limit(1);

    if (!existing || existing.deletedAt !== null) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Không tìm thấy tệp đính kèm cần xác nhận.",
      };
    }

    if (existing.status === "ready") {
      const [head] = await this.db
        .select({ currentCursor: tenantSyncHeads.currentCursor })
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, userId))
        .limit(1);

      return {
        ok: true,
        data: {
          ok: true,
          attachment: mediaAttachmentRowToRecord(existing),
          serverCursor: Number(head?.currentCursor ?? 0),
          serverTime: Date.now(),
        },
      };
    }

    // Perform network/disk HEAD verification OUTSIDE the PostgreSQL row lock
    const headInfo = await this.storage.headObject(existing.objectKey);

    let shouldDeleteObject = false;
    const nowMs = Date.now();

    const txOutcome = await this.db.transaction(async (tx) => {
      await tx
        .insert(tenantSyncHeads)
        .values({
          userId,
          currentCursor: 0,
          minRetainedCursor: 0,
          updatedAt: nowMs,
        })
        .onConflictDoNothing();

      const [syncHead] = await tx
        .select()
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, userId))
        .for("update");

      const [lockedRow] = await tx
        .select()
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.id, request.attachmentId),
          ),
        )
        .for("update");

      if (!lockedRow || lockedRow.deletedAt !== null) {
        return {
          ok: false as const,
          status: 404 as const,
          code: "NOT_FOUND" as const,
          message: "Không tìm thấy tệp đính kèm cần xác nhận.",
        };
      }

      if (lockedRow.status === "ready") {
        return {
          ok: true as const,
          alreadyReady: true,
          row: lockedRow,
          serverCursor: Number(syncHead?.currentCursor ?? 0),
        };
      }

      const failAndMark = async (
        status: 413 | 422,
        code: "PAYLOAD_TOO_LARGE" | "STORAGE_QUOTA_EXCEEDED" | "VALIDATION_ERROR",
        message: string,
        deleteBlob: boolean,
      ) => {
        shouldDeleteObject = deleteBlob;
        await tx
          .update(mediaAttachments)
          .set({
            status: "failed",
            updatedAt: nowMs,
          })
          .where(
            and(
              eq(mediaAttachments.userId, userId),
              eq(mediaAttachments.id, lockedRow.id),
            ),
          );
        return { ok: false as const, status, code, message };
      };

      if (!headInfo.exists || headInfo.contentLength === null) {
        return failAndMark(
          422,
          "VALIDATION_ERROR",
          "Chưa tìm thấy tệp nhị phân trên kho lưu trữ để xác nhận.",
          false,
        );
      }

      const actualContentLength = Math.floor(headInfo.contentLength);
      if (actualContentLength <= 0) {
        return failAndMark(
          422,
          "VALIDATION_ERROR",
          "Tệp trên kho lưu trữ rỗng (0 byte) và đã bị hủy.",
          true,
        );
      }

      if (actualContentLength > MAX_ATTACHMENT_BYTES) {
        return failAndMark(
          413,
          "PAYLOAD_TOO_LARGE",
          "Tệp thực tế vượt quá giới hạn tối đa 10 MB và đã bị xóa.",
          true,
        );
      }

      if (
        headInfo.contentType &&
        headInfo.contentType !== lockedRow.mimeType
      ) {
        return failAndMark(
          422,
          "VALIDATION_ERROR",
          `Định dạng tệp thực tế (${headInfo.contentType}) không khớp với MIME đã đăng ký (${lockedRow.mimeType}).`,
          true,
        );
      }

      // Recompute user's active bytes EXCLUDING current `attachmentId` (ZERO double-counting!)
      const [otherActiveRow] = await tx
        .select({ total: sum(mediaAttachments.byteSize) })
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            isNull(mediaAttachments.deletedAt),
            inArray(mediaAttachments.status, ["ready", "pending_upload"]),
            ne(mediaAttachments.id, lockedRow.id),
          ),
        );

      const otherActiveBytes = Number(otherActiveRow?.total ?? 0);
      if (otherActiveBytes + actualContentLength > MAX_USER_STORAGE_QUOTA_BYTES) {
        return failAndMark(
          413,
          "STORAGE_QUOTA_EXCEEDED",
          "Dung lượng tệp thực tế làm vượt trần 250 MB của tài khoản và đã bị xóa.",
          true,
        );
      }

      const nextCursor = Number(syncHead?.currentCursor ?? 0) + 1;
      const nextSha256 =
        request.sha256Hex !== undefined ? request.sha256Hex : lockedRow.sha256Hex;
      const nextThumb =
        request.microThumbDataUrl !== undefined
          ? request.microThumbDataUrl
          : lockedRow.microThumbDataUrl;
      const nextCaption =
        request.caption !== undefined ? request.caption : lockedRow.caption;

      const [updatedRow] = await tx
        .update(mediaAttachments)
        .set({
          byteSize: actualContentLength,
          status: "ready",
          verifiedAt: nowMs,
          updatedAt: nowMs,
          sha256Hex: nextSha256,
          microThumbDataUrl: nextThumb,
          caption: nextCaption,
        })
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.id, lockedRow.id),
          ),
        )
        .returning();

      await tx
        .insert(syncChangeLedger)
        .values({
          userId,
          entityTable: "mediaAttachments",
          entityId: lockedRow.id,
          cursor: nextCursor,
          updatedAt: nowMs,
          fieldTimestamps: {
            caption: nowMs,
            deletedAt: nowMs,
            status: nowMs,
          },
        })
        .onConflictDoUpdate({
          target: [
            syncChangeLedger.userId,
            syncChangeLedger.entityTable,
            syncChangeLedger.entityId,
          ],
          set: {
            cursor: nextCursor,
            updatedAt: nowMs,
            fieldTimestamps: {
              caption: nowMs,
              deletedAt: nowMs,
              status: nowMs,
            },
          },
        });

      await tx
        .update(tenantSyncHeads)
        .set({
          currentCursor: nextCursor,
          updatedAt: nowMs,
        })
        .where(eq(tenantSyncHeads.userId, userId));

      return {
        ok: true as const,
        alreadyReady: false,
        row: updatedRow!,
        serverCursor: nextCursor,
      };
    });

    if (!txOutcome.ok) {
      if (shouldDeleteObject) {
        await this.storage.deleteObject(existing.objectKey).catch(() => undefined);
      }
      return txOutcome;
    }

    if (!txOutcome.alreadyReady) {
      this.realtimeBroker.publishCursorAdvanced(userId, {
        cursor: txOutcome.serverCursor,
        affectedTables: ["mediaAttachments"],
        originDeviceId: originDeviceId ?? request.deviceId ?? "media-upload",
        serverTime: nowMs,
      });
    }

    return {
      ok: true,
      data: {
        ok: true,
        attachment: mediaAttachmentRowToRecord(txOutcome.row),
        serverCursor: txOutcome.serverCursor,
        serverTime: nowMs,
      },
    };
  }

  async getDownloadUrl(
    input: GetDownloadUrlForUserInput,
  ): Promise<MediaVaultResult<DownloadUrlResponse>> {
    const [row] = await this.db
      .select()
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, input.userId),
          eq(mediaAttachments.id, input.attachmentId),
        ),
      )
      .limit(1);

    if (!row || row.deletedAt !== null || row.status !== "ready") {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Không tìm thấy tệp đính kèm thuộc tài khoản của bạn.",
      };
    }

    const ticket = await this.storage.createPresignedGet({
      attachmentId: row.id,
      userId: row.userId,
      objectKey: row.objectKey,
      mimeType: row.mimeType as MediaMimeType,
      originalFileName: row.originalFileName,
      download: input.download,
      expiresSec: PRESIGNED_GET_TTL_SEC,
      publicBaseOrigin: input.publicBaseOrigin,
    });

    return {
      ok: true,
      data: {
        ok: true,
        attachmentId: row.id,
        downloadUrl: ticket.downloadUrl,
        expiresAt: ticket.expiresAt,
        mimeType: row.mimeType as MediaMimeType,
        originalFileName: row.originalFileName,
        byteSize: Number(row.byteSize),
        storageBackend: this.storageBackend,
      },
    };
  }

  async softDeleteAttachment(
    input: SoftDeleteMediaForUserInput,
  ): Promise<MediaVaultResult<DeleteMediaResponse>> {
    const { userId, attachmentId, originDeviceId } = input;
    const nowMs = Date.now();

    const txOutcome = await this.db.transaction(async (tx) => {
      await tx
        .insert(tenantSyncHeads)
        .values({
          userId,
          currentCursor: 0,
          minRetainedCursor: 0,
          updatedAt: nowMs,
        })
        .onConflictDoNothing();

      const [syncHead] = await tx
        .select()
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, userId))
        .for("update");

      const [row] = await tx
        .select()
        .from(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.id, attachmentId),
          ),
        )
        .for("update");

      if (!row) {
        return {
          ok: false as const,
          status: 404 as const,
          code: "NOT_FOUND" as const,
          message: "Không tìm thấy tệp đính kèm cần xóa.",
        };
      }

      if (row.deletedAt !== null) {
        return {
          ok: true as const,
          alreadyDeleted: true,
          deletedAt: Number(row.deletedAt),
          objectKey: row.objectKey,
          serverCursor: Number(syncHead?.currentCursor ?? 0),
        };
      }

      const nextCursor = Number(syncHead?.currentCursor ?? 0) + 1;
      const effectiveUpdatedAt = Math.max(nowMs, Number(row.updatedAt) + 1);

      await tx
        .update(mediaAttachments)
        .set({
          deletedAt: nowMs,
          updatedAt: effectiveUpdatedAt,
        })
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.id, attachmentId),
          ),
        );

      await tx
        .insert(syncChangeLedger)
        .values({
          userId,
          entityTable: "mediaAttachments",
          entityId: attachmentId,
          cursor: nextCursor,
          updatedAt: effectiveUpdatedAt,
          fieldTimestamps: { deletedAt: nowMs },
        })
        .onConflictDoUpdate({
          target: [
            syncChangeLedger.userId,
            syncChangeLedger.entityTable,
            syncChangeLedger.entityId,
          ],
          set: {
            cursor: nextCursor,
            updatedAt: effectiveUpdatedAt,
            fieldTimestamps: { deletedAt: nowMs },
          },
        });

      await tx
        .update(tenantSyncHeads)
        .set({
          currentCursor: nextCursor,
          updatedAt: effectiveUpdatedAt,
        })
        .where(eq(tenantSyncHeads.userId, userId));

      return {
        ok: true as const,
        alreadyDeleted: false,
        deletedAt: nowMs,
        objectKey: row.objectKey,
        serverCursor: nextCursor,
      };
    });

    if (!txOutcome.ok) {
      return txOutcome;
    }

    if (!txOutcome.alreadyDeleted) {
      this.realtimeBroker.publishCursorAdvanced(userId, {
        cursor: txOutcome.serverCursor,
        affectedTables: ["mediaAttachments"],
        originDeviceId: originDeviceId ?? "media-delete",
        serverTime: nowMs,
      });

      await this.jobQueue
        .enqueue(
          "media-purge-object",
          {
            userId,
            attachmentId,
            objectKey: txOutcome.objectKey,
          },
          {
            dedupeKey: `media-purge-${userId}-${attachmentId}`,
            userId,
            delayMs: MEDIA_CASCADE_PURGE_DELAY_MS,
          },
        )
        .catch(() => undefined);
    }

    return {
      ok: true,
      data: {
        ok: true,
        attachmentId,
        deletedAt: txOutcome.deletedAt,
        serverCursor: txOutcome.serverCursor,
        serverTime: nowMs,
      },
    };
  }

  async handleLocalPut(
    input: LocalPutStreamInput,
  ): Promise<LocalPutStreamResult> {
    if (!(this.storage instanceof LocalSignedDiskStorageAdapter)) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Chế độ tải tệp cục bộ không được bật trên máy chủ này.",
      };
    }

    const verified = this.storage.verifyPutToken(input.token);
    if (!verified.ok) {
      return {
        ok: false,
        status: verified.expired ? 410 : 403,
        code: "UNAUTHORIZED",
        message: verified.expired
          ? "Vé tải tệp 60 giây đã hết hạn. Vui lòng xin vé tải mới."
          : "Chữ ký vé tải tệp không hợp lệ.",
      };
    }

    const tokenPayload = verified.payload;

    // Anti-Replay Guard: DB record MUST currently be `status === "pending_upload"` & not deleted
    const [record] = await this.db
      .select()
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, tokenPayload.userId),
          eq(mediaAttachments.id, tokenPayload.attachmentId),
        ),
      )
      .limit(1);

    if (
      !record ||
      record.deletedAt !== null ||
      record.objectKey !== tokenPayload.objectKey ||
      record.status !== "pending_upload"
    ) {
      return {
        ok: false,
        status: 403,
        code: "BAD_REQUEST",
        message:
          "Vé tải tệp không còn hiệu lực (tệp đã được xác nhận hoặc đã bị hủy).",
      };
    }

    if (input.contentType) {
      const normalizedHeaderMime =
        input.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (normalizedHeaderMime !== record.mimeType) {
        return {
          ok: false,
          status: 422,
          code: "VALIDATION_ERROR",
          message: `Header Content-Type (${normalizedHeaderMime}) không khớp với MIME đã đăng ký (${record.mimeType}).`,
        };
      }
    }

    return this.storage.writeLocalPutStream({
      objectKey: record.objectKey,
      expectedMimeType: record.mimeType as MediaMimeType,
      contentLength: input.contentLength,
      body: input.body,
    });
  }

  async handleLocalGet(
    input: LocalGetStreamInput,
  ): Promise<LocalGetStreamResult> {
    if (!(this.storage instanceof LocalSignedDiskStorageAdapter)) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Chế độ đọc tệp cục bộ không được bật trên máy chủ này.",
      };
    }

    const verified = this.storage.verifyGetToken(input.token);
    if (!verified.ok) {
      return {
        ok: false,
        status: verified.expired ? 410 : 403,
        code: "UNAUTHORIZED",
        message: verified.expired
          ? "Vé xem tệp đã hết hạn. Vui lòng tải lại liên kết mới."
          : "Chữ ký vé xem tệp không hợp lệ.",
      };
    }

    const tokenPayload = verified.payload;
    const [record] = await this.db
      .select({
        id: mediaAttachments.id,
        status: mediaAttachments.status,
        deletedAt: mediaAttachments.deletedAt,
        objectKey: mediaAttachments.objectKey,
      })
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, tokenPayload.userId),
          eq(mediaAttachments.id, tokenPayload.attachmentId),
        ),
      )
      .limit(1);

    if (
      !record ||
      record.deletedAt !== null ||
      record.status !== "ready" ||
      record.objectKey !== tokenPayload.objectKey
    ) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Không tìm thấy tệp đính kèm.",
      };
    }

    return this.storage.openLocalGetStream({
      payload: tokenPayload,
      download: input.download,
    });
  }

  /**
   * JIT-checked object deletion for `media-purge-object` worker jobs:
   * Only deletes physical blob if DB row is missing, `deleted_at IS NOT NULL`,
   * or `status === "failed"` (protects restored records inside the 15-min Undo window).
   */
  async purgeAttachmentObjectIfDeleted(
    userId: string,
    attachmentId: string,
    objectKey: string,
  ): Promise<boolean> {
    const [row] = await this.db
      .select({
        deletedAt: mediaAttachments.deletedAt,
        status: mediaAttachments.status,
        objectKey: mediaAttachments.objectKey,
      })
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          eq(mediaAttachments.id, attachmentId),
        ),
      )
      .limit(1);

    if (row && row.deletedAt === null && row.status === "ready") {
      return false;
    }

    const targetKey = row?.objectKey ?? objectKey;
    await this.storage.deleteObject(targetKey);
    return true;
  }

  /**
   * 15-minute background reclamation sweep:
   * 1. Reclaims stale `pending_upload` rows older than 20 minutes -> deletes blob & marks `"failed"`
   * 2. Purges physical blobs for soft-deleted rows older than 30 minutes (`deleted_at < now - 30m`)
   */
  async reclaimExpiredAndSoftDeletedObjects(
    nowMs = Date.now(),
  ): Promise<MediaReclaimSummary> {
    const pendingCutoff = nowMs - PENDING_UPLOAD_TTL_MS;
    const deletedCutoff = nowMs - MEDIA_CASCADE_PURGE_DELAY_MS;

    const expiredPending = await this.db
      .select({
        userId: mediaAttachments.userId,
        id: mediaAttachments.id,
        objectKey: mediaAttachments.objectKey,
      })
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.status, "pending_upload"),
          lt(mediaAttachments.createdAt, pendingCutoff),
        ),
      );

    let reclaimedPendingCount = 0;
    for (const row of expiredPending) {
      await this.storage.deleteObject(row.objectKey).catch(() => undefined);
      await this.db
        .update(mediaAttachments)
        .set({ status: "failed", updatedAt: nowMs })
        .where(
          and(
            eq(mediaAttachments.userId, row.userId),
            eq(mediaAttachments.id, row.id),
            eq(mediaAttachments.status, "pending_upload"),
          ),
        );
      reclaimedPendingCount += 1;
    }

    const softDeletedPastGrace = await this.db
      .select({
        userId: mediaAttachments.userId,
        id: mediaAttachments.id,
        objectKey: mediaAttachments.objectKey,
      })
      .from(mediaAttachments)
      .where(
        and(
          isNotNull(mediaAttachments.deletedAt),
          lt(mediaAttachments.deletedAt, deletedCutoff),
          isNotNull(mediaAttachments.verifiedAt),
        ),
      );

    let purgedDeletedCount = 0;
    for (const row of softDeletedPastGrace) {
      await this.storage.deleteObject(row.objectKey).catch(() => undefined);
      // Clear verifiedAt once physical blob is purged so subsequent 15-min sweeps don't re-issue DELETEs
      await this.db
        .update(mediaAttachments)
        .set({ verifiedAt: null })
        .where(
          and(
            eq(mediaAttachments.userId, row.userId),
            eq(mediaAttachments.id, row.id),
            isNotNull(mediaAttachments.deletedAt),
          ),
        );
      purgedDeletedCount += 1;
    }

    return {
      reclaimedPendingCount,
      purgedDeletedCount,
    };
  }
}
