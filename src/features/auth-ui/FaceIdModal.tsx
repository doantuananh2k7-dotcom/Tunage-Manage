import {
  AlertTriangle,
  KeyRound,
  Lock,
  RefreshCw,
  ScanFace,
  ShieldCheck,
  X,
} from "lucide-react";
import type { FaceIdAuthState } from "@/auth/useAuthStateMachine";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

/* ============================================================================
 * Privacy-First Hardware Face ID Modal
 * - ZERO web camera / ZERO `<video>` tags / ZERO CDN face models
 * - GPU concentric radar rings, 5 failure progress dots, "Dùng mật khẩu" &
 *   "Thử lại" controls, plus DEV-only simulator strictly stripped in prod.
 * ========================================================================== */

export interface FaceIdModalProps {
  readonly open: boolean;
  readonly state: FaceIdAuthState;
  readonly failedAttempts: number;
  readonly maxAttempts: number;
  readonly statusMessage: string | null;
  readonly hardwareLabel?: string;
  readonly onRetry: () => void;
  readonly onUsePassword: () => void;
  readonly onDismiss: () => void;
  readonly onSimulateDev?: (outcome: "pass" | "fail") => void;
}

function renderDevSimulatorControls(
  onSimulateDev?: (outcome: "pass" | "fail") => void,
) {
  if (!import.meta.env.DEV || !onSimulateDev) {
    return null;
  }

  return (
    <div className="mt-4 rounded-2xl border border-dashed border-highlight-gold/45 bg-highlight-gold/10 p-2.5">
      <p className="mb-2 text-center font-mono text-[10px] font-bold tracking-wider text-highlight-gold uppercase">
        DEV Simulator (loại bỏ ở bản Production)
      </p>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => onSimulateDev("pass")}
          className="tanage-chrome min-h-[36px] rounded-xl bg-emerald-600 px-2.5 text-[11px] font-bold text-white active:scale-95"
        >
          Giả lập Pass
        </button>
        <button
          type="button"
          onClick={() => onSimulateDev("fail")}
          className="tanage-chrome min-h-[36px] rounded-xl bg-alert-coral px-2.5 text-[11px] font-bold text-white active:scale-95"
        >
          Giả lập Fail
        </button>
      </div>
    </div>
  );
}

export function FaceIdModal({
  open,
  state,
  failedAttempts,
  maxAttempts,
  statusMessage,
  hardwareLabel = "Face ID / Passkey",
  onRetry,
  onUsePassword,
  onDismiss,
  onSimulateDev,
}: FaceIdModalProps) {
  if (!open) return null;

  const isScanning = state === "SCANNING";
  const isNotEnrolled = state === "NOT_ENROLLED";
  const isFailedRetry = state === "FAILED_RETRY";
  const isSuccess = state === "SUCCESS";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Xác thực ${hardwareLabel}`}
      className="fixed inset-0 z-90 flex items-center justify-center bg-black/72 px-5 backdrop-blur-md"
    >
      <div className="relative w-full max-w-[360px] overflow-hidden rounded-[28px] border border-border-glass bg-surface-solid p-6 text-text-main shadow-2xl">
        {/* Close button */}
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            onDismiss();
          }}
          aria-label="Đóng hộp thoại sinh trắc học"
          className="tanage-chrome absolute top-4 right-4 flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted active:scale-95"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>

        {/* Privacy-First Radar Concentric Visualizer (Zero Camera) */}
        <div className="relative mx-auto mt-2 flex h-32 w-32 items-center justify-center">
          {/* Concentric Radar Rings */}
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-1 rounded-full border",
              isScanning
                ? "tanage-radar-ring border-accent-lime/55"
                : isFailedRetry
                  ? "border-alert-coral/40"
                  : isNotEnrolled
                    ? "border-highlight-gold/40"
                    : "border-emerald-400/45",
            )}
          />
          <span
            aria-hidden="true"
            style={{ animationDelay: "0.75s" }}
            className={cn(
              "pointer-events-none absolute inset-1 rounded-full border",
              isScanning
                ? "tanage-radar-ring border-accent-lime/35"
                : "border-border-glass/60",
            )}
          />

          {/* Subtle Rotating Sweep Arc when Scanning */}
          {isScanning && (
            <span
              aria-hidden="true"
              className="tanage-radar-sweep pointer-events-none absolute inset-3 rounded-full border-2 border-transparent border-t-accent-lime border-r-accent-lime/40"
            />
          )}

          {/* Core Hardware Emblem */}
          <div
            className={cn(
              "relative z-10 flex h-18 w-18 items-center justify-center rounded-[22px] border shadow-lg transition-colors",
              isScanning &&
                "border-accent-lime/65 bg-primary text-accent-lime",
              isFailedRetry &&
                "border-alert-coral/65 bg-alert-coral/15 text-alert-coral",
              isNotEnrolled &&
                "border-highlight-gold/65 bg-highlight-gold/15 text-highlight-gold",
              isSuccess &&
                "border-emerald-400/70 bg-emerald-500/20 text-emerald-400",
              !isScanning &&
                !isFailedRetry &&
                !isNotEnrolled &&
                !isSuccess &&
                "border-border-glass bg-surface-subtle text-text-main",
            )}
          >
            {isSuccess ? (
              <ShieldCheck className="h-8 w-8" aria-hidden="true" />
            ) : isFailedRetry ? (
              <AlertTriangle className="h-8 w-8" aria-hidden="true" />
            ) : isNotEnrolled ? (
              <Lock className="h-8 w-8" aria-hidden="true" />
            ) : (
              <ScanFace className="h-8 w-8" aria-hidden="true" />
            )}
          </div>
        </div>

        {/* Title & Guidance */}
        <div className="mt-4 text-center">
          <h3 className="text-[16px] font-extrabold tracking-tight text-text-main">
            {isScanning
              ? `Đang quét ${hardwareLabel}`
              : isNotEnrolled
                ? "Chưa kích hoạt Face ID"
                : isFailedRetry
                  ? "Xác thực chưa thành công"
                  : isSuccess
                    ? "Đã mở khóa thành công"
                    : hardwareLabel}
          </h3>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-text-muted">
            {statusMessage ??
              "Xác thực phần cứng trực tiếp qua Secure Enclave / WebAuthn — không sử dụng camera web."}
          </p>
        </div>

        {/* 5-Attempt Progress Dots */}
        <div className="mt-4 flex flex-col items-center gap-1.5">
          <div
            className="flex items-center gap-2"
            aria-label={`Đã thử thất bại ${failedAttempts} trên ${maxAttempts} lần`}
          >
            {Array.from({ length: maxAttempts }, (_, index) => {
              const isFailedDot = index < failedAttempts;
              return (
                <span
                  key={index}
                  className={cn(
                    "h-2.5 w-2.5 rounded-full border transition-all duration-200",
                    isFailedDot
                      ? "scale-110 border-alert-coral bg-alert-coral"
                      : "border-text-muted/35 bg-surface-subtle",
                  )}
                />
              );
            })}
          </div>
          <span className="tanage-tabular font-mono text-[11px] font-semibold text-text-muted">
            {isNotEnrolled
              ? "Không tính vào lượt thử sai"
              : `${failedAttempts}/${maxAttempts} lần thử không khớp`}
          </span>
        </div>

        {/* Action Buttons */}
        <div className="mt-5 flex flex-col gap-2">
          {isFailedRetry && (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onRetry();
              }}
              className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-sm font-extrabold text-accent-lime-foreground shadow-md active:scale-97"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Thử lại</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              onUsePassword();
            }}
            className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-bold text-text-main active:scale-98"
          >
            <KeyRound className="h-4 w-4 text-primary dark:text-accent-lime" />
            <span>Dùng mật khẩu</span>
          </button>
        </div>

        {renderDevSimulatorControls(onSimulateDev)}
      </div>
    </div>
  );
}
