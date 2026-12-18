import { useMemo, useState } from "react";
import type { FormEvent } from "react";
import {
  AlertTriangle,
  FileDown,
  Fingerprint,
  LogOut,
  Mail,
  ShieldAlert,
} from "lucide-react";
import { toast } from "sonner";
import {
  authClient,
  classifyWebAuthnClientEnvironment,
  translateWebAuthnError,
} from "@/auth/auth-client";
import {
  sessionCoordinator,
  useAuthSession,
} from "@/auth/session-coordinator";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { haptics } from "@/lib/haptics";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { exportVaultBackupFile } from "@/sync/vault-backup";

export function ReauthRequiredSheet() {
  const session = useAuthSession();
  const rpcClient = useMemo(() => createTanageRpcClient(""), []);
  const clientWebAuthn = useMemo(() => classifyWebAuthnClientEnvironment(), []);

  const [isPasskeyBusy, setIsPasskeyBusy] = useState(false);
  const [showOtpBox, setShowOtpBox] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otpValue, setOtpValue] = useState("");
  const [isOtpBusy, setIsOtpBusy] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [isPurging, setIsPurging] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const open = session.reauthRequired && session.reauthSheetOpen;
  const cachedEmail = session.user?.email ?? "";

  const handlePasskeyReauth = async () => {
    if (isPasskeyBusy) return;
    if (clientWebAuthn.status !== "ready") {
      setShowOtpBox(true);
      setErrorText(
        clientWebAuthn.hintMessage ??
          "Passkey không khả dụng trên địa chỉ hiện tại — hãy xác thực bằng Mã OTP bên dưới.",
      );
      return;
    }

    setErrorText(null);
    setIsPasskeyBusy(true);
    haptics.threshold();
    try {
      const res = await authClient.signIn.passkey();
      if (res?.error) {
        haptics.warning();
        setErrorText(translateWebAuthnError(res.error));
        return;
      }

      haptics.success();
      toast.success("Đã khôi phục phiên đăng nhập — đang đẩy nốt dữ liệu chờ!");
      await sessionCoordinator.completeInteractiveSignIn(false);
    } catch (error) {
      haptics.warning();
      setErrorText(translateWebAuthnError(error));
    } finally {
      setIsPasskeyBusy(false);
    }
  };

  const handleSendOtp = async () => {
    if (!cachedEmail || isOtpBusy) return;
    setErrorText(null);
    setIsOtpBusy(true);
    try {
      const precheckRes = await rpcClient.api.v1.auth["precheck-invite"].$post({
        json: { email: cachedEmail },
      });
      if (precheckRes.status !== 200) {
        const errBody = await precheckRes.json().catch(() => null);
        setErrorText(
          errBody?.error?.message ??
            "Tài khoản hiện không thể nhận OTP (có thể đã bị thu hồi ghế).",
        );
        return;
      }

      const res = await authClient.emailOtp.sendVerificationOtp({
        email: cachedEmail,
        type: "sign-in",
      });
      if (res.error) {
        setErrorText(res.error.message || "Không thể gửi mã OTP.");
        return;
      }

      setOtpSent(true);
      haptics.success();
      toast.success("Đã gửi mã OTP 6 số tới email của bạn");
    } catch (error) {
      setErrorText(
        error instanceof Error ? error.message : "Không thể gửi mã OTP.",
      );
    } finally {
      setIsOtpBusy(false);
    }
  };

  const handleVerifyOtp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!cachedEmail || otpValue.length !== 6 || isOtpBusy) return;
    setErrorText(null);
    setIsOtpBusy(true);
    try {
      const res = await authClient.signIn.emailOtp({
        email: cachedEmail,
        otp: otpValue,
      });
      if (res.error) {
        haptics.warning();
        setErrorText(res.error.message || "Mã OTP không đúng hoặc đã hết hạn.");
        return;
      }

      setOtpValue("");
      setOtpSent(false);
      setShowOtpBox(false);
      haptics.success();
      toast.success("Xác thực lại thành công — đang đồng bộ dữ liệu chờ!");
      await sessionCoordinator.completeInteractiveSignIn(true);
    } catch (error) {
      setErrorText(
        error instanceof Error ? error.message : "Không thể xác minh OTP.",
      );
    } finally {
      setIsOtpBusy(false);
    }
  };

  const handleExportRescueBackup = async () => {
    if (isExporting) return;
    setIsExporting(true);
    haptics.tick();
    try {
      const res = await exportVaultBackupFile();
      if (res.method === "cancelled") {
        toast.info("Đã hủy xuất tệp cứu hộ.");
      } else {
        haptics.success();
        toast.success(
          `Đã xuất bản sao lưu cứu hộ (${res.recordCount} bản ghi -> ${res.fileName})`,
        );
      }
    } catch (error) {
      haptics.warning();
      toast.error(
        error instanceof Error
          ? error.message
          : "Không thể xuất tệp sao lưu JSON cứu hộ.",
      );
    } finally {
      setIsExporting(false);
    }
  };

  const handleSignOutAndPurge = async () => {
    if (isPurging) return;
    setIsPurging(true);
    haptics.warning();
    try {
      await sessionCoordinator.signOutAndPurge();
      toast.info("Đã đăng xuất và dọn sạch kho dữ liệu cục bộ trên thiết bị.");
    } finally {
      setIsPurging(false);
      setConfirmPurge(false);
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setConfirmPurge(false);
        sessionCoordinator.setReauthSheetOpen(next);
      }}
      title="Phiên đăng nhập cần xác thực lại"
      description="Dữ liệu cục bộ và hàng đợi syncOutbox của bạn vẫn được bảo toàn nguyên vẹn."
    >
      <div className="space-y-3.5 pb-2">
        <div className="flex items-start gap-2.5 rounded-2xl border border-highlight-gold/55 bg-highlight-gold/12 p-3.5 text-xs">
          <ShieldAlert
            className="mt-0.5 h-5 w-5 shrink-0 text-highlight-gold"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-bold text-text-main">
              {session.reauthReason ??
                "Phiên xác thực với máy chủ đã hết hạn hoặc bị thu hồi (HTTP 401)."}
            </p>
            <p className="text-[11px] leading-relaxed text-text-muted">
              Đồng bộ ngầm và luồng SSE đã tạm dừng an toàn. Hiện có{" "}
              <strong className="font-mono text-text-main">
                {session.pendingOutboxCount}
              </strong>{" "}
              thay đổi đang nằm an toàn trong bộ nhớ thiết bị (
              <code className="font-mono">syncOutbox</code>).
            </p>
          </div>
        </div>

        {errorText && (
          <div className="flex items-start gap-2 rounded-2xl border border-alert-coral/50 bg-alert-coral/12 px-3 py-2 text-xs font-medium text-alert-coral">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorText}</span>
          </div>
        )}

        {/* Option 1: Re-authenticate via Face ID / Passkey or Email OTP */}
        <div className="space-y-2">
          <button
            type="button"
            disabled={isPasskeyBusy || isPurging}
            onClick={() => void handlePasskeyReauth()}
            className="tanage-chrome flex min-h-[50px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-extrabold text-accent-lime-foreground shadow-md active:scale-98 disabled:opacity-50"
          >
            <Fingerprint className="h-4 w-4" aria-hidden="true" />
            <span>
              {isPasskeyBusy
                ? "Đang quét sinh trắc học..."
                : "1. Quét lại Face ID / Vân tay để tiếp tục đồng bộ"}
            </span>
          </button>

          {!showOtpBox ? (
            <button
              type="button"
              onClick={() => setShowOtpBox(true)}
              className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-bold text-text-main"
            >
              <Mail className="h-4 w-4 text-primary dark:text-accent-lime" />
              <span>Hoặc xác thực lại bằng Mã OTP ({cachedEmail})</span>
            </button>
          ) : (
            <div className="space-y-2 rounded-2xl border border-border-glass bg-canvas/80 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] font-semibold text-text-muted">
                  Email: <strong className="text-text-main">{cachedEmail}</strong>
                </span>
                <button
                  type="button"
                  disabled={isOtpBusy}
                  onClick={() => void handleSendOtp()}
                  className="tanage-chrome rounded-xl bg-primary px-3 py-1.5 text-[11px] font-bold text-primary-foreground disabled:opacity-45"
                >
                  {otpSent ? "Gửi lại OTP" : "Gửi mã OTP"}
                </button>
              </div>
              {otpSent && (
                <form
                  onSubmit={(e) => void handleVerifyOtp(e)}
                  className="flex items-center gap-2"
                >
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={otpValue}
                    onChange={(e) =>
                      setOtpValue(e.target.value.replace(/\D/g, "").slice(0, 6))
                    }
                    placeholder="Nhập 6 số OTP"
                    className="tanage-tabular min-h-[44px] min-w-0 flex-1 rounded-xl border border-border-glass bg-surface-solid px-3 font-mono text-base tracking-widest text-text-main focus:border-accent-lime focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={otpValue.length !== 6 || isOtpBusy}
                    className="tanage-chrome min-h-[44px] shrink-0 rounded-xl bg-accent-lime px-4 text-xs font-bold text-accent-lime-foreground disabled:opacity-45"
                  >
                    Xác nhận
                  </button>
                </form>
              )}
            </div>
          )}
        </div>

        {/* Option 2: Rescue JSON Backup Export */}
        <button
          type="button"
          disabled={isExporting || isPurging}
          onClick={() => void handleExportRescueBackup()}
          className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 text-xs font-bold text-emerald-700 active:scale-98 disabled:opacity-50 dark:text-emerald-300"
        >
          <FileDown className="h-4 w-4" aria-hidden="true" />
          <span>
            {isExporting
              ? "Đang xuất bản sao lưu JSON..."
              : "2. Xuất bản sao lưu JSON cứu hộ dữ liệu chưa đồng bộ"}
          </span>
        </button>

        {/* Option 3: Sign Out & Wipe Local Vault */}
        {!confirmPurge ? (
          <button
            type="button"
            disabled={isPurging}
            onClick={() => {
              haptics.warning();
              setConfirmPurge(true);
            }}
            className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl border border-alert-coral/45 bg-alert-coral/10 px-4 text-xs font-bold text-alert-coral active:scale-98"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            <span>3. Đăng xuất &amp; Xóa dữ liệu cục bộ trên thiết bị này</span>
          </button>
        ) : (
          <div className="space-y-2 rounded-2xl border border-alert-coral/55 bg-alert-coral/12 p-3">
            <p className="text-xs font-semibold leading-snug text-alert-coral">
              Xóa toàn bộ 12 bảng dữ liệu, {session.pendingOutboxCount} mục chờ
              đồng bộ và quay về màn hình đăng nhập? (Khuyên xuất bản sao lưu
              JSON trước!)
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isPurging}
                onClick={() => setConfirmPurge(false)}
                className="tanage-chrome min-h-[42px] rounded-xl border border-border-glass bg-surface-solid text-xs font-bold text-text-main"
              >
                Quay lại
              </button>
              <button
                type="button"
                disabled={isPurging}
                onClick={() => void handleSignOutAndPurge()}
                className="tanage-chrome min-h-[42px] rounded-xl bg-alert-coral text-xs font-bold text-white disabled:opacity-50"
              >
                {isPurging ? "Đang dọn sạch..." : "Xác nhận xóa & thoát"}
              </button>
            </div>
          </div>
        )}
      </div>
    </MobileBottomSheet>
  );
}
