import { useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, FormEvent, KeyboardEvent } from "react";
import { m } from "motion/react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  Fingerprint,
  Info,
  KeyRound,
  Mail,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import {
  authClient,
  classifyWebAuthnClientEnvironment,
  translateWebAuthnError,
} from "@/auth/auth-client";
import {
  sessionCoordinator,
  useAuthSession,
} from "@/auth/session-coordinator";
import { initializeTanageVault, resetVaultBootstrapLock } from "@/db/seed";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { SPRING_TAP } from "@/lib/motion-springs";
import { tanageQueryClient } from "@/queries/query-client";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";

type AuthGateStep = "landing" | "otp_email" | "otp_code";

export function TanageAuthGate() {
  const session = useAuthSession();
  const { isKeyboardOpen } = useShellPortal();
  const setSyncTransportMode = useDeviceSettingsStore(
    (s) => s.setSyncTransportMode,
  );
  const rpcClient = useMemo(() => createTanageRpcClient(""), []);
  const clientWebAuthn = useMemo(() => classifyWebAuthnClientEnvironment(), []);

  const [step, setStep] = useState<AuthGateStep>("landing");
  const [email, setEmail] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [showInviteCodeField, setShowInviteCodeField] = useState(false);
  const [precheckedName, setPrecheckedName] = useState<string | null>(null);
  const [otpDigits, setOtpDigits] = useState<string[]>(["", "", "", "", "", ""]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isPasskeyBusy, setIsPasskeyBusy] = useState(false);
  const [isOtpSending, setIsOtpSending] = useState(false);
  const [isOtpVerifying, setIsOtpVerifying] = useState(false);
  const [resendCooldownSec, setResendCooldownSec] = useState(0);

  const otpInputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const verifyingOtpRef = useRef(false);

  const passkeyUnsupportedHint =
    clientWebAuthn.hintMessage ??
    (session.webauthn.hintMode === "raw_ip_unsupported"
      ? "Passkey cần localhost / adb reverse hoặc tên miền HTTPS — Hãy dùng Mã OTP bên dưới khi test qua IP Wi-Fi."
      : session.webauthn.hintMode === "insecure_context"
        ? "Môi trường hiện tại không phải Secure Context (HTTPS / localhost) — Hãy dùng Mã OTP bên dưới."
        : null);

  const canAttemptPasskey =
    clientWebAuthn.status === "ready" && session.webauthn.hintMode === "ready";

  useEffect(() => {
    if (resendCooldownSec <= 0) return undefined;
    const timer = window.setInterval(() => {
      setResendCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldownSec]);

  useEffect(() => {
    if (step === "otp_code") {
      const timer = window.setTimeout(() => {
        otpInputRefs.current[0]?.focus();
      }, 90);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [step]);

  const handlePasskeySignIn = async () => {
    if (isPasskeyBusy) return;
    if (!canAttemptPasskey) {
      haptics.warning();
      setErrorMessage(
        passkeyUnsupportedHint ??
          "Passkey chưa sẵn sàng trên địa chỉ này. Hãy dùng Mã OTP Email bên dưới.",
      );
      setStep("otp_email");
      return;
    }

    setErrorMessage(null);
    sessionCoordinator.clearLastNotice();
    setIsPasskeyBusy(true);
    haptics.threshold();

    try {
      const result = await authClient.signIn.passkey();
      if (result?.error) {
        haptics.warning();
        setErrorMessage(translateWebAuthnError(result.error));
        return;
      }

      haptics.success();
      toast.success("Mở khóa sinh trắc học thành công!");
      await sessionCoordinator.completeInteractiveSignIn(false);
    } catch (error) {
      haptics.warning();
      setErrorMessage(translateWebAuthnError(error));
    } finally {
      setIsPasskeyBusy(false);
    }
  };

  const requestPrecheckAndSendOtp = async (
    targetEmail: string,
    targetInviteCode: string,
  ): Promise<boolean> => {
    const normalizedEmail = targetEmail.trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes("@")) {
      setErrorMessage("Vui lòng nhập địa chỉ email hợp lệ.");
      return false;
    }

    setErrorMessage(null);
    sessionCoordinator.clearLastNotice();
    setIsOtpSending(true);

    try {
      const precheckRes = await rpcClient.api.v1.auth["precheck-invite"].$post({
        json: {
          email: normalizedEmail,
          ...(targetInviteCode.trim().length > 0
            ? { inviteCode: targetInviteCode.trim() }
            : {}),
        },
      });

      if (precheckRes.status !== 200) {
        const errBody = await precheckRes.json().catch(() => null);
        const errCode = errBody?.error?.code;
        const errMsg =
          errBody?.error?.message ??
          "Email không hợp lệ hoặc chưa được cấp quyền trên máy chủ Tanage.";

        if (errCode === "FORBIDDEN_INVALID_INVITE_CODE") {
          setShowInviteCodeField(true);
        }
        haptics.warning();
        setErrorMessage(errMsg);
        return false;
      }

      const precheckData = await precheckRes.json();
      setPrecheckedName(precheckData.displayName);

      const otpRes = await authClient.emailOtp.sendVerificationOtp({
        email: normalizedEmail,
        type: "sign-in",
      });

      if (otpRes.error) {
        haptics.warning();
        setErrorMessage(
          otpRes.error.message ||
            "Không thể gửi mã OTP lúc này. Vui lòng thử lại sau ít phút.",
        );
        return false;
      }

      haptics.success();
      setOtpDigits(["", "", "", "", "", ""]);
      setResendCooldownSec(30);
      setStep("otp_code");
      toast.success("Đã gửi mã OTP 6 số (kiểm tra Email hoặc Terminal Dev)");
      return true;
    } catch (error) {
      haptics.warning();
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Không thể kết nối máy chủ xác thực Tanage.",
      );
      return false;
    } finally {
      setIsOtpSending(false);
    }
  };

  const handleSubmitEmailForm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isOtpSending) return;
    await requestPrecheckAndSendOtp(email, inviteCode);
  };

  const submitSixDigitOtp = async (code: string) => {
    if (verifyingOtpRef.current || code.length !== 6) return;
    verifyingOtpRef.current = true;
    setIsOtpVerifying(true);
    setErrorMessage(null);

    try {
      const normalizedEmail = email.trim().toLowerCase();
      const verifyRes = await authClient.signIn.emailOtp({
        email: normalizedEmail,
        otp: code,
      });

      if (verifyRes.error) {
        haptics.warning();
        setErrorMessage(
          verifyRes.error.message ||
            "Mã OTP không đúng hoặc đã hết hạn. Vui lòng kiểm tra lại.",
        );
        setOtpDigits(["", "", "", "", "", ""]);
        otpInputRefs.current[0]?.focus();
        return;
      }

      haptics.success();
      toast.success("Đăng nhập thành công!");
      await sessionCoordinator.completeInteractiveSignIn(true);
    } catch (error) {
      haptics.warning();
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Không thể xác minh mã OTP lúc này.",
      );
      setOtpDigits(["", "", "", "", "", ""]);
      otpInputRefs.current[0]?.focus();
    } finally {
      verifyingOtpRef.current = false;
      setIsOtpVerifying(false);
    }
  };

  const applyOtpValueAt = (index: number, raw: string) => {
    const cleaned = raw.replace(/\D/g, "");
    if (cleaned.length === 0) {
      setOtpDigits((prev) => {
        const next = [...prev];
        next[index] = "";
        return next;
      });
      return;
    }

    const next = [...otpDigits];
    for (let offset = 0; offset < cleaned.length && index + offset < 6; offset += 1) {
      next[index + offset] = cleaned[offset]!;
    }
    setOtpDigits(next);

    const nextFocusIndex = Math.min(5, index + cleaned.length);
    otpInputRefs.current[nextFocusIndex]?.focus();

    const fullCode = next.join("");
    if (fullCode.length === 6 && !next.includes("")) {
      void submitSixDigitOtp(fullCode);
    }
  };

  const handleOtpKeyDown = (
    index: number,
    event: KeyboardEvent<HTMLInputElement>,
  ) => {
    if (event.key === "Backspace") {
      if (otpDigits[index]) {
        const next = [...otpDigits];
        next[index] = "";
        setOtpDigits(next);
      } else if (index > 0) {
        const next = [...otpDigits];
        next[index - 1] = "";
        setOtpDigits(next);
        otpInputRefs.current[index - 1]?.focus();
      }
      event.preventDefault();
    } else if (event.key === "ArrowLeft" && index > 0) {
      otpInputRefs.current[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && index < 5) {
      otpInputRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text").replace(/\D/g, "");
    if (!pasted) return;
    event.preventDefault();
    applyOtpValueAt(0, pasted.slice(0, 6));
  };

  const handleSwitchToOfflineLocal = async () => {
    haptics.tick();
    resetVaultBootstrapLock();
    await initializeTanageVault({ allowAutoSeed: false });
    await tanageQueryClient.invalidateQueries();
    setSyncTransportMode("loopback");
    toast.success("Đã sẵn sàng sử dụng ngay trên máy");
  };

  return (
    <div
      role="main"
      aria-label="Cổng định danh không mật khẩu Tanage"
      className="tanage-safe-top relative flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas text-text-main"
    >
      {/* Subtle Ambient Executive Emerald Glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-64 bg-gradient-to-b from-primary/25 via-primary/8 to-transparent"
      />

      <div
        data-tanage-scroll="true"
        className={cn(
          "tanage-scroll-region tanage-safe-x relative flex min-h-0 flex-1 flex-col overflow-y-auto px-4",
          isKeyboardOpen
            ? "justify-start pt-3 pb-[calc(var(--kb-inset-bottom,0px)+5.5rem)]"
            : "tanage-safe-bottom justify-between py-6",
        )}
      >
        {/* Top Identity Showcase (compacts when typing so form stays above keyboard) */}
        <div
          className={cn(
            "flex flex-col items-center text-center transition-all",
            isKeyboardOpen ? "pt-1 pb-2" : "pt-4",
          )}
        >
          <div
            className={cn(
              "flex items-center justify-center border border-accent-lime/55 bg-primary text-accent-lime shadow-[0_14px_34px_rgba(16,185,129,0.28)] transition-all",
              isKeyboardOpen
                ? "h-11 w-11 rounded-2xl"
                : "h-16 w-16 rounded-[22px]",
            )}
          >
            <ShieldCheck
              className={isKeyboardOpen ? "h-5 w-5" : "h-8 w-8"}
              aria-hidden="true"
            />
          </div>

          <h1
            className={cn(
              "font-extrabold tracking-tight text-text-main",
              isKeyboardOpen ? "mt-2 text-base" : "mt-4 text-xl",
            )}
          >
            Tanage
          </h1>
          {!isKeyboardOpen && (
            <>
              <p className="mt-1 text-[13px] font-medium text-text-muted">
                Quản lý lịch trình, học tập và dạy thêm
              </p>

              <div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1 text-[12px] font-semibold text-emerald-700 dark:text-emerald-300">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Dữ liệu riêng tư · Đăng nhập không mật khẩu</span>
              </div>
            </>
          )}

          {/* Last lifecycle notice (revoked / signed out) */}
          {session.lastNotice && (
            <div className="mt-4 flex w-full items-start gap-2.5 rounded-2xl border border-highlight-gold/50 bg-highlight-gold/12 px-3.5 py-2.5 text-left text-xs text-text-main">
              <Info
                className="mt-0.5 h-4 w-4 shrink-0 text-highlight-gold"
                aria-hidden="true"
              />
              <p className="leading-snug">{session.lastNotice}</p>
            </div>
          )}

          {/* Raw IP / Insecure Context WebAuthn Hint */}
          {passkeyUnsupportedHint && (
            <div className="mt-3 flex w-full items-start gap-2.5 rounded-2xl border border-highlight-gold/45 bg-surface-glass px-3.5 py-2.5 text-left text-[11px] text-text-muted">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-highlight-gold"
                aria-hidden="true"
              />
              <p className="leading-relaxed">{passkeyUnsupportedHint}</p>
            </div>
          )}
        </div>

        {/* Bottom Thumb-Zone Authentication Controls */}
        <div className="mt-6 w-full space-y-3 pb-2">
          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-2xl border border-alert-coral/55 bg-alert-coral/12 px-3.5 py-2.5 text-xs font-medium text-alert-coral"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <span className="leading-snug">{errorMessage}</span>
            </div>
          )}

          {step === "landing" && (
            <div className="tanage-glass-card space-y-3 rounded-3xl p-4">
              <m.button
                type="button"
                whileTap={{ scale: 0.97 }}
                transition={SPRING_TAP}
                disabled={isPasskeyBusy}
                onClick={() => void handlePasskeySignIn()}
                className={cn(
                  "tanage-chrome flex min-h-[54px] w-full items-center justify-center gap-2.5 rounded-2xl px-4 text-sm font-extrabold shadow-lg transition-opacity disabled:opacity-55",
                  canAttemptPasskey
                    ? "bg-accent-lime text-accent-lime-foreground"
                    : "border border-border-glass bg-surface-subtle text-text-muted",
                )}
              >
                <Fingerprint
                  className={cn("h-5 w-5", isPasskeyBusy && "animate-pulse")}
                  aria-hidden="true"
                />
                <span>
                  {isPasskeyBusy
                    ? "Đang quét Face ID / Vân tay..."
                    : "Mở khóa bằng Face ID / Vân tay (Passkey)"}
                </span>
              </m.button>

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setErrorMessage(null);
                  setStep("otp_email");
                }}
                className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-bold text-text-main active:scale-98"
              >
                <Mail className="h-4 w-4 text-primary dark:text-accent-lime" />
                <span>Đăng nhập lần đầu bằng Mã OTP Email</span>
              </button>

              <p className="text-center text-[12px] leading-relaxed text-text-muted">
                Chạm nút trên để mở khóa nhanh bằng Face ID hoặc vân tay.
              </p>
            </div>
          )}

          {step === "otp_email" && (
            <form
              onSubmit={(e) => void handleSubmitEmailForm(e)}
              className="tanage-glass-card space-y-3 rounded-3xl p-4"
            >
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setErrorMessage(null);
                    setStep("landing");
                  }}
                  aria-label="Quay lại"
                  className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <div className="min-w-0 flex-1">
                  <h2 className="text-sm font-bold text-text-main">
                    Đăng nhập bằng mã OTP Email
                  </h2>
                  <p className="text-[12px] text-text-muted">
                    Nhập email đã được cấp quyền để nhận mã xác thực 6 số.
                  </p>
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="tanage-auth-email"
                  className="block text-[11px] font-semibold text-text-muted"
                >
                  Email tài khoản cá nhân
                </label>
                <input
                  id="tanage-auth-email"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="tuananh@tanage.local"
                  className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
                />
              </div>

              {showInviteCodeField ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="tanage-auth-invite-code"
                    className="block text-[11px] font-semibold text-text-muted"
                  >
                    Mã mời kích hoạt lần đầu
                  </label>
                  <input
                    id="tanage-auth-invite-code"
                    type="text"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                    placeholder="Ví dụ: TNG-ABCD-1234"
                    className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-highlight-gold/55 bg-canvas px-3.5 font-mono text-base tracking-wider text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
                  />
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowInviteCodeField(true)}
                  className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-primary dark:text-accent-lime"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>Tôi có Mã mời kích hoạt lần đầu</span>
                </button>
              )}

              <m.button
                type="submit"
                whileTap={{ scale: 0.97 }}
                transition={SPRING_TAP}
                disabled={isOtpSending || email.trim().length < 4}
                className="tanage-chrome flex min-h-[50px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-sm font-extrabold text-accent-lime-foreground shadow-md disabled:opacity-45"
              >
                <Mail className="h-4 w-4" />
                <span>
                  {isOtpSending ? "Đang kiểm tra & gửi mã..." : "Gửi mã OTP 6 số"}
                </span>
              </m.button>
            </form>
          )}

          {step === "otp_code" && (
            <div className="tanage-glass-card space-y-3.5 rounded-3xl p-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isOtpVerifying}
                  onClick={() => {
                    haptics.tick();
                    setErrorMessage(null);
                    setStep("otp_email");
                  }}
                  aria-label="Đổi email"
                  className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-bold text-text-main">
                    Nhập mã OTP 6 số
                  </h2>
                  <p className="truncate text-[11px] text-text-muted">
                    {precheckedName ? `${precheckedName} · ` : ""}
                    {email.trim().toLowerCase()}
                  </p>
                </div>
              </div>

              {/* 6-digit large tabular-nums boxes with 1-tap paste & auto-submit */}
              <div
                className="grid grid-cols-6 gap-2"
                onPaste={handleOtpPaste}
              >
                {otpDigits.map((digit, index) => (
                  <input
                    key={index}
                    ref={(node) => {
                      otpInputRefs.current[index] = node;
                    }}
                    type="text"
                    inputMode="numeric"
                    autoComplete={index === 0 ? "one-time-code" : "off"}
                    maxLength={6}
                    disabled={isOtpVerifying}
                    aria-label={`Chữ số OTP thứ ${index + 1}`}
                    value={digit}
                    onChange={(e) => applyOtpValueAt(index, e.target.value)}
                    onKeyDown={(e) => handleOtpKeyDown(index, e)}
                    className={cn(
                      "tanage-tabular flex h-13 w-full items-center justify-center rounded-2xl border bg-canvas text-center font-mono text-lg font-extrabold text-text-main transition-colors focus:border-accent-lime focus:outline-none disabled:opacity-50",
                      digit
                        ? "border-accent-lime/70 bg-accent-lime/8"
                        : "border-border-glass",
                    )}
                  />
                ))}
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-text-muted">
                  {isOtpVerifying
                    ? "Đang xác minh mã OTP..."
                    : "Hỗ trợ dán 6 số 1 chạm · Tự đăng nhập khi đủ 6 số"}
                </span>
                <button
                  type="button"
                  disabled={resendCooldownSec > 0 || isOtpSending || isOtpVerifying}
                  onClick={() => void requestPrecheckAndSendOtp(email, inviteCode)}
                  className="inline-flex shrink-0 items-center gap-1 font-bold text-primary disabled:opacity-45 dark:text-accent-lime"
                >
                  <RefreshCw
                    className={cn("h-3 w-3", isOtpSending && "animate-spin")}
                  />
                  <span>
                    {resendCooldownSec > 0
                      ? `Gửi lại (${resendCooldownSec}s)`
                      : "Gửi lại mã"}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Direct Local Offline Mode */}
          <div className="pt-1 text-center">
            <button
              type="button"
              onClick={() => void handleSwitchToOfflineLocal()}
              className="text-[13px] font-semibold text-primary underline decoration-primary/40 underline-offset-4 hover:text-text-main dark:text-accent-lime dark:decoration-accent-lime/40"
            >
              Dùng ngay trên máy (không cần tài khoản)
            </button>
          </div>
        </div>
      </div>

      {isKeyboardOpen && (
        <div
          style={{ bottom: "var(--kb-inset-bottom, 0px)" }}
          className="tanage-chrome absolute inset-x-0 z-40 flex items-center justify-between border-t border-border-glass bg-surface-solid/95 px-4 py-2 backdrop-blur-md"
        >
          <span className="text-[12px] font-medium text-text-muted">
            Đang nhập thông tin đăng nhập
          </span>
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              dismissVirtualKeyboard();
            }}
            className="inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-surface-subtle px-3 text-[13px] font-bold text-text-main active:scale-95"
          >
            <ChevronDown className="h-4 w-4 text-text-muted" />
            <span>Xong</span>
          </button>
        </div>
      )}
    </div>
  );
}
