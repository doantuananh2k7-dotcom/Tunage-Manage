import { z } from "zod";
import {
  DeviceIdSchema,
  EntityIdSchema,
  EpochMsSchema,
  NonNegativeIntSchema,
  PositiveEpochMsSchema,
  SyncStatusSchema,
} from "./primitives.schema";

/* ============================================================================
 * Tanage Layer 7 — Strictly Personal Media Attachments & Presigned S3 Storage
 * Pure TypeScript + Zod — ZERO DOM / ZERO node:* / ZERO shared-folder concepts.
 * Every object belongs exclusively to a single `userId` (`tenants/${userId}/...`).
 * ========================================================================== */

export const ALLOWED_MEDIA_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_USER_STORAGE_QUOTA_BYTES = 250 * 1024 * 1024; // 250 MB per isolated user
export const MAX_PENDING_UPLOADS_PER_USER = 15;
export const PRESIGNED_PUT_TTL_SEC = 60;
export const PRESIGNED_GET_TTL_SEC = 900;

export const MediaMimeTypeSchema = z.enum(ALLOWED_MEDIA_MIME_TYPES);

export const MediaParentModuleSchema = z.enum([
  "tutoring_class",
  "tutoring_session",
  "academic_course",
  "academic_deadline",
  "routine_expense",
  "codelab_snippet",
]);

export const MediaAttachmentStatusSchema = z.enum([
  "pending_upload",
  "ready",
  "failed",
]);

export const MediaDbBackendSchema = z.enum(["postgres-js", "pglite"]);
export const MediaStorageBackendSchema = z.enum([
  "s3-presigned",
  "local-signed",
]);

export const MediaAttachmentIdSchema = z
  .string()
  .trim()
  .min(4, "Mã tệp đính kèm tối thiểu 4 ký tự")
  .max(128, "Mã tệp đính kèm tối đa 128 ký tự");

export const MediaSha256HexSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Mã băm SHA-256 phải gồm đúng 64 ký tự hex chữ thường");

export const MediaAttachmentRecordBaseSchema = z.object({
  id: MediaAttachmentIdSchema,
  parentModule: MediaParentModuleSchema,
  parentEntityId: EntityIdSchema,
  originalFileName: z
    .string()
    .trim()
    .min(1, "Tên tệp gốc không được rỗng")
    .max(180, "Tên tệp gốc tối đa 180 ký tự"),
  mimeType: MediaMimeTypeSchema,
  byteSize: z
    .number()
    .int("Dung lượng tệp phải là số nguyên byte")
    .positive("Dung lượng tệp phải lớn hơn 0 byte")
    .max(
      MAX_ATTACHMENT_BYTES,
      `Tệp vượt quá giới hạn tối đa ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
    ),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  sha256Hex: MediaSha256HexSchema.nullable(),
  microThumbDataUrl: z.string().max(4096).nullable(),
  status: MediaAttachmentStatusSchema,
  caption: z.string().max(240).nullable(),
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
  syncStatus: SyncStatusSchema,
  deletedAt: PositiveEpochMsSchema.nullable(),
  hasEverSynced: z.boolean().optional(),
});

export const MediaAttachmentRecordSchema = MediaAttachmentRecordBaseSchema;
export const MediaAttachmentPatchSchema =
  MediaAttachmentRecordBaseSchema.partial();

/* ============================================================================
 * Presigned Upload, Confirmation, Download & Quota RPC Contracts
 * ========================================================================== */

export const PresignUploadRequestSchema = z.object({
  attachmentId: MediaAttachmentIdSchema.optional(),
  parentModule: MediaParentModuleSchema,
  parentEntityId: EntityIdSchema,
  originalFileName: z
    .string()
    .trim()
    .min(1, "Tên tệp gốc không được rỗng")
    .max(180, "Tên tệp gốc tối đa 180 ký tự"),
  mimeType: MediaMimeTypeSchema,
  byteSize: z
    .number()
    .int("Dung lượng tệp phải là số nguyên byte")
    .positive("Dung lượng tệp phải lớn hơn 0 byte")
    .max(
      MAX_ATTACHMENT_BYTES,
      `Tệp vượt quá giới hạn tối đa ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
    ),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  sha256Hex: MediaSha256HexSchema.nullable().optional(),
  microThumbDataUrl: z.string().max(4096).nullable().optional(),
  caption: z.string().max(240).nullable().optional(),
});

export const PresignUploadResponseSchema = z.object({
  ok: z.literal(true),
  attachment: MediaAttachmentRecordSchema,
  uploadUrl: z.string().url("uploadUrl không hợp lệ"),
  method: z.literal("PUT"),
  requiredHeaders: z.record(z.string(), z.string()),
  expiresAt: EpochMsSchema,
  storageBackend: MediaStorageBackendSchema,
});

export const ConfirmUploadRequestSchema = z.object({
  attachmentId: MediaAttachmentIdSchema,
  deviceId: DeviceIdSchema.optional(),
  sha256Hex: MediaSha256HexSchema.nullable().optional(),
  microThumbDataUrl: z.string().max(4096).nullable().optional(),
  caption: z.string().max(240).nullable().optional(),
});

export const ConfirmUploadResponseSchema = z.object({
  ok: z.literal(true),
  attachment: MediaAttachmentRecordSchema,
  serverCursor: NonNegativeIntSchema,
  serverTime: EpochMsSchema,
});

export const DownloadUrlQuerySchema = z.object({
  download: z.enum(["0", "1"]).optional(),
});

export const DownloadUrlResponseSchema = z.object({
  ok: z.literal(true),
  attachmentId: MediaAttachmentIdSchema,
  downloadUrl: z.string().url("downloadUrl không hợp lệ"),
  expiresAt: EpochMsSchema,
  mimeType: MediaMimeTypeSchema,
  originalFileName: z.string().min(1).max(180),
  byteSize: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  storageBackend: MediaStorageBackendSchema,
});

export const DeleteMediaResponseSchema = z.object({
  ok: z.literal(true),
  attachmentId: MediaAttachmentIdSchema,
  deletedAt: EpochMsSchema,
  serverCursor: NonNegativeIntSchema,
  serverTime: EpochMsSchema,
});

export const StorageQuotaSummarySchema = z.object({
  ok: z.literal(true),
  usedBytes: NonNegativeIntSchema,
  reservedPendingBytes: NonNegativeIntSchema,
  maxQuotaBytes: NonNegativeIntSchema,
  readyFilesCount: NonNegativeIntSchema,
  dbBackend: MediaDbBackendSchema,
  storageBackend: MediaStorageBackendSchema,
});

/* ============================================================================
 * Exported Types
 * ========================================================================== */

export type MediaMimeType = z.infer<typeof MediaMimeTypeSchema>;
export type MediaParentModule = z.infer<typeof MediaParentModuleSchema>;
export type MediaAttachmentStatus = z.infer<typeof MediaAttachmentStatusSchema>;
export type MediaDbBackend = z.infer<typeof MediaDbBackendSchema>;
export type MediaStorageBackend = z.infer<typeof MediaStorageBackendSchema>;
export type MediaAttachmentRecord = Readonly<
  z.infer<typeof MediaAttachmentRecordSchema>
>;
export type PresignUploadRequest = z.infer<typeof PresignUploadRequestSchema>;
export type PresignUploadResponse = z.infer<typeof PresignUploadResponseSchema>;
export type ConfirmUploadRequest = z.infer<typeof ConfirmUploadRequestSchema>;
export type ConfirmUploadResponse = z.infer<typeof ConfirmUploadResponseSchema>;
export type DownloadUrlQuery = z.infer<typeof DownloadUrlQuerySchema>;
export type DownloadUrlResponse = z.infer<typeof DownloadUrlResponseSchema>;
export type DeleteMediaResponse = z.infer<typeof DeleteMediaResponseSchema>;
export type StorageQuotaSummary = z.infer<typeof StorageQuotaSummarySchema>;
