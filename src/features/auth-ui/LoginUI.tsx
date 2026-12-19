import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Delete,
  Eye,
  EyeOff,
  Grid2x2,
  KeyRound,
  Lock,
  ScanFace,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  getRememberedIdentifier,
  loginCloudOwner,
  persistAuthSession,
  signOutFull,
} from "@/auth/appLock";
import type { AuthSession } from "@/auth/appLock";
import {
  detectBiometricHardwareLabel,
  hasEnrolledFaceIdPasskey,
  invalidateCapabilityCache,
  verifyFaceIdPasskeyDetailed,
} from "@/auth/biometricService";
import type { StoredWebAuthnCredential } from "@/auth/biometricService";
import {
  canShowSignUpTab,
  getLocalAccount,
  getSecretLockoutRemainingMs,
  hasBackupPin,
  hasConfiguredOwner,
  registerLocalOwnerAccount,
  verifyLocalBackupPin,
  verifyLocalOwnerSecret,
  wipeLocalAuthVault,
} from "@/auth/cryptoVault";
import {
  clearPersistedFaceIdFailures,
  useAuthStateMachine,
} from "@/auth/useAuthStateMachine";
import { clearVaultToBlankSlate } from "@/db/seed";
import { FaceIdModal } from "@/features/auth-ui/FaceIdModal";
import { InteractiveLamp } from "@/features/auth-ui/InteractiveLamp";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { tanageQueryClient } from "@/queries/query-client";

/* ============================================================================
 * Tanage Interactive Desk-Lamp Login Screen (`LoginUI`)
 * - Memoized `InteractiveLamp` (zero re-renders when typing in form)
 * - WebAuthn Conditional UI (`username webauthn`) + iOS Keychain autofill
 * - Banking-style inline Face ID icon button + 5-attempt lockout
 * - Optional 4-digit Backup PIN keypad (and direct entry in main form)
 * - 2-Step Forgot Password & Factory Reset (`XOA` keyword confirmation)
 * ========================================================================== */

type AuthViewMode = "login" | "signup" | "pin_keypad" | "forgot_step1" | "forgot_step2";

const PIN_KEYPAD_KEYS = [
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "",
  "0",
  "del",
] as const;

export interface LoginUIProps {
  readonly isReunlockMode: boolean;
  readonly onUnlockSuccess: (session: AuthSession) => void;
  readonly onFactoryResetComplete?: () => void;
}

interface PasswordCredentialConstructorLike {
  new (data: {
    readonly id: string;
    readonly password: string;
    readonly name?: string;
  }): Credential;
}

async function safelyOfferKeychainSave(
  identifier: string,
  password: string,
  displayName: string,
): Promise<void> {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;

  try {
    const winWithCred = window as Window & {
      PasswordCredential?: PasswordCredentialConstructorLike;
    };
    if (
      "credentials" in navigator &&
      typeof navigator.credentials?.store === "function" &&
      "PasswordCredential" in window &&
      typeof winWithCred.PasswordCredential === "function"
    ) {
      const cred = new winWithCred.PasswordCredential({
        id: identifier,
        password,
        name: displayName,
      });
      await navigator.credentials.store(cred);
    }
  } catch {
    // Safari / restricted contexts — safely ignored without crashing
  }

  // Gently transition path to `/app` to help iCloud Keychain & Chrome detect login navigation
  try {
    if (window.location.pathname !== "/app") {
      window.history.replaceState(null, "", "/app");
    }
  } catch {
    // Ignore history restrictions
  }
}

export function LoginUI({
  isReunlockMode,
  onUnlockSuccess,
  onFactoryResetComplete,
}: LoginUIProps) {
  const [ownerExists, setOwnerExists] = useState<boolean>(() =>
    hasConfiguredOwner(),
  );
  const [mode, setMode] = useState<AuthViewMode>(() =>
    canShowSignUpTab() ? "signup" : "login",
  );
  const [isLampLit, setIsLampLit] = useState(true);

  const [identifier, setIdentifier] = useState<string>(() => {
    const remembered = getRememberedIdentifier();
    if (remembered) return remembered;
    return getLocalAccount()?.identifier ?? "";
  });
  const [displayNameInput, setDisplayNameInput] = useState<string>("");
  const [password, setPassword] = useState<string>("");
  const [confirmPassword, setConfirmPassword] = useState<string>("");
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [rememberMe, setRememberMe] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  // 4-Digit Backup PIN keypad state
  const [pinDigits, setPinDigits] = useState<string>("");
  const [pinErrorFlash, setPinErrorFlash] = useState<boolean>(false);

  // 2-Step Factory Reset confirmation keyword (`XOA`)
  const [resetKeyword, setResetKeyword] = useState<string>("");
  const [isResetting, setIsResetting] = useState<boolean>(false);

  // Persistent brute-force lockout countdown (seconds)
  const [lockoutSec, setLockoutSec] = useState<number>(() =>
    Math.ceil(getSecretLockoutRemainingMs() / 1000),
  );

  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const conditionalAbortRef = useRef<AbortController | null>(null);
  const hardwareLabel = detectBiometricHardwareLabel();
  const backupPinConfigured = hasBackupPin();

  // Preload 512px brand icon while standing on Login screen so PostLoginWelcomeOverlay is instant
  useEffect(() => {
    if (typeof window === "undefined") return;
    const img = new Image();
    img.src = "/pwa-512x512.png";
  }, []);

  // Countdown tick for persistent secret brute-force lockout
  useEffect(() => {
    const syncCountdown = () => {
      const rem = Math.ceil(getSecretLockoutRemainingMs() / 1000);
      setLockoutSec(rem);
    };
    syncCountdown();
    if (lockoutSec <= 0) return undefined;
    const id = window.setInterval(syncCountdown, 1000);
    return () => window.clearInterval(id);
  }, [lockoutSec]);

  const focusPasswordField = useCallback(() => {
    passwordInputRef.current?.focus();
    passwordInputRef.current?.select();
  }, []);

  const handleToggleLamp = useCallback(() => {
    setIsLampLit((prev) => !prev);
  }, []);

  const finalizeUnlockWithAccount = useCallback(
    (
      account: {
        readonly accountId: string;
        readonly displayName: string;
        readonly identifier: string;
      },
      shouldRemember: boolean,
    ) => {
      const session = persistAuthSession({
        accountId: account.accountId,
        displayName: account.displayName,
        identifier: account.identifier,
        rememberMe: shouldRemember,
      });
      onUnlockSuccess(session);
    },
    [onUnlockSuccess],
  );

  const handleBiometricAuthenticated = useCallback(
    (credential?: StoredWebAuthnCredential) => {
      const account = getLocalAccount();
      const accountId =
        credential?.accountId ?? account?.accountId ?? "owner-local";
      const resolvedName =
        account?.displayName ?? credential?.displayName ?? "Chủ sở hữu";
      const resolvedId =
        account?.identifier ??
        credential?.userName ??
        getRememberedIdentifier();

      haptics.success();
      finalizeUnlockWithAccount(
        {
          accountId,
          displayName: resolvedName,
          identifier: resolvedId,
        },
        rememberMe,
      );
    },
    [finalizeUnlockWithAccount, rememberMe],
  );

  const faceId = useAuthStateMachine({
    onAuthenticated: handleBiometricAuthenticated,
    focusPasswordField,
  });

  // WebAuthn Conditional UI (`mediation: 'conditional'`) for seamless iOS/Chrome autofill
  useEffect(() => {
    if (
      mode !== "login" ||
      !ownerExists ||
      faceId.isFaceIdDisabled ||
      faceId.modalOpen ||
      !hasEnrolledFaceIdPasskey()
    ) {
      return undefined;
    }

    if (
      typeof window === "undefined" ||
      !window.isSecureContext ||
      typeof window.PublicKeyCredential === "undefined"
    ) {
      return undefined;
    }

    const pkc = window.PublicKeyCredential as typeof PublicKeyCredential & {
      isConditionalMediationAvailable?: () => Promise<boolean>;
    };
    if (typeof pkc.isConditionalMediationAvailable !== "function") {
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();
    conditionalAbortRef.current = controller;

    void pkc
      .isConditionalMediationAvailable()
      .then(async (available) => {
        if (!available || cancelled || controller.signal.aborted) return;
        const result = await verifyFaceIdPasskeyDetailed({
          mediation: "conditional",
          signal: controller.signal,
        });
        if (cancelled || result.aborted) return;
        if (result.ok) {
          handleBiometricAuthenticated(result.credential);
        }
      })
      .catch(() => {
        // Silently swallow AbortError / unsupported conditional mediation
      });

    return () => {
      cancelled = true;
      try {
        controller.abort();
      } catch {
        // Ignore
      }
      if (conditionalAbortRef.current === controller) {
        conditionalAbortRef.current = null;
      }
    };
  }, [
    faceId.isFaceIdDisabled,
    faceId.modalOpen,
    handleBiometricAuthenticated,
    mode,
    ownerExists,
  ]);

  const handleStartInteractiveFaceId = () => {
    if (faceId.isFaceIdDisabled) return;
    // Abort any background conditional mediation before launching explicit modal scan
    try {
      conditionalAbortRef.current?.abort();
    } catch {
      // Ignore
    }
    haptics.threshold();
    setErrorMessage(null);
    faceId.startScan();
  };

  const handleSignUpSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    // Logic-layer Sign-Up Bypass double check
    if (hasConfiguredOwner()) {
      setOwnerExists(true);
      setMode("login");
      setErrorMessage(
        "Thiết bị đã có tài khoản chủ sở hữu. Vui lòng đăng nhập.",
      );
      return;
    }

    // NEVER call `.trim()` on password
    if (password !== confirmPassword) {
      haptics.warning();
      setErrorMessage("Mật khẩu xác nhận không khớp.");
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await registerLocalOwnerAccount({
        identifier,
        displayName: displayNameInput,
        password,
      });

      if (!res.ok || !res.account) {
        haptics.warning();
        setErrorMessage(res.error ?? "Không thể tạo tài khoản lúc này.");
        return;
      }

      setOwnerExists(true);
      faceId.resetAfterPasswordSuccess();
      haptics.success();
      await safelyOfferKeychainSave(
        res.account.identifier,
        password,
        res.account.displayName,
      );
      // Optional best-effort cloud owner sync (never blocks local setup)
      void loginCloudOwner(password);
      setPassword("");
      setConfirmPassword("");
      finalizeUnlockWithAccount(res.account, rememberMe);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleLoginSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    const currentLockRemaining = Math.ceil(getSecretLockoutRemainingMs() / 1000);
    if (currentLockRemaining > 0) {
      setLockoutSec(currentLockRemaining);
      haptics.warning();
      setErrorMessage(
        `Tạm khóa do nhập sai nhiều lần. Vui lòng thử lại sau ${currentLockRemaining} giây.`,
      );
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      // NEVER `.trim()` the password! Supports both main password & optional 4-digit backup PIN.
      const res = await verifyLocalOwnerSecret(password, {
        identifier: isReunlockMode ? undefined : identifier,
        allowBackupPin: true,
      });

      if (!res.valid) {
        haptics.warning();
        if (res.retryAfterMs && res.retryAfterMs > 0) {
          setLockoutSec(Math.ceil(res.retryAfterMs / 1000));
        }
        setErrorMessage(res.reason ?? "Mật khẩu không chính xác.");
        return;
      }

      const account = res.account ?? getLocalAccount();
      const finalAccount = {
        accountId: account?.accountId ?? "owner-local",
        displayName: account?.displayName ?? "Chủ sở hữu",
        identifier: account?.identifier ?? (identifier.trim() || "owner@tanage.local"),
      };

      faceId.resetAfterPasswordSuccess();
      haptics.success();

      if (res.method === "password") {
        await safelyOfferKeychainSave(
          finalAccount.identifier,
          password,
          finalAccount.displayName,
        );
        // Optional best-effort cloud owner cookie sync when backend is running
        void loginCloudOwner(password);
      }

      setPassword("");
      finalizeUnlockWithAccount(finalAccount, rememberMe);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePinDigitPress = (digit: string) => {
    if (lockoutSec > 0 || pinDigits.length >= 4) return;
    haptics.tick();
    const next = `${pinDigits}${digit}`;
    setPinDigits(next);
    setErrorMessage(null);

    if (next.length === 4) {
      void verifyLocalBackupPin(next).then((res) => {
        if (res.valid) {
          const account = res.account ?? getLocalAccount();
          faceId.resetAfterPasswordSuccess();
          haptics.success();
          setPinDigits("");
          finalizeUnlockWithAccount(
            {
              accountId: account?.accountId ?? "owner-local",
              displayName: account?.displayName ?? "Chủ sở hữu",
              identifier: account?.identifier ?? getRememberedIdentifier(),
            },
            rememberMe,
          );
          return;
        }

        haptics.warning();
        setPinErrorFlash(true);
        if (res.retryAfterMs && res.retryAfterMs > 0) {
          setLockoutSec(Math.ceil(res.retryAfterMs / 1000));
        }
        setErrorMessage(res.reason ?? "Mã PIN 4 số không chính xác.");
        window.setTimeout(() => {
          setPinDigits("");
          setPinErrorFlash(false);
        }, 360);
      });
    }
  };

  const handleFactoryReset = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (resetKeyword !== "XOA" || isResetting) return;

    setIsResetting(true);
    haptics.warning();
    try {
      await clearVaultToBlankSlate().catch(() => undefined);
      await tanageQueryClient.cancelQueries().catch(() => undefined);
      tanageQueryClient.clear();
      await signOutFull();
      wipeLocalAuthVault();
      clearPersistedFaceIdFailures();
      invalidateCapabilityCache();

      setOwnerExists(false);
      setIdentifier("");
      setDisplayNameInput("");
      setPassword("");
      setConfirmPassword("");
      setResetKeyword("");
      setLockoutSec(0);
      setErrorMessage(null);
      setMode("signup");
      toast.success("Đã khôi phục gốc thiết bị — bạn có thể tạo tài khoản mới.");
      onFactoryResetComplete?.();
    } finally {
      setIsResetting(false);
    }
  };

  const showSignUpTab = !ownerExists;

  return (
    <div
      role="main"
      aria-label="Màn hình đăng nhập bảo mật Tanage"
      className="flex h-[100dvh] w-full justify-center overflow-hidden bg-stage text-text-main"
    >
      <div
        className={cn(
          "relative mx-auto flex h-full w-full max-w-[430px] flex-col overflow-hidden transition-colors duration-300",
          isLampLit ? "bg-canvas" : "bg-[#070E0C] text-[#EAF3EE]",
        )}
      >
        {/* Top Ambient Lamp Light Wash */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-80 transition-opacity duration-300"
          style={{
            opacity: isLampLit ? 1 : 0.16,
            background:
              "radial-gradient(ellipse at 50% 12%, rgba(198,244,50,0.16) 0%, rgba(22,74,56,0.22) 42%, transparent 76%)",
          }}
        />

        <div className="tanage-scroll-region tanage-safe-top tanage-safe-bottom relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-4 pb-8">
          {/* Interactive Desk Lamp Header (React.memo — 0 re-renders on form input) */}
          <div className="flex flex-col items-center">
            <InteractiveLamp isLit={isLampLit} onToggle={handleToggleLamp} />
            <div className="mt-2 text-center">
              <h1
                className={cn(
                  "text-xl font-extrabold tracking-tight",
                  isLampLit ? "text-text-main" : "text-[#EAF3EE]",
                )}
              >
                Tanage
              </h1>
              <p
                className={cn(
                  "mt-0.5 text-[12.5px] font-medium",
                  isLampLit ? "text-text-muted" : "text-[#92AFA4]",
                )}
              >
                {isReunlockMode
                  ? "Phiên đang tạm khóa — mở khóa để tiếp tục công việc"
                  : mode === "signup"
                    ? "Thiết lập khóa chủ sở hữu trên thiết bị này"
                    : "Không gian cá nhân được bảo vệ phần cứng"}
              </p>
            </div>
          </div>

          {/* Auth Card — ALWAYS crisp & legible whether lamp is ON or OFF */}
          <div
            className={cn(
              "mt-4 w-full rounded-[28px] border p-5 shadow-xl transition-all duration-300",
              isLampLit
                ? "border-border-glass bg-surface-solid/96 text-text-main"
                : "border-emerald-400/20 bg-[#101F1A]/96 text-[#EAF3EE]",
            )}
          >
            {/* Tab Bar: STRICTLY hides Sign-Up tab when `hasConfiguredOwner()` is true */}
            {showSignUpTab && (mode === "login" || mode === "signup") && (
              <div
                role="tablist"
                aria-label="Chế độ xác thực"
                className="mb-4 grid grid-cols-2 gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "signup"}
                  onClick={() => {
                    haptics.tick();
                    setErrorMessage(null);
                    setMode("signup");
                  }}
                  className={cn(
                    "tanage-chrome min-h-[38px] rounded-xl text-xs font-bold transition-colors",
                    mode === "signup"
                      ? "bg-accent-lime text-accent-lime-foreground shadow-sm"
                      : "text-text-muted",
                  )}
                >
                  Đăng ký mới
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "login"}
                  onClick={() => {
                    haptics.tick();
                    setErrorMessage(null);
                    setMode("login");
                  }}
                  className={cn(
                    "tanage-chrome min-h-[38px] rounded-xl text-xs font-bold transition-colors",
                    mode === "login"
                      ? "bg-accent-lime text-accent-lime-foreground shadow-sm"
                      : "text-text-muted",
                  )}
                >
                  Đăng nhập
                </button>
              </div>
            )}

            {/* Red Warning Banner when Face ID hits 5/5 failures (`LOCKED_PASSWORD_ONLY`) */}
            {faceId.warningMessage && (mode === "login" || mode === "pin_keypad") && (
              <div
                role="alert"
                className="mb-3.5 flex items-start gap-2.5 rounded-2xl border border-alert-coral/65 bg-alert-coral/15 px-3.5 py-2.5 text-xs font-semibold text-alert-coral"
              >
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="leading-snug">{faceId.warningMessage}</span>
              </div>
            )}

            {/* Persistent Brute-Force Lockout Banner */}
            {lockoutSec > 0 && (
              <div
                role="alert"
                className="mb-3.5 flex items-center gap-2 rounded-2xl border border-alert-coral/65 bg-alert-coral/15 px-3.5 py-2.5 text-xs font-bold text-alert-coral"
              >
                <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="tanage-tabular">
                  Đang tạm khóa bảo mật — thử lại sau {lockoutSec}s
                </span>
              </div>
            )}

            {/* Generic Error Alert */}
            {errorMessage && (
              <div
                role="alert"
                className="mb-3.5 flex items-start gap-2 rounded-2xl border border-alert-coral/55 bg-alert-coral/12 px-3.5 py-2.5 text-xs font-medium text-alert-coral"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="leading-snug">{errorMessage}</span>
              </div>
            )}

            {/* ==============================================================
             * VIEW 1: LOGIN FORM (with inline banking Face ID icon button)
             * ============================================================ */}
            {mode === "login" && (
              <form
                onSubmit={(e) => void handleLoginSubmit(e)}
                className="space-y-3.5"
                noValidate
              >
                <div className="space-y-1.5">
                  <label
                    htmlFor="tanage-login-identifier"
                    className="block text-[11.5px] font-semibold text-text-muted"
                  >
                    Email / Tài khoản
                  </label>
                  <input
                    id="tanage-login-identifier"
                    name="username"
                    type="email"
                    inputMode="email"
                    autoComplete="username webauthn"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder="tuananh@tanage.local"
                    className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="tanage-login-password"
                      className="block text-[11.5px] font-semibold text-text-muted"
                    >
                      Mật khẩu{backupPinConfigured ? " hoặc PIN 4 số" : ""}
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        setErrorMessage(null);
                        setMode("forgot_step1");
                      }}
                      className="text-[11.5px] font-semibold text-primary hover:underline dark:text-accent-lime"
                    >
                      Quên mật khẩu?
                    </button>
                  </div>

                  {/* Password Input + Compact Banking-Style Face ID Icon Button */}
                  <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                      <input
                        ref={passwordInputRef}
                        id="tanage-login-password"
                        name="password"
                        type={showPassword ? "text" : "password"}
                        autoComplete="current-password"
                        required
                        disabled={lockoutSec > 0}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Nhập mật khẩu..."
                        className="min-h-[48px] w-full rounded-2xl border border-border-glass bg-canvas pr-11 pl-3.5 text-base text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none disabled:opacity-50"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                        className="absolute top-1/2 right-2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-xl text-text-muted hover:text-text-main"
                      >
                        {showPassword ? (
                          <EyeOff className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <Eye className="h-4 w-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>

                    {/* Compact Banking Face ID Icon Button beside Password Input */}
                    <button
                      type="button"
                      disabled={faceId.isFaceIdDisabled}
                      onClick={handleStartInteractiveFaceId}
                      aria-label={
                        faceId.isFaceIdDisabled
                          ? "Face ID tạm khóa — vui lòng dùng mật khẩu"
                          : `Mở khóa bằng ${hardwareLabel}`
                      }
                      title={
                        faceId.isFaceIdDisabled
                          ? "Face ID tạm khóa sau 5 lần thử sai"
                          : `Mở khóa bằng ${hardwareLabel}`
                      }
                      className={cn(
                        "tanage-chrome relative flex h-[48px] w-[48px] shrink-0 items-center justify-center rounded-2xl border transition-all active:scale-95",
                        faceId.isFaceIdDisabled
                          ? "cursor-not-allowed border-alert-coral/40 bg-surface-subtle text-text-muted/45 opacity-55"
                          : "border-accent-lime/55 bg-primary/15 text-primary hover:bg-primary/25 dark:bg-accent-lime/15 dark:text-accent-lime",
                      )}
                    >
                      <ScanFace className="h-5 w-5" aria-hidden="true" />
                      {faceId.isFaceIdDisabled && (
                        <span
                          aria-hidden="true"
                          className="absolute -right-1 -bottom-1 flex h-4.5 w-4.5 items-center justify-center rounded-full bg-alert-coral text-white ring-2 ring-surface-solid"
                        >
                          <Lock className="h-2.5 w-2.5" />
                        </span>
                      )}
                    </button>
                  </div>
                </div>

                {/* Real Session Persistence Toggle */}
                <label className="flex cursor-pointer items-center gap-2.5 pt-0.5 select-none">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="h-4 w-4 rounded border-border-glass accent-accent-lime"
                  />
                  <span className="text-xs font-medium text-text-muted">
                    Ghi nhớ tài khoản (7 ngày · tắt sẽ tự hết sau khi đóng app)
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={isSubmitting || lockoutSec > 0 || password.length === 0}
                  className="tanage-chrome flex min-h-[50px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-sm font-extrabold text-accent-lime-foreground shadow-md transition-transform active:scale-98 disabled:opacity-45"
                >
                  <ShieldCheck className="h-4.5 w-4.5" aria-hidden="true" />
                  <span>
                    {isSubmitting
                      ? "Đang xác thực PBKDF2..."
                      : isReunlockMode
                        ? "Mở khóa ứng dụng"
                        : "Đăng nhập"}
                  </span>
                </button>

                {backupPinConfigured && (
                  <button
                    type="button"
                    disabled={lockoutSec > 0}
                    onClick={() => {
                      haptics.tick();
                      setErrorMessage(null);
                      setPinDigits("");
                      setMode("pin_keypad");
                    }}
                    className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-bold text-text-main active:scale-98 disabled:opacity-45"
                  >
                    <Grid2x2 className="h-4 w-4 text-primary dark:text-accent-lime" />
                    <span>Mở nhanh bằng bàn phím PIN 4 số</span>
                  </button>
                )}
              </form>
            )}

            {/* ==============================================================
             * VIEW 2: FIRST-TIME OWNER SIGN-UP (ONLY when !hasConfiguredOwner())
             * ============================================================ */}
            {mode === "signup" && showSignUpTab && (
              <form
                onSubmit={(e) => void handleSignUpSubmit(e)}
                className="space-y-3"
                noValidate
              >
                <div className="flex items-center gap-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    Khóa bảo mật cục bộ chuẩn PBKDF2-SHA256 (120.000 vòng)
                  </span>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="tanage-signup-name"
                    className="block text-[11.5px] font-semibold text-text-muted"
                  >
                    Tên hiển thị
                  </label>
                  <input
                    id="tanage-signup-name"
                    type="text"
                    maxLength={60}
                    required
                    value={displayNameInput}
                    onChange={(e) => setDisplayNameInput(e.target.value)}
                    placeholder="Ví dụ: Tuấn Anh"
                    className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="tanage-signup-email"
                    className="block text-[11.5px] font-semibold text-text-muted"
                  >
                    Email / Tài khoản
                  </label>
                  <input
                    id="tanage-signup-email"
                    name="username"
                    type="email"
                    inputMode="email"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder="tuananh@tanage.local"
                    className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="tanage-signup-password"
                    className="block text-[11.5px] font-semibold text-text-muted"
                  >
                    Mật khẩu mới (tối thiểu 6 ký tự)
                  </label>
                  <input
                    id="tanage-signup-password"
                    name="new-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Tạo mật khẩu mạnh..."
                    className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="tanage-signup-confirm"
                    className="block text-[11.5px] font-semibold text-text-muted"
                  >
                    Xác nhận mật khẩu
                  </label>
                  <input
                    id="tanage-signup-confirm"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu..."
                    className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none"
                  />
                </div>

                <label className="flex cursor-pointer items-center gap-2.5 pt-0.5 select-none">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="h-4 w-4 rounded accent-accent-lime"
                  />
                  <span className="text-xs font-medium text-text-muted">
                    Ghi nhớ phiên đăng nhập trên thiết bị này
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={
                    isSubmitting ||
                    identifier.trim().length < 3 ||
                    password.length < 6
                  }
                  className="tanage-chrome flex min-h-[50px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-sm font-extrabold text-accent-lime-foreground shadow-md active:scale-98 disabled:opacity-45"
                >
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {isSubmitting ? "Đang tạo khóa bảo mật..." : "Tạo tài khoản & Bắt đầu"}
                  </span>
                </button>
              </form>
            )}

            {/* ==============================================================
             * VIEW 3: 4-DIGIT BACKUP PIN KEYPAD
             * ============================================================ */}
            {mode === "pin_keypad" && (
              <div className="space-y-4">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setErrorMessage(null);
                      setPinDigits("");
                      setMode("login");
                    }}
                    aria-label="Quay lại đăng nhập mật khẩu"
                    className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <div>
                    <h2 className="text-sm font-bold text-text-main">
                      Mở khóa bằng PIN 4 số
                    </h2>
                    <p className="text-[11.5px] text-text-muted">
                      Mã PIN dự phòng chuẩn PBKDF2
                    </p>
                  </div>
                </div>

                {/* 4 PIN Dots */}
                <div className="flex justify-center py-1">
                  <div
                    className={cn(
                      "flex items-center gap-4 rounded-2xl border px-6 py-3.5 transition-colors",
                      pinErrorFlash
                        ? "border-alert-coral bg-alert-coral/15"
                        : "border-border-glass bg-canvas",
                    )}
                  >
                    {[0, 1, 2, 3].map((idx) => {
                      const filled = idx < pinDigits.length;
                      return (
                        <span
                          key={idx}
                          className={cn(
                            "h-3.5 w-3.5 rounded-full border transition-all duration-150",
                            filled
                              ? pinErrorFlash
                                ? "scale-110 border-alert-coral bg-alert-coral"
                                : "scale-110 border-accent-lime bg-accent-lime"
                              : "border-text-muted/45 bg-transparent",
                          )}
                        />
                      );
                    })}
                  </div>
                </div>

                {/* 3x4 Numeric Keypad */}
                <div className="mx-auto grid max-w-[244px] grid-cols-3 place-items-center gap-3">
                  {PIN_KEYPAD_KEYS.map((key, idx) => {
                    if (key === "") {
                      return <div key={`blank-${idx}`} aria-hidden="true" />;
                    }
                    if (key === "del") {
                      return (
                        <button
                          key="del"
                          type="button"
                          disabled={lockoutSec > 0 || pinDigits.length === 0}
                          onClick={() => {
                            haptics.tick();
                            setPinDigits((prev) => prev.slice(0, -1));
                          }}
                          aria-label="Xóa một chữ số"
                          className="tanage-chrome flex h-14 w-14 items-center justify-center rounded-full border border-border-glass bg-surface-subtle text-text-muted active:scale-92 disabled:opacity-35"
                        >
                          <Delete className="h-5 w-5" />
                        </button>
                      );
                    }
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={lockoutSec > 0}
                        onClick={() => handlePinDigitPress(key)}
                        className="tanage-chrome tanage-tabular flex h-14 w-14 items-center justify-center rounded-full border border-border-glass bg-canvas font-mono text-xl font-bold text-text-main active:scale-92 active:border-accent-lime active:bg-accent-lime active:text-accent-lime-foreground disabled:opacity-35"
                      >
                        {key}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ==============================================================
             * VIEW 4: FORGOT PASSWORD STEP 1 (Safe Unlock Reminder — Zero Data Loss)
             * ============================================================ */}
            {mode === "forgot_step1" && (
              <div className="space-y-3.5">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setErrorMessage(null);
                      setMode("login");
                    }}
                    aria-label="Quay lại"
                    className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <div>
                    <h2 className="text-sm font-bold text-text-main">
                      Quên mật khẩu? (Bước 1/2)
                    </h2>
                    <p className="text-[11.5px] text-text-muted">
                      Khuyến nghị mở khóa giữ nguyên dữ liệu
                    </p>
                  </div>
                </div>

                <div className="space-y-2 rounded-2xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-xs leading-relaxed text-text-main">
                  <p className="font-bold text-emerald-700 dark:text-emerald-300">
                    Bạn có thể đổi mật khẩu mà KHÔNG mất dữ liệu:
                  </p>
                  <p className="text-text-muted">
                    Mở khóa bằng <strong>Face ID / Touch ID</strong> hoặc{" "}
                    <strong>Mã PIN 4 số dự phòng</strong>, sau đó vào{" "}
                    <strong>Cài đặt → Cá nhân &amp; Bảo mật → Đổi mật khẩu</strong>.
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-2">
                  {!faceId.isFaceIdDisabled && (
                    <button
                      type="button"
                      onClick={() => {
                        setMode("login");
                        handleStartInteractiveFaceId();
                      }}
                      className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-extrabold text-accent-lime-foreground active:scale-98"
                    >
                      <ScanFace className="h-4 w-4" />
                      <span>Mở khóa ngay bằng {hardwareLabel}</span>
                    </button>
                  )}

                  {backupPinConfigured && (
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        setPinDigits("");
                        setMode("pin_keypad");
                      }}
                      className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-bold text-text-main"
                    >
                      <Grid2x2 className="h-4 w-4 text-primary dark:text-accent-lime" />
                      <span>Mở khóa bằng Mã PIN 4 số dự phòng</span>
                    </button>
                  )}
                </div>

                <div className="border-t border-border-glass/70 pt-3">
                  <button
                    type="button"
                    onClick={() => {
                      haptics.warning();
                      setResetKeyword("");
                      setMode("forgot_step2");
                    }}
                    className="tanage-chrome flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-2xl border border-alert-coral/45 bg-alert-coral/10 px-3 text-xs font-bold text-alert-coral"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Tiếp tục tới Khôi phục gốc (Xóa dữ liệu cục bộ)</span>
                  </button>
                </div>
              </div>
            )}

            {/* ==============================================================
             * VIEW 5: FORGOT PASSWORD STEP 2 (Factory Reset — Exact `XOA` Keyword)
             * ============================================================ */}
            {mode === "forgot_step2" && (
              <form
                onSubmit={(e) => void handleFactoryReset(e)}
                className="space-y-3.5"
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isResetting}
                    onClick={() => {
                      haptics.tick();
                      setMode("forgot_step1");
                    }}
                    aria-label="Quay lại bước 1"
                    className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <div>
                    <h2 className="text-sm font-bold text-alert-coral">
                      Khôi phục gốc thiết bị (Bước 2/2)
                    </h2>
                    <p className="text-[11.5px] text-text-muted">
                      Thao tác này không thể hoàn tác
                    </p>
                  </div>
                </div>

                <div className="rounded-2xl border border-alert-coral/55 bg-alert-coral/12 p-3 text-xs leading-relaxed text-alert-coral">
                  Toàn bộ dữ liệu cục bộ, tài khoản mật khẩu, mã PIN dự phòng và
                  Passkey trên trình duyệt này sẽ bị xóa sạch để đặt lại khóa.
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="tanage-factory-reset-keyword"
                    className="block text-[11.5px] font-semibold text-text-muted"
                  >
                    Gõ chính xác từ khóa{" "}
                    <span className="font-mono font-extrabold text-alert-coral">
                      XOA
                    </span>{" "}
                    để xác nhận
                  </label>
                  <input
                    id="tanage-factory-reset-keyword"
                    type="text"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    value={resetKeyword}
                    onChange={(e) => setResetKeyword(e.target.value)}
                    placeholder="Gõ XOA"
                    className="min-h-[46px] w-full rounded-2xl border border-alert-coral/55 bg-canvas px-3.5 font-mono text-base font-bold tracking-widest text-text-main focus:border-alert-coral focus:outline-none"
                  />
                </div>

                <button
                  type="submit"
                  disabled={resetKeyword !== "XOA" || isResetting}
                  className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-alert-coral px-4 text-xs font-extrabold text-white shadow-md active:scale-98 disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" />
                  <span>
                    {isResetting
                      ? "Đang xóa dữ liệu & đặt lại khóa..."
                      : "Xác nhận Khôi phục gốc"}
                  </span>
                </button>
              </form>
            )}
          </div>
        </div>
      </div>

      {/* Privacy-First Face ID Hardware Modal */}
      <FaceIdModal
        open={faceId.modalOpen}
        state={faceId.state}
        failedAttempts={faceId.failedAttempts}
        maxAttempts={faceId.maxAttempts}
        statusMessage={faceId.statusMessage}
        hardwareLabel={hardwareLabel}
        onRetry={handleStartInteractiveFaceId}
        onUsePassword={faceId.cancelScanAndUsePassword}
        onDismiss={faceId.dismissModal}
        onSimulateDev={
          import.meta.env.DEV ? faceId.simulateDevOutcome : undefined
        }
      />
    </div>
  );
}
