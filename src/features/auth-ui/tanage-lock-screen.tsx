import { useEffect, useState } from "react";
import { m } from "motion/react";
import { Delete, Fingerprint, Lock, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import {
  authClient,
  classifyWebAuthnClientEnvironment,
  translateWebAuthnError,
} from "@/auth/auth-client";
import { verifyPinRecord } from "@/auth/pin-crypto";
import { useAuthSession } from "@/auth/session-coordinator";
import { setOverlayBackBridgeLocked } from "@/hooks/use-overlay-back-bridge";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { SPRING_TAP } from "@/lib/motion-springs";
import { usePWALifecycle } from "@/pwa/PWALifecycleProvider";
import {
  PIN_MAX_CONSECUTIVE_FAILURES,
  useDeviceSettingsStore,
} from "@/stores/device-settings-store";
import { networkController } from "@/sync/network-controller";

export interface TanageLockScreenProps {
  readonly isLocked: boolean;
  readonly onUnlock: () => void;
}

const KEYPAD_KEYS = [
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

export function TanageLockScreen({
  isLocked,
  onUnlock,
}: TanageLockScreenProps) {
  const { clock } = usePWALifecycle();
  const authSession = useAuthSession();

  const storedDisplayName = useDeviceSettingsStore((s) => s.displayName);
  const pinSalt = useDeviceSettingsStore((s) => s.pinSalt);
  const pinSha256Hex = useDeviceSettingsStore((s) => s.pinSha256Hex);
  const customPinEnabled = useDeviceSettingsStore((s) => s.customPinEnabled);
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const lockoutUntilEpochMs = useDeviceSettingsStore(
    (s) => s.lockoutUntilEpochMs,
  );
  const recordPinFailure = useDeviceSettingsStore((s) => s.recordPinFailure);
  const clearPinLockout = useDeviceSettingsStore((s) => s.clearPinLockout);
  const setLocked = useDeviceSettingsStore((s) => s.setLocked);

  const [pinInput, setPinInput] = useState("");
  const [shakeCount, setShakeCount] = useState(0);
  const [errorFlash, setErrorFlash] = useState(false);
  const [lockoutRemainingSec, setLockoutRemainingSec] = useState<number>(() =>
    Math.max(0, Math.ceil((lockoutUntilEpochMs - Date.now()) / 1000)),
  );
  const [isPasskeyAuthenticating, setIsPasskeyAuthenticating] = useState(false);

  const activeLock = isLocked && customPinEnabled;
  const clientWebAuthn = classifyWebAuthnClientEnvironment();
  const canUseRealPasskeyUnlock =
    syncTransportMode === "hono_rpc" &&
    clientWebAuthn.status === "ready" &&
    authSession.passkeyEnrolledOnThisDevice &&
    networkController.isEffectiveOnline();

  useEffect(() => {
    setOverlayBackBridgeLocked(activeLock);
    if (!activeLock || typeof window === "undefined") return undefined;

    try {
      window.history.pushState({ tanageLockGuard: true }, "");
    } catch {
      // Ignore history restriction
    }

    const handlePopState = () => {
      try {
        window.history.pushState({ tanageLockGuard: true }, "");
      } catch {
        // Ignore history restriction
      }
      haptics.warning();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    window.addEventListener("popstate", handlePopState);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      setOverlayBackBridgeLocked(false);
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [activeLock]);

  useEffect(() => {
    const syncRemaining = () => {
      const rem = Math.max(
        0,
        Math.ceil((lockoutUntilEpochMs - Date.now()) / 1000),
      );
      setLockoutRemainingSec(rem);
      if (rem === 0 && lockoutUntilEpochMs > 0) {
        clearPinLockout();
      }
    };

    syncRemaining();
    if (lockoutUntilEpochMs <= Date.now()) return undefined;
    const id = window.setInterval(syncRemaining, 500);
    return () => window.clearInterval(id);
  }, [clearPinLockout, lockoutUntilEpochMs]);

  if (!activeLock) return null;

  const displayName =
    authSession.user?.name?.trim() || storedDisplayName.trim() || "Bạn";
  const isLockedOut = lockoutRemainingSec > 0;

  const completeUnlock = () => {
    setPinInput("");
    clearPinLockout();
    setLocked(false);
    haptics.success();
    onUnlock();
  };

  const handleDigitPress = (digit: string) => {
    if (isLockedOut || isPasskeyAuthenticating) return;
    if (pinInput.length >= 6) return;

    haptics.tick();
    const nextPin = `${pinInput}${digit}`;
    setPinInput(nextPin);

    if (nextPin.length === 6) {
      void verifyPinRecord(nextPin, {
        salt: pinSalt,
        hashHex: pinSha256Hex,
      }).then((valid) => {
        if (valid) {
          completeUnlock();
          return;
        }

        haptics.warning();
        setErrorFlash(true);
        setShakeCount((c) => c + 1);
        const { failedPinAttempts, lockoutUntilEpochMs: nextLockout } =
          recordPinFailure();

        if (failedPinAttempts >= PIN_MAX_CONSECUTIVE_FAILURES) {
          setLockoutRemainingSec(
            Math.max(1, Math.ceil((nextLockout - Date.now()) / 1000)),
          );
          toast.error("Nhập sai 5 lần liên tiếp — tạm khóa 30 giây");
        }

        window.setTimeout(() => {
          setPinInput("");
          setErrorFlash(false);
        }, 380);
      });
    }
  };

  const handleBackspace = () => {
    if (isLockedOut || pinInput.length === 0) return;
    haptics.tick();
    setPinInput((prev) => prev.slice(0, -1));
  };

  const handleBiometricUnlock = async () => {
    if (isLockedOut || isPasskeyAuthenticating || !canUseRealPasskeyUnlock) {
      return;
    }

    haptics.threshold();
    setIsPasskeyAuthenticating(true);
    try {
      const result = await authClient.signIn.passkey();
      if (result?.error) {
        haptics.warning();
        toast.error(translateWebAuthnError(result.error));
        return;
      }

      toast.success("Đã mở khóa");
      completeUnlock();
    } catch (error) {
      haptics.warning();
      toast.error(translateWebAuthnError(error));
    } finally {
      setIsPasskeyAuthenticating(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Màn hình khóa Tanage"
      className="tanage-safe-top tanage-safe-bottom absolute inset-0 z-80 flex flex-col bg-canvas text-text-main"
    >
      <div className="tanage-scroll-region flex min-h-0 flex-1 flex-col items-center justify-between overflow-y-auto px-5 py-6">
        <div className="flex w-full flex-col items-center text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-accent-lime/50 bg-primary text-accent-lime shadow-lg">
            <Lock className="h-5 w-5" aria-hidden="true" />
          </div>
          <h1 className="mt-3 text-base font-bold tracking-tight text-text-main">
            {clock.greeting}, {displayName}
          </h1>
          <p className="mt-1 text-[13px] text-text-muted">
            Ứng dụng đang được khóa bảo mật
          </p>
        </div>

        <div className="my-4 flex flex-col items-center">
          <m.div
            key={shakeCount}
            animate={
              shakeCount > 0
                ? { x: [0, -14, 14, -10, 10, -4, 4, 0] }
                : { x: 0 }
            }
            transition={{ duration: 0.36 }}
            className={cn(
              "flex items-center gap-3.5 rounded-2xl border px-5 py-3.5 transition-colors",
              errorFlash
                ? "border-alert-coral bg-alert-coral/15"
                : "border-border-glass bg-surface-glass",
            )}
          >
            {[0, 1, 2, 3, 4, 5].map((idx) => {
              const filled = idx < pinInput.length;
              return (
                <span
                  key={idx}
                  className={cn(
                    "h-3 w-3 rounded-full border transition-all duration-150",
                    filled
                      ? errorFlash
                        ? "scale-110 border-alert-coral bg-alert-coral"
                        : "scale-110 border-accent-lime bg-accent-lime"
                      : "border-text-muted/45 bg-transparent",
                  )}
                />
              );
            })}
          </m.div>

          {isLockedOut ? (
            <p className="tanage-tabular mt-2.5 font-mono text-[13px] font-bold text-alert-coral">
              Tạm khóa — thử lại sau {lockoutRemainingSec}s
            </p>
          ) : (
            <p className="mt-2.5 text-[13px] text-text-muted">
              Nhập mã PIN 6 số để mở khóa
            </p>
          )}
        </div>

        <div
          className="grid grid-cols-3 place-items-center"
          style={{ gap: "clamp(10px, 2.2vh, 18px)" }}
        >
          {KEYPAD_KEYS.map((key, index) => {
            if (key === "") {
              return <div key={`empty-${index}`} aria-hidden="true" />;
            }
            if (key === "del") {
              return (
                <m.button
                  key="del"
                  type="button"
                  whileTap={{ scale: 0.92 }}
                  transition={SPRING_TAP}
                  disabled={isLockedOut || pinInput.length === 0}
                  onClick={handleBackspace}
                  aria-label="Xóa một chữ số"
                  style={{
                    width: "clamp(54px, 14vw, 66px)",
                    height: "clamp(54px, 14vw, 66px)",
                  }}
                  className="tanage-chrome flex items-center justify-center rounded-full border border-border-glass bg-surface-subtle text-text-muted disabled:opacity-35"
                >
                  <Delete className="h-5 w-5" />
                </m.button>
              );
            }

            return (
              <m.button
                key={key}
                type="button"
                whileTap={{ scale: 0.92 }}
                transition={SPRING_TAP}
                disabled={isLockedOut}
                onClick={() => handleDigitPress(key)}
                style={{
                  width: "clamp(54px, 14vw, 66px)",
                  height: "clamp(54px, 14vw, 66px)",
                }}
                className="tanage-chrome tanage-tabular flex items-center justify-center rounded-full border border-border-glass bg-surface-glass font-mono text-xl font-bold text-text-main active:border-accent-lime active:bg-accent-lime active:text-accent-lime-foreground disabled:opacity-35"
              >
                {key}
              </m.button>
            );
          })}
        </div>

        <div className="mt-4 w-full max-w-[300px]">
          {canUseRealPasskeyUnlock && (
            <m.button
              type="button"
              whileTap={{ scale: 0.97 }}
              transition={SPRING_TAP}
              disabled={isLockedOut || isPasskeyAuthenticating}
              onClick={() => void handleBiometricUnlock()}
              className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-sm font-bold text-accent-lime-foreground shadow-md disabled:opacity-45"
            >
              {isPasskeyAuthenticating ? (
                <ShieldCheck className="h-4 w-4 animate-pulse" />
              ) : (
                <Fingerprint className="h-4 w-4" />
              )}
              <span>
                {isPasskeyAuthenticating
                  ? "Đang xác thực..."
                  : "Mở khóa bằng Face ID / Vân tay"}
              </span>
            </m.button>
          )}
        </div>
      </div>
    </div>
  );
}
