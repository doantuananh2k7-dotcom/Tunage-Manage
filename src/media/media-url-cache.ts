import {
  registerMediaFullCachePurger,
  registerMediaLocalUrlRevoker,
} from "@/media/media-abort-registry";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import type {
  DownloadUrlResponse,
  MediaMimeType,
  MediaStorageBackend,
} from "../../shared/contracts";

/* ============================================================================
 * Layer 7 Media Signed Download URL Cache & Local ObjectURL Registry
 * - Caches server-signed GET tickets (`expiresAt` with 60s safety refresh buffer)
 * - Tracks every created `blob:` URL so account purge / deletion / upload finish
 *   revokes them cleanly without RAM leaks
 * ========================================================================== */

const SIGNED_URL_REFRESH_BUFFER_MS = 60_000;

export interface CachedSignedDownloadEntry {
  readonly attachmentId: string;
  readonly downloadUrl: string;
  readonly expiresAt: number;
  readonly mimeType: MediaMimeType;
  readonly originalFileName: string;
  readonly byteSize: number;
  readonly storageBackend: MediaStorageBackend;
}

class MediaUrlCache {
  private readonly rpcClient = createTanageRpcClient("");
  private readonly signedUrls = new Map<string, CachedSignedDownloadEntry>();
  private readonly inflightRequests = new Map<
    string,
    Promise<CachedSignedDownloadEntry>
  >();
  private readonly localBlobUrls = new Map<string, string>();

  constructor() {
    registerMediaLocalUrlRevoker((attachmentId) => {
      this.revokeLocalBlobUrl(attachmentId);
    });
    registerMediaFullCachePurger(() => {
      this.revokeAllAndClear();
    });
  }

  private signedCacheKey(attachmentId: string, download: boolean): string {
    return `${attachmentId}:${download ? "1" : "0"}`;
  }

  getCachedSignedUrl(
    attachmentId: string,
    download = false,
  ): CachedSignedDownloadEntry | null {
    const key = this.signedCacheKey(attachmentId, download);
    const entry = this.signedUrls.get(key);
    if (!entry) return null;
    if (entry.expiresAt - Date.now() <= SIGNED_URL_REFRESH_BUFFER_MS) {
      this.signedUrls.delete(key);
      return null;
    }
    return entry;
  }

  async resolveSignedDownloadUrl(
    attachmentId: string,
    options: { readonly download?: boolean; readonly forceRefresh?: boolean } = {},
  ): Promise<CachedSignedDownloadEntry> {
    const download = options.download ?? false;
    const key = this.signedCacheKey(attachmentId, download);

    if (!options.forceRefresh) {
      const cached = this.getCachedSignedUrl(attachmentId, download);
      if (cached) return cached;
    }

    if (!networkController.isEffectiveOnline()) {
      throw new Error(
        "Thiết bị đang ngoại tuyến — không thể xin vé tải tệp từ kho lưu trữ.",
      );
    }

    const existingPromise = this.inflightRequests.get(key);
    if (existingPromise && !options.forceRefresh) {
      return existingPromise;
    }

    const work = (async (): Promise<CachedSignedDownloadEntry> => {
      const res = await this.rpcClient.api.v1.media[":id"]["download-url"].$get({
        param: { id: attachmentId },
        query: download ? { download: "1" } : {},
      });

      if (res.status === 401) {
        throw new Error(
          "Phiên đăng nhập đã hết hạn — vui lòng đăng nhập lại để xem tệp đính kèm.",
        );
      }

      if (res.status === 404) {
        throw new Error(
          "Không tìm thấy tệp đính kèm hoặc tệp đã bị xóa khỏi kho lưu trữ.",
        );
      }

      if (res.status !== 200) {
        throw new Error(`Không thể cấp vé tải tệp (HTTP ${res.status}).`);
      }

      const body = (await res.json()) as DownloadUrlResponse;
      const entry: CachedSignedDownloadEntry = {
        attachmentId: body.attachmentId,
        downloadUrl: body.downloadUrl,
        expiresAt: body.expiresAt,
        mimeType: body.mimeType,
        originalFileName: body.originalFileName,
        byteSize: body.byteSize,
        storageBackend: body.storageBackend,
      };
      this.signedUrls.set(key, entry);
      return entry;
    })();

    this.inflightRequests.set(key, work);
    try {
      return await work;
    } finally {
      if (this.inflightRequests.get(key) === work) {
        this.inflightRequests.delete(key);
      }
    }
  }

  getOrCreateLocalBlobUrl(
    attachmentId: string,
    bytes: ArrayBuffer,
    mimeType: MediaMimeType,
  ): string {
    const existing = this.localBlobUrls.get(attachmentId);
    if (existing) return existing;
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    this.localBlobUrls.set(attachmentId, url);
    return url;
  }

  revokeLocalBlobUrl(attachmentId: string): void {
    const existing = this.localBlobUrls.get(attachmentId);
    if (existing) {
      this.localBlobUrls.delete(attachmentId);
      try {
        URL.revokeObjectURL(existing);
      } catch {
        // Ignore already-revoked ObjectURL
      }
    }
    this.signedUrls.delete(this.signedCacheKey(attachmentId, false));
    this.signedUrls.delete(this.signedCacheKey(attachmentId, true));
  }

  revokeAllAndClear(): void {
    for (const [attachmentId, url] of this.localBlobUrls.entries()) {
      this.localBlobUrls.delete(attachmentId);
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked ObjectURL
      }
    }
    this.signedUrls.clear();
    this.inflightRequests.clear();
  }
}

export const mediaUrlCache = new MediaUrlCache();
