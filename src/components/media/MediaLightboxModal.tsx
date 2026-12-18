import { useCallback, useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  Share2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import { db } from "@/db/tanage-db";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { mediaUrlCache } from "@/media/media-url-cache";
import type { CachedSignedDownloadEntry } from "@/media/media-url-cache";
import type { HydratedMediaAttachment } from "@/queries/use-media-queries";

export interface MediaLightboxModalProps {
  readonly item: HydratedMediaAttachment | null;
  readonly onClose: () => void;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function supportsFileWebShare(): boolean {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof navigator.canShare !== "function" ||
    typeof File === "undefined"
  ) {
    return false;
  }
  try {
    const probe = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "t.pdf", {
      type: "application/pdf",
    });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

/**
 * Full-Screen Lightbox (Images) & Standalone-PWA-Safe PDF Opener:
 * - Images (`image/*`): in-app zoomable Lightbox respecting `safe-area-inset-*`,
 *   supporting offline `pendingBlobs` preview & server signed URLs.
 * - PDF (`application/pdf`): NEVER traps iOS Home Screen Standalone PWA on a
 *   same-origin inline PDF with no Back button!
 *   1. Priority #1: Web Share Level 2 (`navigator.share({ files: [...] })`) for
 *      iOS QuickLook / Save to Files / Samsung PDF Viewer (works 100% offline for
 *      pendingBlobs!).
 *   2. Cross-origin S3/R2 (`s3-presigned`): `<a target="_blank" rel="noopener noreferrer">`
 *      opens SFSafariViewController with built-in Done button.
 *   3. Same-origin Local Signed (`local-signed`): MUST use `?download=1` + `download`
 *      attribute so OS download tray handles it cleanly without hijacking PWA frame.
 */
export function MediaLightboxModal({ item, onClose }: MediaLightboxModalProps) {
  const open = item !== null;
  const overlayId = useId();
  const { portalContainer, registerOverlay, unregisterOverlay } =
    useShellPortal();

  const [zoomed, setZoomed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localImageUrl, setLocalImageUrl] = useState<string | null>(null);
  const [localBytesAvailable, setLocalBytesAvailable] = useState(false);
  const [signedInline, setSignedInline] =
    useState<CachedSignedDownloadEntry | null>(null);
  const [signedLocalDownload, setSignedLocalDownload] =
    useState<CachedSignedDownloadEntry | null>(null);

  const canShareFiles = supportsFileWebShare();

  useOverlayBackBridge(open, onClose);

  useEffect(() => {
    if (!open) {
      unregisterOverlay(overlayId);
      return undefined;
    }
    registerOverlay(overlayId);
    return () => {
      unregisterOverlay(overlayId);
    };
  }, [open, overlayId, registerOverlay, unregisterOverlay]);

  useEffect(() => {
    if (!item) {
      setZoomed(false);
      setErrorMsg(null);
      setLocalImageUrl(null);
      setLocalBytesAvailable(false);
      setSignedInline(null);
      setSignedLocalDownload(null);
      setIsLoading(false);
      return undefined;
    }

    let active = true;
    const { record } = item;
    const isPdf = record.mimeType === "application/pdf";

    setZoomed(false);
    setErrorMsg(null);
    setLocalImageUrl(null);
    setLocalBytesAvailable(false);
    setSignedInline(null);
    setSignedLocalDownload(null);
    setIsLoading(true);

    void (async () => {
      try {
        const pendingBlob = await db.pendingBlobs.get(record.id);
        if (!active) return;

        if (pendingBlob) {
          setLocalBytesAvailable(true);
          if (!isPdf) {
            const objectUrl = mediaUrlCache.getOrCreateLocalBlobUrl(
              record.id,
              pendingBlob.bytes,
              pendingBlob.mimeType,
            );
            setLocalImageUrl(objectUrl);
          }
          setIsLoading(false);
          return;
        }

        if (record.status !== "ready") {
          setErrorMsg(
            "Tệp chưa hoàn tất tải lên và không còn bản đệm cục bộ trên thiết bị này.",
          );
          setIsLoading(false);
          return;
        }

        const inlineEntry = await mediaUrlCache.resolveSignedDownloadUrl(
          record.id,
          { download: false },
        );
        if (!active) return;
        setSignedInline(inlineEntry);

        // For same-origin local-signed PDFs, ALWAYS fetch the `?download=1` ticket
        // so Standalone PWA triggers the OS download sheet instead of a trapped view.
        if (isPdf && inlineEntry.storageBackend === "local-signed") {
          const dlEntry = await mediaUrlCache.resolveSignedDownloadUrl(
            record.id,
            { download: true },
          );
          if (!active) return;
          setSignedLocalDownload(dlEntry);
        }
      } catch (error) {
        if (!active) return;
        setErrorMsg(
          error instanceof Error
            ? error.message
            : "Không thể tải tệp đính kèm.",
        );
      } finally {
        if (active) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [item]);

  const handleShareNativeFile = useCallback(async () => {
    if (!item || isSharing) return;
    const { record } = item;

    if (!canShareFiles) {
      toast.info(
        "Trình duyệt này chưa hỗ trợ chia sẻ tệp trực tiếp — hãy dùng nút mở/tải bên dưới.",
      );
      return;
    }

    setIsSharing(true);
    haptics.tick();
    try {
      let bytes: ArrayBuffer | null = null;
      const pendingBlob = await db.pendingBlobs.get(record.id);
      if (pendingBlob) {
        bytes = pendingBlob.bytes;
      } else {
        const entry =
          signedInline ??
          (await mediaUrlCache.resolveSignedDownloadUrl(record.id, {
            download: false,
          }));
        const res = await fetch(entry.downloadUrl);
        if (!res.ok) {
          throw new Error(`Không thể tải nội dung tệp (HTTP ${res.status}).`);
        }
        bytes = await res.arrayBuffer();
      }

      const file = new File([bytes], record.originalFileName, {
        type: record.mimeType,
      });

      await navigator.share({
        files: [file],
        title: record.originalFileName,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return;
      }
      toast.error(
        error instanceof Error
          ? error.message
          : "Không thể mở khay chia sẻ hệ điều hành cho tệp này.",
      );
    } finally {
      setIsSharing(false);
    }
  }, [item, isSharing, canShareFiles, signedInline]);

  if (!open || !item) return null;

  const { record } = item;
  const isPdf = record.mimeType === "application/pdf";
  const imageSrc =
    localImageUrl ?? signedInline?.downloadUrl ?? record.microThumbDataUrl;
  const targetContainer = portalContainer.current ?? document.body;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={record.originalFileName}
      data-base-ui-swipe-ignore=""
      className="fixed inset-0 z-[90] flex flex-col bg-black/95 text-white backdrop-blur-md"
    >
      {/* Safe-Area Top Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold text-white">
            {record.originalFileName}
          </p>
          <p className="tanage-tabular font-mono text-[11px] text-white/65">
            {isPdf ? "Tài liệu PDF" : "Hình ảnh"} ·{" "}
            {formatByteSize(record.byteSize)}
            {record.width && record.height
              ? ` · ${record.width}×${record.height}`
              : ""}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!isPdf && imageSrc && (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setZoomed((z) => !z);
              }}
              aria-label={zoomed ? "Thu nhỏ ảnh" : "Phóng to ảnh"}
              className="tanage-chrome flex h-11 w-11 items-center justify-center rounded-2xl bg-white/10 text-white active:scale-95"
            >
              {zoomed ? (
                <ZoomOut className="h-5 w-5" aria-hidden="true" />
              ) : (
                <ZoomIn className="h-5 w-5" aria-hidden="true" />
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              onClose();
            }}
            aria-label="Đóng trình xem"
            className="tanage-chrome flex h-11 w-11 items-center justify-center rounded-2xl bg-white/15 text-white active:scale-95"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main Content Stage */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        {isLoading ? (
          <div className="flex flex-col items-center gap-3 text-center">
            {!isPdf && record.microThumbDataUrl && (
              <img
                src={record.microThumbDataUrl}
                alt=""
                className="h-32 w-32 rounded-2xl object-cover opacity-60 blur-sm"
              />
            )}
            <Loader2 className="h-6 w-6 animate-spin text-accent-lime" />
            <p className="text-xs text-white/75">Đang chuẩn bị tệp cá nhân...</p>
          </div>
        ) : errorMsg ? (
          <div className="max-w-xs rounded-3xl border border-alert-coral/40 bg-alert-coral/15 p-5 text-center">
            <AlertTriangle className="mx-auto h-7 w-7 text-alert-coral" />
            <p className="mt-2.5 text-xs leading-relaxed text-white/90">
              {errorMsg}
            </p>
          </div>
        ) : isPdf ? (
          /* Safe PDF Action Card — Zero Standalone PWA Back-Trap */
          <div className="w-full max-w-sm space-y-4 rounded-3xl border border-white/15 bg-white/10 p-5 text-center">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-3xl bg-alert-coral/20 text-alert-coral">
              <FileText className="h-8 w-8" aria-hidden="true" />
            </div>

            <div>
              <h3 className="break-words text-sm font-bold text-white">
                {record.originalFileName}
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-white/70">
                {localBytesAvailable
                  ? "Tệp PDF đang nằm sẵn trong bộ nhớ ngoại tuyến — mở ngay qua QuickLook / PDF Viewer kể cả khi mất mạng."
                  : "Mở tài liệu bằng trình xem hệ điều hành để không làm mất vị trí trong ứng dụng Tanage."}
              </p>
            </div>

            <div className="space-y-2.5 pt-1">
              {/* Primary Action: Web Share Level 2 (iOS QuickLook / Samsung PDF Viewer) */}
              {(localBytesAvailable || canShareFiles) && canShareFiles && (
                <button
                  type="button"
                  disabled={isSharing}
                  onClick={() => void handleShareNativeFile()}
                  className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-extrabold text-accent-lime-foreground active:scale-95 disabled:opacity-50"
                >
                  {isSharing ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Share2 className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {isSharing ? "Đang mở khay PDF..." : "Mở / Chia sẻ PDF"}
                  </span>
                </button>
              )}

              {/* Server Ticket Action — Strictly branches on S3 cross-origin vs local-signed same-origin */}
              {signedInline &&
                signedInline.storageBackend === "s3-presigned" && (
                  <a
                    href={signedInline.downloadUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl border border-white/25 bg-white/10 px-4 text-xs font-bold text-white active:scale-95"
                  >
                    <ExternalLink className="h-4 w-4" aria-hidden="true" />
                    <span>Xem PDF (Trình duyệt)</span>
                  </a>
                )}

              {signedInline &&
                signedInline.storageBackend === "local-signed" &&
                signedLocalDownload && (
                  <a
                    href={signedLocalDownload.downloadUrl}
                    download={record.originalFileName}
                    className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl border border-white/25 bg-white/10 px-4 text-xs font-bold text-white active:scale-95"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                    <span>Tải / Mở PDF</span>
                  </a>
                )}

              {/* Offline Desktop Fallback when pendingBlobs exists & browser lacks Web Share Level 2 */}
              {localBytesAvailable && !canShareFiles && (
                <button
                  type="button"
                  onClick={async () => {
                    const blobRow = await db.pendingBlobs.get(record.id);
                    if (!blobRow) return;
                    const blobUrl = mediaUrlCache.getOrCreateLocalBlobUrl(
                      record.id,
                      blobRow.bytes,
                      blobRow.mimeType,
                    );
                    const anchor = document.createElement("a");
                    anchor.href = blobUrl;
                    anchor.download = record.originalFileName;
                    anchor.rel = "noopener";
                    anchor.style.display = "none";
                    document.body.appendChild(anchor);
                    anchor.click();
                    document.body.removeChild(anchor);
                  }}
                  className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-extrabold text-accent-lime-foreground active:scale-95"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  <span>Tải xuống PDF cục bộ</span>
                </button>
              )}
            </div>
          </div>
        ) : imageSrc ? (
          <img
            src={imageSrc}
            alt={record.caption ?? record.originalFileName}
            onClick={() => setZoomed((z) => !z)}
            className={cn(
              "rounded-2xl transition-transform duration-200 select-none",
              zoomed
                ? "max-w-none scale-150 cursor-zoom-out"
                : "max-h-full max-w-full cursor-zoom-in object-contain",
            )}
          />
        ) : null}
      </div>

      {/* Safe-Area Footer with Caption & Share */}
      <div className="shrink-0 border-t border-white/10 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {record.caption && (
          <p className="mb-2 text-center text-xs leading-relaxed text-white/90">
            {record.caption}
          </p>
        )}
        {!isPdf && canShareFiles && (localBytesAvailable || signedInline) && (
          <button
            type="button"
            disabled={isSharing}
            onClick={() => void handleShareNativeFile()}
            className="tanage-chrome mx-auto flex min-h-[44px] w-full max-w-xs items-center justify-center gap-2 rounded-2xl border border-white/20 bg-white/10 px-4 text-xs font-bold text-white active:scale-95 disabled:opacity-50"
          >
            {isSharing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Share2 className="h-4 w-4" aria-hidden="true" />
            )}
            <span>Lưu / Chia sẻ ảnh</span>
          </button>
        )}
      </div>
    </div>
  );

  return createPortal(modalContent, targetContainer);
}
