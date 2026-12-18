import {
  CloudUpload,
  Database,
  HardDrive,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { mediaUploadEngine } from "@/media/media-upload-engine";
import {
  useLocalPendingMediaSummaryQuery,
  useStorageQuotaQuery,
} from "@/queries/use-media-queries";
import { MAX_USER_STORAGE_QUOTA_BYTES } from "../../../shared/contracts";

export interface StorageQuotaCardProps {
  readonly open: boolean;
}

function formatStorageBytes(bytes: number): string {
  if (bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

/**
 * Layer 7 Personal Cloud Storage Quota Card (250 MB Isolated Per-User Vault):
 * Displays PostgreSQL/PGlite DB backend, S3/Local-Signed storage backend,
 * live `usedBytes + reservedPendingBytes`, and local offline `pendingBlobs` queue.
 */
export function StorageQuotaCard({ open }: StorageQuotaCardProps) {
  const {
    data: quota,
    isFetching,
    refetch,
  } = useStorageQuotaQuery(open);
  const { data: localPending } = useLocalPendingMediaSummaryQuery(open);

  const maxBytes = quota?.maxQuotaBytes ?? MAX_USER_STORAGE_QUOTA_BYTES;
  const usedBytes = quota?.usedBytes ?? 0;
  const reservedBytes = quota?.reservedPendingBytes ?? 0;
  const totalOccupied = usedBytes + reservedBytes;
  const pct = Math.min(100, Math.round((totalOccupied / Math.max(1, maxBytes)) * 100));

  const dbLabel =
    quota?.dbBackend === "postgres-js"
      ? "PostgreSQL (Postgres.js)"
      : quota?.dbBackend === "pglite"
        ? "PostgreSQL nhúng (PGlite)"
        : "Chế độ cục bộ / Ngoại tuyến";

  const storageLabel =
    quota?.storageBackend === "s3-presigned"
      ? "S3 / R2 Presigned (60s)"
      : quota?.storageBackend === "local-signed"
        ? "Đĩa cục bộ ký HMAC (60s)"
        : "Chờ kết nối máy chủ";

  const handleRetryPending = async () => {
    haptics.tick();
    const retried = await mediaUploadEngine.retryAllFailed();
    void refetch();
    toast.info(
      retried > 0
        ? `Đang thử tải lại ${retried} tệp lỗi...`
        : "Đang quét đẩy hàng đợi tệp ngoại tuyến...",
    );
  };

  return (
    <section className="tanage-glass-card space-y-3 rounded-2xl border-primary/30 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HardDrive
            className="h-4 w-4 text-primary dark:text-accent-lime"
            aria-hidden="true"
          />
          <span className="text-xs font-bold text-text-main">
            Kho Tệp Riêng Tư &amp; CSDL (Tầng 7)
          </span>
        </div>
        <button
          type="button"
          disabled={isFetching}
          onClick={() => {
            haptics.tick();
            void refetch();
          }}
          className="tanage-chrome inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-xl border border-border-glass bg-surface-subtle px-2.5 text-[11px] font-semibold text-text-main disabled:opacity-45"
        >
          <RefreshCw
            className={cn("h-3.5 w-3.5", isFetching && "animate-spin")}
            aria-hidden="true"
          />
          <span>Làm mới</span>
        </button>
      </div>

      {/* Quota Progress Bar */}
      <div className="rounded-2xl border border-border-glass bg-canvas/75 p-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[11px] font-semibold text-text-muted">
            Dung lượng đám mây cá nhân
          </span>
          <span className="tanage-tabular font-mono text-xs font-bold text-text-main">
            {formatStorageBytes(totalOccupied)}{" "}
            <span className="font-normal text-text-muted">
              / {formatStorageBytes(maxBytes)}
            </span>
          </span>
        </div>

        <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-surface-subtle">
          <div
            className={cn(
              "h-full rounded-full transition-all duration-300",
              pct >= 90
                ? "bg-alert-coral"
                : pct >= 70
                  ? "bg-highlight-gold"
                  : "bg-accent-lime",
            )}
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-text-muted">
          <span className="tanage-tabular font-mono">
            {quota ? `${quota.readyFilesCount} tệp đã xác thực` : "Đang chờ đo quota"}
            {reservedBytes > 0
              ? ` · Đang giữ chỗ ${formatStorageBytes(reservedBytes)}`
              : ""}
          </span>
          <span className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-300">
            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
            <span>Cô lập 100%</span>
          </span>
        </div>
      </div>

      {/* Backend Badges */}
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-2xl border border-border-glass bg-canvas/65 px-3 py-2">
          <p className="inline-flex items-center gap-1 text-[10px] font-semibold text-text-muted">
            <Database className="h-3 w-3" aria-hidden="true" />
            <span>Cơ sở dữ liệu</span>
          </p>
          <p className="mt-0.5 truncate text-[11px] font-bold text-text-main">
            {dbLabel}
          </p>
        </div>

        <div className="rounded-2xl border border-border-glass bg-canvas/65 px-3 py-2">
          <p className="inline-flex items-center gap-1 text-[10px] font-semibold text-text-muted">
            <CloudUpload className="h-3 w-3" aria-hidden="true" />
            <span>Kho tệp</span>
          </p>
          <p className="mt-0.5 truncate text-[11px] font-bold text-text-main">
            {storageLabel}
          </p>
        </div>
      </div>

      {/* Local Offline PendingBlobs Queue Notice */}
      {localPending && localPending.totalCount > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-2xl border border-highlight-gold/45 bg-highlight-gold/10 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold text-text-main">
              {localPending.totalCount} tệp đang nằm trong hàng đợi cục bộ (
              {formatStorageBytes(localPending.totalBytes)})
            </p>
            <p className="text-[10px] text-text-muted">
              {localPending.failedCount > 0
                ? `${localPending.failedCount} tệp gặp lỗi cần thử lại`
                : "Tự động đẩy lên kho khi thiết bị trực tuyến"}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleRetryPending()}
            className="tanage-chrome inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-xl bg-accent-lime px-2.5 text-[11px] font-bold text-accent-lime-foreground active:scale-95"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Đẩy ngay</span>
          </button>
        </div>
      )}
    </section>
  );
}
