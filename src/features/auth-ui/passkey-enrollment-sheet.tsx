import { useState } from "react";
import { Fingerprint, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import {
  authClient,
  detectMobilePasskeyLabel,
  translateWebAuthnError,
} from "@/auth/auth-client";
import {
  sessionCoordinator,
  useAuthSession,
} from "@/auth/session-coordinator";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { haptics } from "@/lib/haptics";

export function PasskeyEnrollmentSheet() {
  const session = useAuthSession();
  const [deviceLabel, setDeviceLabel] = useState(() =>
    detectMobilePasskeyLabel(),
  );
  const [isEnrolling, setIsEnrolling] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const open = session.passkeyPromptOpen && session.user !== null;

  const handleEnrollPasskey = async () => {
    if (!session.user || isEnrolling) return;
    setIsEnrolling(true);
    setErrorText(null);
    haptics.threshold();

    try {
      const cleanName = deviceLabel.trim() || detectMobilePasskeyLabel();
      const res = await authClient.passkey.addPasskey({
        name: cleanName,
        authenticatorAttachment: "platform",
      });

      if (res?.error) {
        haptics.warning();
        setErrorText(translateWebAuthnError(res.error));
        return;
      }

      await sessionCoordinator.recordPasskeyEnrolled(session.user.id);
      haptics.success();
      toast.success(
        `Đã gắn Face ID / Vân tay (${cleanName}) — lần sau mở Tanage trong 1 chạm!`,
      );
    } catch (error) {
      haptics.warning();
      setErrorText(translateWebAuthnError(error));
    } finally {
      setIsEnrolling(false);
    }
  };

  const handleSnooze = async () => {
    haptics.tick();
    await sessionCoordinator.snoozePasskeyPrompt();
  };

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          void handleSnooze();
        }
      }}
      title="Gắn Face ID / Vân tay cho thiết bị này"
      description="Lần sau mở Tanage chỉ cần 1 chạm sinh trắc học, không cần gõ email hay chờ OTP."
    >
      <div className="space-y-4 pb-2">
        <div className="flex items-start gap-3 rounded-2xl border border-emerald-500/35 bg-emerald-500/10 p-3.5">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-primary text-accent-lime shadow-md">
            <Fingerprint className="h-6 w-6" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1 text-xs">
            <p className="font-bold text-text-main">
              Khóa sinh trắc học Discoverable Passkey
            </p>
            <p className="mt-1 leading-relaxed text-text-muted">
              Khóa riêng tư nằm an toàn trong Secure Enclave (iPhone) hoặc
              Samsung Pass / Google Password Manager — máy chủ chỉ lưu khóa công
              khai.
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="tanage-passkey-device-name"
            className="block text-[11px] font-semibold text-text-muted"
          >
            Tên gợi nhớ cho thiết bị này
          </label>
          <input
            id="tanage-passkey-device-name"
            type="text"
            maxLength={60}
            value={deviceLabel}
            onChange={(e) => setDeviceLabel(e.target.value)}
            placeholder="Ví dụ: iPhone 15 Pro của tôi"
            className="min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
          />
        </div>

        {errorText && (
          <p className="rounded-2xl border border-alert-coral/50 bg-alert-coral/12 px-3 py-2 text-xs font-medium text-alert-coral">
            {errorText}
          </p>
        )}

        <div className="space-y-2">
          <button
            type="button"
            disabled={isEnrolling}
            onClick={() => void handleEnrollPasskey()}
            className="tanage-chrome flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-sm font-extrabold text-accent-lime-foreground shadow-md active:scale-98 disabled:opacity-50"
          >
            {isEnrolling ? (
              <ShieldCheck className="h-5 w-5 animate-pulse" />
            ) : (
              <Fingerprint className="h-5 w-5" />
            )}
            <span>
              {isEnrolling
                ? "Đang tạo Passkey trên thiết bị..."
                : "Gắn Face ID / Vân tay ngay"}
            </span>
          </button>

          <button
            type="button"
            disabled={isEnrolling}
            onClick={() => void handleSnooze()}
            className="tanage-chrome flex min-h-[44px] w-full items-center justify-center rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-semibold text-text-muted"
          >
            Để sau (tạm ẩn 7 ngày)
          </button>
        </div>
      </div>
    </MobileBottomSheet>
  );
}
