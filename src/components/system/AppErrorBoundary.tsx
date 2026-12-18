import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import {
  checkAndActivateServiceWorkerUpdate,
  getClientBuildSha,
  isChunkMismatchError,
  recoverFromChunkMismatch,
  reportClientError,
} from "@/observability/client-telemetry";
import { scrubClientSensitiveText } from "@/observability/url-scrubber";

interface AppErrorBoundaryProps {
  readonly children: ReactNode;
}

interface AppErrorBoundaryState {
  readonly hasError: boolean;
  readonly incidentCode: string;
  readonly safeMessage: string;
  readonly copied: boolean;
  readonly reloading: boolean;
}

/**
 * Layer 8 Top-Level Vietnamese Crash Rescue Boundary (`AppErrorBoundary`):
 * - NEVER clears or modifies `TanageDB` (IndexedDB) or user offline data
 * - Scrubs error messages before display or telemetry submission
 * - Auto-triggers iOS SW chunk recovery on post-deploy dynamic import mismatches
 */
export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  public override state: AppErrorBoundaryState = {
    hasError: false,
    incidentCode: "",
    safeMessage: "",
    copied: false,
    reloading: false,
  };

  public static getDerivedStateFromError(
    error: Error,
  ): Partial<AppErrorBoundaryState> {
    const safeMessage =
      scrubClientSensitiveText(error.message || "").slice(0, 240) ||
      "Ứng dụng vừa gặp lỗi hiển thị không mong muốn.";
    return {
      hasError: true,
      safeMessage,
      copied: false,
      reloading: false,
    };
  }

  public override componentDidCatch(error: Error, info: ErrorInfo): void {
    const isChunk = isChunkMismatchError(error);
    const combinedStack = [error.stack, info.componentStack]
      .filter((part): part is string => Boolean(part && part.trim().length > 0))
      .join("\n--- Component Stack ---\n");

    const incidentCode = reportClientError({
      kind: isChunk ? "chunk_load_error" : "react_boundary",
      error,
      stack: combinedStack || undefined,
    });

    this.setState({ incidentCode });

    if (isChunk) {
      void recoverFromChunkMismatch(error.message || "react_boundary_chunk");
    }
  }

  private readonly handleCopyIncidentCode = async (): Promise<void> => {
    const code =
      this.state.incidentCode || `TNG-${getClientBuildSha().slice(0, 7)}`;
    const summary = `Tanage Incident: ${code} | Build: ${getClientBuildSha()}`;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(summary);
        this.setState({ copied: true });
        window.setTimeout(() => this.setState({ copied: false }), 2_000);
      }
    } catch {
      // Clipboard may be restricted in some iOS webviews
    }
  };

  private readonly handleSafeReload = async (): Promise<void> => {
    if (this.state.reloading) return;
    this.setState({ reloading: true });
    await checkAndActivateServiceWorkerUpdate(3_000).catch(() => undefined);
    window.location.reload();
  };

  private readonly handleRecoverInPlace = (): void => {
    this.setState({
      hasError: false,
      incidentCode: "",
      safeMessage: "",
      copied: false,
      reloading: false,
    });
  };

  public override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const buildSha = getClientBuildSha();
    const incidentCode =
      this.state.incidentCode || `TNG-${buildSha.slice(0, 7)}`;

    return (
      <main
        role="alert"
        className="flex min-h-dvh w-full items-center justify-center bg-canvas px-4 py-8 text-text-main"
      >
        <section className="tanage-glass-card w-full max-w-md space-y-4 rounded-3xl border border-border-glass p-5 shadow-2xl">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-alert-coral/15 text-alert-coral">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="text-base font-bold text-text-main">
                Màn hình Tanage tạm gián đoạn
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-text-muted">
                Hệ thống cứu hộ đã chặn sự cố kịp thời. Toàn bộ dữ liệu học tập,
                chi tiêu và lịch dạy trong{" "}
                <strong className="font-semibold text-text-main">
                  TanageDB
                </strong>{" "}
                vẫn được bảo toàn nguyên vẹn.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Báo cáo kỹ thuật ẩn danh (không chứa dữ liệu cá nhân) đã được ghi
              nhận.
            </span>
          </div>

          <div className="space-y-1.5 rounded-2xl border border-border-glass bg-surface-subtle/80 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold tracking-wide text-text-muted uppercase">
                Mã sự cố kỹ thuật
              </span>
              <span className="tanage-tabular font-mono text-[10px] text-text-muted">
                build {buildSha}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <code className="tanage-tabular truncate font-mono text-xs font-bold text-text-main">
                {incidentCode}
              </code>
              <button
                type="button"
                onClick={() => void this.handleCopyIncidentCode()}
                className="tanage-chrome inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-xl border border-border-glass bg-canvas px-2.5 text-[11px] font-semibold text-text-main active:scale-95"
              >
                {this.state.copied ? (
                  <>
                    <Check
                      className="h-3.5 w-3.5 text-emerald-500"
                      aria-hidden="true"
                    />
                    <span>Đã chép</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Sao chép</span>
                  </>
                )}
              </button>
            </div>
            {this.state.safeMessage && (
              <p className="break-words font-mono text-[11px] text-alert-coral">
                {this.state.safeMessage}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              disabled={this.state.reloading}
              onClick={() => void this.handleSafeReload()}
              className="tanage-chrome inline-flex min-h-[46px] items-center justify-center gap-2 rounded-2xl bg-primary px-4 text-xs font-bold text-primary-foreground active:scale-95 disabled:opacity-60"
            >
              <RefreshCw
                className={
                  this.state.reloading
                    ? "h-4 w-4 animate-spin"
                    : "h-4 w-4"
                }
                aria-hidden="true"
              />
              <span>
                {this.state.reloading
                  ? "Đang đồng bộ bản mới..."
                  : "Tải lại an toàn"}
              </span>
            </button>

            <button
              type="button"
              onClick={this.handleRecoverInPlace}
              className="tanage-chrome inline-flex min-h-[46px] items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-bold text-text-main active:scale-95"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>Thử khôi phục</span>
            </button>
          </div>
        </section>
      </main>
    );
  }
}
