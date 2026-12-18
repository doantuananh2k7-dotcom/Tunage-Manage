import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  MAX_ATTACHMENT_BYTES,
  PRESIGNED_GET_TTL_SEC,
  PRESIGNED_PUT_TTL_SEC,
} from "../../shared/contracts";
import type { MediaMimeType } from "../../shared/contracts";
import type { LocalGetStreamResult, LocalPutStreamResult } from "../ports";
import { buildRfc5987ContentDisposition } from "./s3-presigned-storage";
import type {
  CreatePresignedGetParams,
  CreatePresignedPutParams,
  HeadObjectResult,
  ObjectStorageAdapter,
  PresignedGetTicket,
  PresignedPutTicket,
} from "./s3-presigned-storage";

export interface LocalPutTokenPayload {
  readonly kind: "put";
  readonly attachmentId: string;
  readonly userId: string;
  readonly objectKey: string;
  readonly mimeType: MediaMimeType;
  readonly exp: number;
}

export interface LocalGetTokenPayload {
  readonly kind: "get";
  readonly attachmentId: string;
  readonly userId: string;
  readonly objectKey: string;
  readonly mimeType: MediaMimeType;
  readonly originalFileName: string;
  readonly download: boolean;
  readonly exp: number;
}

export interface LocalSignedDiskStorageOptions {
  readonly secret: string;
  readonly baseDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Inspects file header magic bytes and verifies an EXACT match against the
 * `expectedMimeType` declared when the upload ticket was issued:
 * - `image/jpeg`: FF D8 FF
 * - `image/png`: 89 50 4E 47 0D 0A 1A 0A
 * - `image/webp`: >= 12 bytes, `RIFF` at 0..3 AND `WEBP` at 8..11
 * - `application/pdf`: `%PDF-` at 0..4
 */
export function detectMagicMimeType(header: Uint8Array): MediaMimeType | null {
  if (
    header.length >= 3 &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    header[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return "image/png";
  }

  if (
    header.length >= 12 &&
    header[0] === 0x52 && // R
    header[1] === 0x49 && // I
    header[2] === 0x46 && // F
    header[3] === 0x46 && // F
    header[8] === 0x57 && // W
    header[9] === 0x45 && // E
    header[10] === 0x42 && // B
    header[11] === 0x50 // P
  ) {
    return "image/webp";
  }

  if (
    header.length >= 5 &&
    header[0] === 0x25 && // %
    header[1] === 0x50 && // P
    header[2] === 0x44 && // D
    header[3] === 0x46 && // F
    header[4] === 0x2d // -
  ) {
    return "application/pdf";
  }

  return null;
}

export function matchesExpectedMagicBytes(
  header: Uint8Array,
  expectedMimeType: MediaMimeType,
): boolean {
  return detectMagicMimeType(header) === expectedMimeType;
}

/**
 * Layer 7 Local Signed Disk Object Storage Adapter (`.data/object-storage/`):
 * - Matches Docker volume `/app/.data/object-storage` 1:1
 * - Returns proxy-aware public URLs (`${publicBaseOrigin}/api/v1/media/local-put/:token`)
 *   safe for iPhone/Samsung over LAN, Tunnel, and Docker reverse proxies
 * - Streaming upload enforces 10MB cap mid-stream (`413`), verifies exact magic bytes
 *   matching `record.mimeType`, commits via atomic `.tmp -> rename`, and ALWAYS unlinks
 *   `.tmp` on any failure
 * - Streaming download attaches `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`,
 *   `Cache-Control: private, max-age=300`, and RFC 5987 `Content-Disposition`
 */
export class LocalSignedDiskStorageAdapter implements ObjectStorageAdapter {
  readonly storageBackend = "local-signed" as const;

  private readonly secret: string;
  private readonly baseDir: string;

  constructor(options: LocalSignedDiskStorageOptions) {
    const env = options.env ?? process.env;
    this.secret = options.secret;
    const rawDir =
      options.baseDir?.trim() ||
      env.TANAGE_OBJECT_STORAGE_DIR?.trim() ||
      path.resolve(process.cwd(), ".data", "object-storage");
    this.baseDir = path.isAbsolute(rawDir)
      ? rawDir
      : path.resolve(process.cwd(), rawDir);
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  private signPayload(payloadB64: string): string {
    return crypto
      .createHmac("sha256", `${this.secret}::tanage-local-media-v1`)
      .update(payloadB64, "utf8")
      .digest("base64url");
  }

  private createSignedToken(
    payload: LocalPutTokenPayload | LocalGetTokenPayload,
  ): string {
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sig = this.signPayload(payloadB64);
    return `${payloadB64}.${sig}`;
  }

  private verifySignedToken<T extends LocalPutTokenPayload | LocalGetTokenPayload>(
    token: string,
    expectedKind: T["kind"],
  ): { readonly ok: true; readonly payload: T } | { readonly ok: false; readonly expired: boolean } {
    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0 || dotIdx >= token.length - 1) {
      return { ok: false, expired: false };
    }

    const payloadB64 = token.slice(0, dotIdx);
    const providedSig = token.slice(dotIdx + 1);
    const expectedSig = this.signPayload(payloadB64);

    const providedHash = crypto
      .createHash("sha256")
      .update(providedSig, "utf8")
      .digest();
    const expectedHash = crypto
      .createHash("sha256")
      .update(expectedSig, "utf8")
      .digest();

    if (!crypto.timingSafeEqual(providedHash, expectedHash)) {
      return { ok: false, expired: false };
    }

    try {
      const decoded = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      ) as Partial<T>;

      if (
        decoded.kind !== expectedKind ||
        typeof decoded.attachmentId !== "string" ||
        typeof decoded.userId !== "string" ||
        typeof decoded.objectKey !== "string" ||
        typeof decoded.mimeType !== "string" ||
        typeof decoded.exp !== "number"
      ) {
        return { ok: false, expired: false };
      }

      if (decoded.exp <= Date.now()) {
        return { ok: false, expired: true };
      }

      return { ok: true, payload: decoded as T };
    } catch {
      return { ok: false, expired: false };
    }
  }

  verifyPutToken(token: string) {
    return this.verifySignedToken<LocalPutTokenPayload>(token, "put");
  }

  verifyGetToken(token: string) {
    return this.verifySignedToken<LocalGetTokenPayload>(token, "get");
  }

  resolveSafeObjectPath(objectKey: string): string {
    const cleanSegments = objectKey
      .split("/")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (
      cleanSegments.length === 0 ||
      cleanSegments.some((s) => s === "." || s === ".." || s.includes("\\"))
    ) {
      throw new Error("objectKey không hợp lệ.");
    }

    const resolvedBase = path.resolve(this.baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...cleanSegments);
    if (
      resolvedTarget !== resolvedBase &&
      !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)
    ) {
      throw new Error("Phát hiện đường dẫn objectKey vượt ngoài thư mục lưu trữ.");
    }
    return resolvedTarget;
  }

  async createPresignedPut(
    params: CreatePresignedPutParams,
  ): Promise<PresignedPutTicket> {
    const expiresSec = Math.max(
      10,
      Math.min(300, Math.floor(params.expiresSec ?? PRESIGNED_PUT_TTL_SEC)),
    );
    const expiresAt = Date.now() + expiresSec * 1000;
    const token = this.createSignedToken({
      kind: "put",
      attachmentId: params.attachmentId,
      userId: params.userId,
      objectKey: params.objectKey,
      mimeType: params.mimeType,
      exp: expiresAt,
    });
    const origin = params.publicBaseOrigin.replace(/\/+$/, "");

    return {
      uploadUrl: `${origin}/api/v1/media/local-put/${token}`,
      requiredHeaders: {
        "Content-Type": params.mimeType,
      },
      expiresAt,
    };
  }

  async createPresignedGet(
    params: CreatePresignedGetParams,
  ): Promise<PresignedGetTicket> {
    const expiresSec = Math.max(
      60,
      Math.min(3600, Math.floor(params.expiresSec ?? PRESIGNED_GET_TTL_SEC)),
    );
    const expiresAt = Date.now() + expiresSec * 1000;
    const token = this.createSignedToken({
      kind: "get",
      attachmentId: params.attachmentId,
      userId: params.userId,
      objectKey: params.objectKey,
      mimeType: params.mimeType,
      originalFileName: params.originalFileName,
      download: params.download,
      exp: expiresAt,
    });
    const origin = params.publicBaseOrigin.replace(/\/+$/, "");
    const suffix = params.download ? "?download=1" : "";

    return {
      downloadUrl: `${origin}/api/v1/media/local-get/${token}${suffix}`,
      expiresAt,
    };
  }

  async writeLocalPutStream(params: {
    readonly objectKey: string;
    readonly expectedMimeType: MediaMimeType;
    readonly contentLength: number | null;
    readonly body: ReadableStream<Uint8Array> | null;
  }): Promise<LocalPutStreamResult> {
    if (
      params.contentLength !== null &&
      params.contentLength > MAX_ATTACHMENT_BYTES
    ) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        message: "Tệp tải lên vượt quá giới hạn tối đa 10 MB.",
      };
    }

    if (!params.body) {
      return {
        ok: false,
        status: 400,
        code: "BAD_REQUEST",
        message: "Thiếu dữ liệu nhị phân tải lên.",
      };
    }

    let finalPath: string;
    try {
      finalPath = this.resolveSafeObjectPath(params.objectKey);
    } catch {
      return {
        ok: false,
        status: 400,
        code: "BAD_REQUEST",
        message: "Đường dẫn lưu trữ tệp không hợp lệ.",
      };
    }

    await fsPromises.mkdir(path.dirname(finalPath), { recursive: true });
    const tmpPath = `${finalPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;

    let fileHandle: fsPromises.FileHandle | null = null;
    let renamed = false;

    try {
      fileHandle = await fsPromises.open(tmpPath, "w");
      const reader = params.body.getReader();
      const sha256 = crypto.createHash("sha256");
      const headerProbe = new Uint8Array(16);
      let headerFilled = 0;
      let totalBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          totalBytes += value.byteLength;
          if (totalBytes > MAX_ATTACHMENT_BYTES) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              status: 413,
              code: "PAYLOAD_TOO_LARGE",
              message: "Tệp tải lên vượt quá giới hạn tối đa 10 MB.",
            };
          }

          if (headerFilled < headerProbe.length) {
            const take = Math.min(
              headerProbe.length - headerFilled,
              value.byteLength,
            );
            headerProbe.set(value.subarray(0, take), headerFilled);
            headerFilled += take;
          }

          sha256.update(value);
          await fileHandle.write(value);
        }
      } finally {
        reader.releaseLock();
      }

      if (totalBytes <= 0) {
        return {
          ok: false,
          status: 422,
          code: "VALIDATION_ERROR",
          message: "Tệp tải lên rỗng (0 byte).",
        };
      }

      const headerSlice = headerProbe.subarray(0, headerFilled);
      if (!matchesExpectedMagicBytes(headerSlice, params.expectedMimeType)) {
        return {
          ok: false,
          status: 422,
          code: "VALIDATION_ERROR",
          message: `Chữ ký định dạng tệp thực tế không khớp với loại MIME đã đăng ký (${params.expectedMimeType}).`,
        };
      }

      await fileHandle.close();
      fileHandle = null;

      await fsPromises.rename(tmpPath, finalPath);
      renamed = true;

      return {
        ok: true,
        byteSize: totalBytes,
        etag: `"${sha256.digest("hex")}"`,
      };
    } catch {
      return {
        ok: false,
        status: 400,
        code: "BAD_REQUEST",
        message: "Không thể ghi tệp vào kho lưu trữ cục bộ.",
      };
    } finally {
      if (fileHandle) {
        await fileHandle.close().catch(() => undefined);
      }
      if (!renamed) {
        await fsPromises.unlink(tmpPath).catch(() => undefined);
      }
    }
  }

  async openLocalGetStream(params: {
    readonly payload: LocalGetTokenPayload;
    readonly download: boolean;
  }): Promise<LocalGetStreamResult> {
    let finalPath: string;
    try {
      finalPath = this.resolveSafeObjectPath(params.payload.objectKey);
    } catch {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Không tìm thấy tệp đính kèm.",
      };
    }

    let stats: fs.Stats;
    try {
      stats = await fsPromises.stat(finalPath);
      if (!stats.isFile()) {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          message: "Không tìm thấy tệp đính kèm.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Không tìm thấy tệp đính kèm.",
      };
    }

    const nodeStream = fs.createReadStream(finalPath);
    const webStream = Readable.toWeb(
      nodeStream,
    ) as unknown as ReadableStream<Uint8Array>;
    const forceDownload = params.download || params.payload.download;

    return {
      ok: true,
      stream: webStream,
      contentType: params.payload.mimeType,
      contentLength: stats.size,
      contentDisposition: buildRfc5987ContentDisposition(
        params.payload.originalFileName,
        forceDownload,
      ),
      cacheControl: "private, max-age=300",
      contentSecurityPolicy: "sandbox",
    };
  }

  async headObject(objectKey: string): Promise<HeadObjectResult> {
    let finalPath: string;
    try {
      finalPath = this.resolveSafeObjectPath(objectKey);
    } catch {
      return {
        exists: false,
        contentLength: null,
        contentType: null,
        etag: null,
      };
    }

    try {
      const stats = await fsPromises.stat(finalPath);
      if (!stats.isFile()) {
        return {
          exists: false,
          contentLength: null,
          contentType: null,
          etag: null,
        };
      }

      const handle = await fsPromises.open(finalPath, "r");
      let detectedMime: MediaMimeType | null = null;
      try {
        const buf = new Uint8Array(16);
        const { bytesRead } = await handle.read(buf, 0, 16, 0);
        detectedMime = detectMagicMimeType(buf.subarray(0, bytesRead));
      } finally {
        await handle.close().catch(() => undefined);
      }

      return {
        exists: true,
        contentLength: stats.size,
        contentType: detectedMime,
        etag: `"${stats.size}-${Math.floor(stats.mtimeMs)}"`,
      };
    } catch {
      return {
        exists: false,
        contentLength: null,
        contentType: null,
        etag: null,
      };
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    let finalPath: string;
    try {
      finalPath = this.resolveSafeObjectPath(objectKey);
    } catch {
      return;
    }

    await fsPromises.unlink(finalPath).catch((error: unknown) => {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code !== "ENOENT") {
        throw error;
      }
    });
  }
}
