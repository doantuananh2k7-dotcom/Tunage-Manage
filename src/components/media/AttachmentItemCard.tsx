import { useState } from "react";
import type { FormEvent } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CloudUpload,
  FileText,
  Pencil,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  mediaUploadEngine,
  useMediaUploadState,
} from "@/media/media-upload-engine";
import {
  useDeleteAttachmentMutation,
  useUpdateAttachmentCaptionMutation,
} from "@/queries/use-media-queries";
import type { HydratedMediaAttachment } from "@/queries/use-media-queries";

export interface AttachmentItemCardProps {
  readonly item: HydratedMediaAttachment;
  readonly onOpenPreview: (item: HydratedMediaAttachment) => void;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentItemCard({
  item,
  onOpenPreview,
}: AttachmentItemCardProps) {
  const { record, localUploadState, localLastError } = item;
  const uploadState = useMediaUploadState();
  const progress = uploadState.progressById[record.id] ?? null;

  const updateCaptionMutation = useUpdateAttachmentCaptionMutation();
  const deleteAttachmentMutation = useDeleteAttachmentMutation();

  const [isEditingCaption, setIsEditingCaption] = useState(false);
  const [captionDraft, setCaptionDraft] = useState(record.caption ?? "");

  const isPdf = record.mimeType === "application/pdf";
  const isFailed =
    record.status === "failed" || localUploadState === "failed";
  const isPending = record.status === "pending_upload" && !isFailed;
  const isReady = record.status === "ready";

  const handleSaveCaption = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    haptics.tick();
    updateCaptionMutation.mutate(
      { attachmentId: record.id, caption: captionDraft },
      {
        onSuccess: () => {
          setIsEditingCaption(false);
          toast.success(
            record.status === "pending_upload"
              ? "Đã lưu chú thích cục bộ (sẽ đẩy kèm khi tải tệp)."
              : "Đã cập nhật chú thích tệp đính kèm.",
            { duration: 2000 },
          );
        },
        onError: () => {
          toast.error("Không thể cập nhật chú thích tệp.");
        },
      },
    );
  };

  const handleRetry = () => {
    haptics.tick();
    void mediaUploadEngine.retryFailedAttachment(record.id);
    toast.info("Đang thử tải lại tệp đính kèm...");
  };

  const handleDelete = () => {
    haptics.warning();
    deleteAttachmentMutation.mutate({ attachmentId: record.id });
  };

  return (
    <div
      data-base-ui-swipe-ignore=""
      className={cn(
        "rounded-2xl border p-2.5 transition-colors",
        isFailed
          ? "border-alert-coral/45 bg-alert-coral/10"
          : "border-border-glass bg-canvas/75",
      )}
    >
      <div className="flex items-center gap-2.5">
        {/* Tap Thumbnail -> Open Lightbox / PDF Viewer */}
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            onOpenPreview(item);
          }}
          aria-label={`Xem tệp ${record.originalFileName}`}
          className="tanage-chrome relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border-glass bg-surface-subtle active:scale-95"
        >
          {isPdf ? (
            <div className="flex flex-col items-center justify-center text-alert-coral">
              <FileText className="h-5 w-5" aria-hidden="true" />
              <span className="mt-0.5 font-mono text-[8px] font-extrabold uppercase">
                PDF
              </span>
            </div>
          ) : record.microThumbDataUrl ? (
            <img
              src={record.microThumbDataUrl}
              alt={record.originalFileName}
              className="h-full w-full object-cover"
              loading="lazy"
            />
          ) : (
            <CloudUpload
              className="h-5 w-5 text-text-muted"
              aria-hidden="true"
            />
          )}
        </button>

        {/* File Name, Caption & Live Upload Status */}
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            onOpenPreview(item);
          }}
          className="min-w-0 flex-1 text-left"
        >
          <p className="truncate text-xs font-bold text-text-main">
            {record.originalFileName}
          </p>
          {record.caption && (
            <p className="mt-0.5 truncate text-[11px] text-text-muted">
              {record.caption}
            </p>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
            <span className="tanage-tabular font-mono font-semibold text-text-muted">
              {formatByteSize(record.byteSize)}
            </span>
            {progress ? (
              <span className="tanage-tabular inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 font-mono font-bold text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                {progress.phase === "presigning"
                  ? "Xin vé..."
                  : progress.phase === "confirming"
                    ? "Xác nhận..."
                    : `Đang đẩy ${progress.percent}%`}
              </span>
            ) : isReady ? (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-600 dark:text-emerald-300">
                <CheckCircle2 className="h-2.5 w-2.5" aria-hidden="true" />
                <span>Đã lưu</span>
              </span>
            ) : isFailed ? (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-alert-coral/20 px-1.5 py-0.5 font-bold text-alert-coral">
                <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                <span>Lỗi tải lên</span>
              </span>
            ) : isPending ? (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-highlight-gold/20 px-1.5 py-0.5 font-semibold text-highlight-gold">
                <CloudUpload className="h-2.5 w-2.5" aria-hidden="true" />
                <span>Chờ mạng</span>
              </span>
            ) : null}
          </div>
        </button>

        {/* Action Buttons */}
        <div className="flex shrink-0 items-center gap-1">
          {isFailed && (
            <button
              type="button"
              onClick={handleRetry}
              aria-label="Thử tải lại tệp"
              className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-highlight-gold/50 bg-highlight-gold/15 text-highlight-gold active:scale-95"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setCaptionDraft(record.caption ?? "");
              setIsEditingCaption((v) => !v);
            }}
            aria-label={`Sửa chú thích ${record.originalFileName}`}
            className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted active:scale-95 hover:text-text-main"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={deleteAttachmentMutation.isPending}
            onClick={handleDelete}
            aria-label={`Xóa tệp ${record.originalFileName}`}
            className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted active:scale-95 hover:bg-alert-coral/15 hover:text-alert-coral disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Live Upload Progress Bar */}
      {progress && (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
          <div
            className="h-full rounded-full bg-accent-lime transition-all duration-150"
            style={{ width: `${progress.percent}%` }}
          />
        </div>
      )}

      {/* Error Detail Banner */}
      {isFailed && localLastError && (
        <p className="mt-1.5 text-[11px] leading-snug text-alert-coral">
          {localLastError}
        </p>
      )}

      {/* Inline Caption Editor */}
      {isEditingCaption && (
        <form
          onSubmit={handleSaveCaption}
          className="mt-2 flex items-center gap-1.5 border-t border-border-glass/80 pt-2"
        >
          <input
            type="text"
            maxLength={240}
            value={captionDraft}
            onChange={(e) => setCaptionDraft(e.target.value)}
            placeholder="Nhập chú thích ngắn cho ảnh / tài liệu..."
            className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-border-glass bg-surface-solid px-2.5 py-1.5 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
          />
          <button
            type="submit"
            disabled={updateCaptionMutation.isPending}
            aria-label="Lưu chú thích"
            className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground active:scale-95 disabled:opacity-50"
          >
            <Check className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setIsEditingCaption(false)}
            aria-label="Hủy sửa chú thích"
            className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted active:scale-95"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
      )}
    </div>
  );
}
