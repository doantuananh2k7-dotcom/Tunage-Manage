import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Cpu,
  Database,
  HardDrive,
  HeartPulse,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import type { HealthReadyResponse } from "../../../shared/contracts";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  checkAndActivateServiceWorkerUpdate,
  getClientBuildSha,
  getClientBuildTime,
} from "@/observability/client-telemetry";
import {
  detectPwaDisplayMode,
  detectUserAgentFamily,
} from "@/observability/url-scrubber";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";

export interface SystemDiagnosticsCardProps {
  readonly open: boolean;
}

const diagnosticsRpcClient = createTanageRpcClient("");

function formatHeartbeatAgeVi(ageMs: number | null): string {
  if (ageMs === null) return "Chưa có nhịp tim";
  if (ageMs < 60_000) {
    return `${Math.max(0, Math.round(ageMs / 1000))} giây trước`;
  }
  const minutes = Math.floor(ageMs / 60_000);
  const seconds = Math.round((ageMs % 60_000) / 1000);
  return `${minutes}p ${seconds}s trước`;
}

function formatBuildTimeVi(iso: string): string {
  if (!iso) return "Local Dev";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(parsed));
}

/**
 * Layer 8 System Diagnostics & Service Worker Control Card:
 * Displays client/server `buildSha`, PWA display mode, PostgreSQL readiness,
 * 45s/15m worker heartbeat health, and a one-tap Service Worker update trigger.
 */
export function SystemDiagnosticsCard({ open }: SystemDiagnosticsCardProps) {
  const [readiness, setReadiness] = useState<HealthReadyResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [checkingSw, setCheckingSw] = useState(false);

  const clientBuildSha = getClientBuildSha();
  const clientBuildTime = getClientBuildTime();
  const pwaDisplayMode = detectPwaDisplayMode();
  const uaFamily = detectUserAgentFamily();

  const fetchDiagnostics = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const res = await diagnosticsRpcClient.api.v1.health.ready.$get();
      const body = (await res.json()) as HealthReadyResponse;
      setReadiness(body);
    } catch {
      setFetchError("Ngoại tuyến hoặc chưa kết nối được máy chủ Tanage.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void fetchDiagnostics();
  }, [open, fetchDiagnostics]);

  const handleCheckSwUpdateNow = async () => {
    if (checkingSw) return;
    haptics.tick();
    setCheckingSw(true);
    try {
      const outcome = await checkAndActivateServiceWorkerUpdate(3_000);
      if (outcome === "activated_update") {
        toast.success("Đã nạp bản cập nhật Tanage mới — đang tải lại ứng dụng...");
        window.setTimeout(() => window.location.reload(), 450);
      } else if (outcome === "up_to_date") {
        toast.info("Service Worker đang ở phiên bản mới nhất.");
      } else if (outcome === "unsupported") {
        toast.info("Trình duyệt hiện tại không kích hoạt Service Worker.");
      } else {
        toast.error("Không thể kiểm tra cập nhật Service Worker lúc này.");
      }
    } finally {
      setCheckingSw(false);
    }
  };

  const details = readiness?.details;
  const dbCheck = details?.checks.database;
  const workerCheck = details?.checks.workerHeartbeat;
  const storageCheck = details?.checks.objectStorage;
  const isOverallHealthy = readiness?.ok === true;

  return (
    <section className="tanage-glass-card space-y-3 rounded-2xl border-primary/25 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity
            className="h-4 w-4 text-primary dark:text-accent-lime"
            aria-hidden="true"
          />
          <span className="text-xs font-bold text-text-main">
            Hộp Đen Chẩn Đoán &amp; Hệ Thống (Tầng 8)
          </span>
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={() => {
            haptics.tick();
            void fetchDiagnostics();
          }}
          className="tanage-chrome inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-xl border border-border-glass bg-surface-subtle px-2.5 text-[11px] font-semibold text-text-main disabled:opacity-45"
        >
          <RefreshCw
            className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            aria-hidden="true"
          />
          <span>Đo lại</span>
        </button>
      </div>

      {/* Primary Status Grid */}
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-2xl border border-border-glass bg-canvas/75 px-3 py-2">
          <p className="inline-flex items-center gap-1 text-[10px] font-semibold text-text-muted">
            <Cpu className="h-3 w-3" aria-hidden="true" />
            <span>Phiên bản Build</span>
          </p>
          <p className="tanage-tabular mt-0.5 truncate font-mono text-xs font-bold text-text-main">
            {clientBuildSha}
          </p>
          <p className="truncate text-[10px] text-text-muted">
            {details?.buildSha && details.buildSha !== clientBuildSha
              ? `Server: ${details.buildSha}`
              : formatBuildTimeVi(clientBuildTime)}
          </p>
        </div>

        <div className="rounded-2xl border border-border-glass bg-canvas/75 px-3 py-2">
          <p className="inline-flex items-center gap-1 text-[10px] font-semibold text-text-muted">
            <Smartphone className="h-3 w-3" aria-hidden="true" />
            <span>Chế độ PWA</span>
          </p>
          <p className="mt-0.5 truncate text-xs font-bold text-text-main">
            {pwaDisplayMode === "standalone" ? "Standalone PWA" : "Trình duyệt"}
          </p>
          <p className="truncate text-[10px] text-text-muted">{uaFamily}</p>
        </div>

        <div className="rounded-2xl border border-border-glass bg-canvas/75 px-3 py-2">
          <p className="inline-flex items-center gap-1 text-[10px] font-semibold text-text-muted">
            <Database className="h-3 w-3" aria-hidden="true" />
            <span>CSDL PostgreSQL</span>
          </p>
          <p
            className={cn(
              "mt-0.5 truncate text-xs font-bold",
              dbCheck?.ok
                ? "text-emerald-600 dark:text-emerald-300"
                : fetchError
                  ? "text-text-muted"
                  : "text-alert-coral",
            )}
          >
            {dbCheck
              ? dbCheck.ok
                ? `Sẵn sàng (${dbCheck.latencyMs}ms)`
                : "Đang suy giảm"
              : isOverallHealthy
                ? "Sẵn sàng"
                : "Chưa có dữ liệu"}
          </p>
          <p className="truncate font-mono text-[10px] text-text-muted">
            {dbCheck
              ? dbCheck.backend === "postgres-js"
                ? "Postgres.js"
                : "PGlite Dev"
              : "Cần đăng nhập để xem sâu"}
          </p>
        </div>

        <div className="rounded-2xl border border-border-glass bg-canvas/75 px-3 py-2">
          <p className="inline-flex items-center gap-1 text-[10px] font-semibold text-text-muted">
            <HeartPulse className="h-3 w-3" aria-hidden="true" />
            <span>Nhịp tim Worker / Chuông 15p</span>
          </p>
          <p
            className={cn(
              "mt-0.5 truncate text-xs font-bold",
              workerCheck?.ok
                ? "text-emerald-600 dark:text-emerald-300"
                : fetchError
                  ? "text-text-muted"
                  : "text-alert-coral",
            )}
          >
            {workerCheck
              ? workerCheck.ok
                ? "Ổn định"
                : "Chậm / Lệch build"
              : isOverallHealthy
                ? "Hoạt động"
                : "Chờ kết nối"}
          </p>
          <p className="tanage-tabular truncate text-[10px] text-text-muted">
            {workerCheck
              ? formatHeartbeatAgeVi(workerCheck.ageMs)
              : storageCheck
                ? storageCheck.backend
                : "Chu kỳ 45s"}
          </p>
        </div>
      </div>

      {/* Health Summary Strip */}
      <div
        className={cn(
          "flex items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-[11px]",
          fetchError
            ? "border-border-glass bg-canvas/60 text-text-muted"
            : isOverallHealthy
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-alert-coral/40 bg-alert-coral/10 text-alert-coral",
        )}
      >
        <span className="inline-flex items-center gap-1.5 font-semibold">
          {fetchError || !isOverallHealthy ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
          )}
          <span>
            {fetchError
              ? fetchError
              : isOverallHealthy
                ? "Cụm API, CSDL và Worker đang đồng bộ tốt."
                : "Hệ thống đang ở trạng thái suy giảm (503)."}
          </span>
        </span>
        {storageCheck && (
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px] opacity-85">
            <HardDrive className="h-3 w-3" aria-hidden="true" />
            {storageCheck.backend === "s3-presigned" ? "R2/S3" : "Local"}
          </span>
        )}
      </div>

      {/* Force Service Worker Update Action */}
      <button
        type="button"
        disabled={checkingSw}
        onClick={() => void handleCheckSwUpdateNow()}
        className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-3.5 text-xs font-bold text-text-main active:scale-95 disabled:opacity-50"
      >
        <Sparkles
          className={cn(
            "h-4 w-4 text-primary dark:text-accent-lime",
            checkingSw && "animate-spin",
          )}
          aria-hidden="true"
        />
        <span>
          {checkingSw
            ? "Đang kiểm tra bản cập nhật Service Worker..."
            : "Kiểm tra cập nhật Service Worker ngay"}
        </span>
      </button>
    </section>
  );
}
