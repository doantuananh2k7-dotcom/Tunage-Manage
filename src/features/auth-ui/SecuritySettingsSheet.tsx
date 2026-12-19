import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  Check,
  Clock,
  Grid2x2,
  KeyRound,
  Lock,
  LogOut,
  ScanFace,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { AUTO_LOCK_TIMEOUT_OPTIONS } from "@/auth/appLock";
import {
  detectBiometricHardwareLabel,
  detectCapability,
  getStoredPasskeys,
  invalidateCapabilityCache,
  registerFaceIdPasskey,
  removeStoredPasskeys,
} from "@/auth/biometricService";
import type { BiometricCapability } from "@/auth/biometricService";
import {
  changeLocalOwnerPassword,
  getLocalAccount,
  hasBackupPin,
  isValidFourDigitPin,
  removeLocalBackupPin,
  setLocalBackupPin,
} from "@/auth/cryptoVault";
import { useAppLock } from "@/features/auth-ui/AppLockGuard";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

/* ============================================================================
 * SecuritySettingsSheet — Full Local & Hardware Security Control Panel
 * - Toggle App Lock ON/OFF
 * - "Khóa màn hình ngay" (Screen Lock ONLY — preserves session & Cloud cookie)
 * - "Đăng xuất" (Full Sign Out — clears both storages, identifier & Cloud cookie)
 * - 4 Auto-Lock Timeout modes (0, 1, 5, -1)
 * - Hardware Face ID / Touch ID / Windows Hello toggle (`registerFaceIdPasskey`
 *   bound to `accountId` + `invalidateCapabilityCache()`)
 * - Direct Change Password (preserves 100% local data)
 * - Set / Change / Remove 4-digit Backup PIN (`pbkdf2_v2$...`)
 * ========================================================================== */

export interface SecuritySettingsSheetProps {
  readonly active?: boolean;
  readonly onCloseParent?: () => void;
}

export function SecuritySettingsSheet({
  active = true,
  onCloseParent,
}: SecuritySettingsSheetProps) {
  const {
    session,
    lockConfig,
    lockNow,
    signOut,
    setLockEnabled,
    setTimeoutMin,
  } = useAppLock();

  const [capability, setCapability] = useState<BiometricCapability | null>(
    null,
  );
  const [faceIdEnrolled, setFaceIdEnrolled] = useState<boolean>(
    () => getStoredPasskeys().length > 0,
  );
  const [isTogglingFaceId, setIsTogglingFaceId] = useState<boolean>(false);

  // Direct Change Password state (zero data loss)
  const [pwFormOpen, setPwFormOpen] = useState<boolean>(false);
  const [newPassword, setNewPassword] = useState<string>("");
  const [confirmNewPassword, setConfirmNewPassword] = useState<string>("");
  const [isSavingPassword, setIsSavingPassword] = useState<boolean>(false);

  // 4-Digit Backup PIN state
  const [pinEnabled, setPinEnabled] = useState<boolean>(() => hasBackupPin());
  const [pinFormOpen, setPinFormOpen] = useState<boolean>(false);
  const [pinDraft, setPinDraft] = useState<string>("");
  const [isSavingPin, setIsSavingPin] = useState<boolean>(false);

  // Sign-out confirmation
  const [confirmSignOut, setConfirmSignOut] = useState<boolean>(false);
  const [isSigningOut, setIsSigningOut] = useState<boolean>(false);

  const hardwareLabel = detectBiometricHardwareLabel();

  const refreshBiometricStatus = useCallback(async (force = false) => {
    const cap = await detectCapability({ forceRefresh: force });
    setCapability(cap);
    setFaceIdEnrolled(getStoredPasskeys().length > 0);
  }, []);

  useEffect(() => {
    if (!active) {
      setConfirmSignOut(false);
      return;
    }
    setPinEnabled(hasBackupPin());
    void refreshBiometricStatus(false);
  }, [active, refreshBiometricStatus]);

  const handleLockNow = () => {
    haptics.threshold();
    dismissVirtualKeyboard();
    onCloseParent?.();
    lockNow();
  };

  const handleSignOutConfirm = async () => {
    if (isSigningOut) return;
    setIsSigningOut(true);
    haptics.warning();
    try {
      dismissVirtualKeyboard();
      onCloseParent?.();
      await signOut();
      toast.info("Đã đăng xuất hoàn toàn khỏi thiết bị.");
    } finally {
      setIsSigningOut(false);
    }
  };

  const handleToggleFaceId = async () => {
    if (isTogglingFaceId) return;
    setIsTogglingFaceId(true);
    haptics.threshold();

    try {
      const account = getLocalAccount();
      const accountId =
        account?.accountId ?? session?.accountId ?? "owner-local";

      if (faceIdEnrolled) {
        removeStoredPasskeys(accountId);
        removeStoredPasskeys();
        invalidateCapabilityCache();
        setFaceIdEnrolled(false);
        await refreshBiometricStatus(true);
        haptics.tick();
        toast.info(`Đã tắt mở khóa bằng ${hardwareLabel}`);
        return;
      }

      const res = await registerFaceIdPasskey({
        accountId,
        userName: account?.identifier ?? session?.identifier ?? "owner@tanage.local",
        displayName: account?.displayName ?? session?.displayName ?? "Chủ sở hữu",
      });

      if (!res.ok) {
        haptics.warning();
        toast.error(res.error ?? `Không thể kích hoạt ${hardwareLabel}`);
        return;
      }

      invalidateCapabilityCache();
      setFaceIdEnrolled(true);
      await refreshBiometricStatus(true);
      haptics.success();
      toast.success(`Đã bật ${hardwareLabel} phần cứng cho Tanage!`);
    } finally {
      setIsTogglingFaceId(false);
    }
  };

  const handleSaveNewPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSavingPassword) return;

    // NEVER `.trim()` passwords!
    if (newPassword.length < 6) {
      haptics.warning();
      toast.error("Mật khẩu mới cần tối thiểu 6 ký tự.");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      haptics.warning();
      toast.error("Mật khẩu xác nhận không khớp.");
      return;
    }

    setIsSavingPassword(true);
    try {
      const res = await changeLocalOwnerPassword({
        newPassword,
        requireCurrentPassword: false,
      });
      if (!res.ok) {
        haptics.warning();
        toast.error(res.error ?? "Không thể đổi mật khẩu.");
        return;
      }

      dismissVirtualKeyboard();
      setNewPassword("");
      setConfirmNewPassword("");
      setPwFormOpen(false);
      haptics.success();
      toast.success("Đã đổi mật khẩu thành công (giữ nguyên toàn bộ dữ liệu).");
    } finally {
      setIsSavingPassword(false);
    }
  };

  const handleSaveBackupPin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSavingPin) return;

    if (!isValidFourDigitPin(pinDraft)) {
      haptics.warning();
      toast.error("Mã PIN dự phòng phải gồm đúng 4 chữ số.");
      return;
    }

    setIsSavingPin(true);
    try {
      await setLocalBackupPin(pinDraft);
      dismissVirtualKeyboard();
      setPinDraft("");
      setPinEnabled(true);
      setPinFormOpen(false);
      haptics.success();
      toast.success("Đã lưu mã PIN 4 số dự phòng chuẩn PBKDF2.");
    } finally {
      setIsSavingPin(false);
    }
  };

  const handleRemoveBackupPin = () => {
    removeLocalBackupPin();
    setPinEnabled(false);
    setPinFormOpen(false);
    setPinDraft("");
    haptics.tick();
    toast.info("Đã gỡ mã PIN 4 số dự phòng.");
  };

  return (
    <div className="space-y-4">
      {/* 1. Screen Lock Toggle + Quick Lock Now & Full Sign Out */}
      <section className="space-y-1.5">
        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
          Khóa màn hình &amp; Phiên thiết bị
        </p>
        <div className="space-y-3 rounded-3xl border border-border-glass bg-surface-solid p-3.5">
          {/* Enable/Disable Auto Screen Lock Switch */}
          <button
            type="button"
            role="switch"
            aria-checked={lockConfig.enabled}
            onClick={() => {
              const next = !lockConfig.enabled;
              setLockEnabled(next);
              haptics.tick();
              toast.info(
                next
                  ? "Đã bật tự động khóa màn hình Tanage"
                  : "Đã tắt tự động khóa màn hình (vẫn có thể Khóa ngay thủ công)",
              );
            }}
            className="tanage-chrome flex min-h-[48px] w-full items-center justify-between gap-3 text-left"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                <ShieldCheck className="h-4.5 w-4.5" />
              </span>
              <div className="min-w-0">
                <p className="text-[14px] font-semibold text-text-main">
                  Tự động khóa màn hình
                </p>
                <p className="text-[11.5px] text-text-muted">
                  Che màn mờ chống nhìn trộm &amp; khóa theo thời gian chọn
                </p>
              </div>
            </div>
            <span
              aria-hidden="true"
              className={cn(
                "relative inline-flex h-[26px] w-[46px] shrink-0 items-center rounded-full transition-colors",
                lockConfig.enabled ? "bg-accent-lime" : "bg-text-muted/25",
              )}
            >
              <span
                className={cn(
                  "inline-block h-[20px] w-[20px] rounded-full shadow-sm transition-transform",
                  lockConfig.enabled
                    ? "translate-x-[23px] bg-accent-lime-foreground"
                    : "translate-x-[3px] bg-white dark:bg-surface-solid",
                )}
              />
            </span>
          </button>

          {/* Distinct Actions: Lock Now (Screen Lock) vs Sign Out (Full Session Clear) */}
          <div className="grid grid-cols-2 gap-2 border-t border-border-glass/70 pt-3">
            <button
              type="button"
              onClick={handleLockNow}
              className="tanage-chrome inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl bg-accent-lime px-3 text-xs font-extrabold text-accent-lime-foreground shadow-sm active:scale-96"
            >
              <Lock className="h-4 w-4" aria-hidden="true" />
              <span>Khóa màn hình ngay</span>
            </button>

            <button
              type="button"
              onClick={() => {
                haptics.warning();
                setConfirmSignOut((v) => !v);
              }}
              className="tanage-chrome inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl border border-alert-coral/45 bg-alert-coral/10 px-3 text-xs font-bold text-alert-coral active:scale-96"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>Đăng xuất</span>
            </button>
          </div>

          {confirmSignOut && (
            <div className="space-y-2 rounded-2xl border border-alert-coral/55 bg-alert-coral/12 p-3">
              <p className="text-[11.5px] leading-snug font-medium text-alert-coral">
                Đăng xuất sẽ xóa phiên đăng nhập ở cả bộ nhớ phiên &amp; thiết bị,
                xóa email ghi nhớ và thu hồi cookie Cloud. (Dữ liệu cá nhân vẫn
                giữ nguyên; dùng Khóa màn hình nếu chỉ muốn tạm khóa.)
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isSigningOut}
                  onClick={() => setConfirmSignOut(false)}
                  className="tanage-chrome min-h-[38px] rounded-xl border border-border-glass bg-surface-solid text-xs font-bold text-text-main"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={isSigningOut}
                  onClick={() => void handleSignOutConfirm()}
                  className="tanage-chrome min-h-[38px] rounded-xl bg-alert-coral text-xs font-extrabold text-white disabled:opacity-50"
                >
                  {isSigningOut ? "Đang đăng xuất..." : "Xác nhận Đăng xuất"}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 2. 4 Auto-Lock Timeout Levels (0, 1, 5, -1) */}
      <section className="space-y-1.5">
        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
          Thời gian tự động khóa
        </p>
        <div className="divide-y divide-border-glass/70 overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
          {AUTO_LOCK_TIMEOUT_OPTIONS.map((opt) => {
            const selected = lockConfig.timeoutMin === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setTimeoutMin(opt.value);
                }}
                className="tanage-chrome flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-2.5 text-left active:bg-surface-subtle/75"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <Clock
                    className={cn(
                      "h-4 w-4 shrink-0",
                      selected
                        ? "text-primary dark:text-accent-lime"
                        : "text-text-muted",
                    )}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-semibold text-text-main">
                      {opt.label}
                    </p>
                    <p className="text-[11px] text-text-muted">
                      {opt.description}
                    </p>
                  </div>
                </div>
                {selected && (
                  <Check
                    className="h-4.5 w-4.5 shrink-0 text-primary dark:text-accent-lime"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>
      </section>

      {/* 3. Hardware Face ID / Touch ID / Windows Hello Switch */}
      <section className="space-y-1.5">
        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
          Sinh trắc học phần cứng (WebAuthn)
        </p>
        <div className="rounded-3xl border border-border-glass bg-surface-solid p-3.5">
          <button
            type="button"
            role="switch"
            aria-checked={faceIdEnrolled}
            disabled={isTogglingFaceId}
            onClick={() => void handleToggleFaceId()}
            className="tanage-chrome flex min-h-[48px] w-full items-center justify-between gap-3 text-left disabled:opacity-55"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-600/15 text-emerald-600 dark:bg-accent-lime/15 dark:text-accent-lime">
                <ScanFace className="h-4.5 w-4.5" />
              </span>
              <div className="min-w-0">
                <p className="text-[14px] font-semibold text-text-main">
                  Mở khóa bằng {hardwareLabel}
                </p>
                <p className="text-[11.5px] text-text-muted">
                  {faceIdEnrolled
                    ? "Đã gắn Passkey Secure Enclave trên thiết bị này"
                    : capability?.reason ??
                      "Xác thực phần cứng gốc (0 camera web, khóa sau 5 lần sai)"}
                </p>
              </div>
            </div>
            <span
              aria-hidden="true"
              className={cn(
                "relative inline-flex h-[26px] w-[46px] shrink-0 items-center rounded-full transition-colors",
                faceIdEnrolled ? "bg-accent-lime" : "bg-text-muted/25",
              )}
            >
              <span
                className={cn(
                  "inline-block h-[20px] w-[20px] rounded-full shadow-sm transition-transform",
                  faceIdEnrolled
                    ? "translate-x-[23px] bg-accent-lime-foreground"
                    : "translate-x-[3px] bg-white dark:bg-surface-solid",
                )}
              />
            </span>
          </button>
        </div>
      </section>

      {/* 4. Direct Change Password (Zero Data Loss) & Optional 4-Digit Backup PIN */}
      <section className="space-y-1.5">
        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
          Mật khẩu &amp; Mã PIN 4 số dự phòng
        </p>
        <div className="space-y-3 rounded-3xl border border-border-glass bg-surface-solid p-3.5">
          {/* Direct Change Password */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <KeyRound className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
              <div className="min-w-0">
                <p className="text-[14px] font-semibold text-text-main">
                  Đổi mật khẩu trực tiếp
                </p>
                <p className="text-[11.5px] text-text-muted">
                  Giữ nguyên 100% dữ liệu học tập &amp; dạy thêm
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setPwFormOpen((v) => !v);
              }}
              className="tanage-chrome min-h-[36px] shrink-0 rounded-xl border border-border-glass bg-surface-subtle px-3 text-xs font-semibold text-text-main"
            >
              {pwFormOpen ? "Đóng" : "Đổi mật khẩu"}
            </button>
          </div>

          {pwFormOpen && (
            <form
              onSubmit={(e) => void handleSaveNewPassword(e)}
              className="space-y-2 border-t border-border-glass/70 pt-3"
            >
              <input
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Mật khẩu mới (tối thiểu 6 ký tự)"
                className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
              <input
                type="password"
                autoComplete="new-password"
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder="Nhập lại mật khẩu mới"
                className="min-h-[44px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main focus:border-accent-lime focus:outline-none"
              />
              <button
                type="submit"
                disabled={isSavingPassword || newPassword.length < 6}
                className="tanage-chrome min-h-[42px] w-full rounded-2xl bg-accent-lime text-xs font-extrabold text-accent-lime-foreground disabled:opacity-45"
              >
                {isSavingPassword ? "Đang cập nhật..." : "Lưu mật khẩu mới"}
              </button>
            </form>
          )}

          {/* Optional 4-Digit Backup PIN */}
          <div className="border-t border-border-glass/70 pt-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <Grid2x2 className="h-4 w-4 shrink-0 text-highlight-gold" />
                <div className="min-w-0">
                  <p className="text-[14px] font-semibold text-text-main">
                    Mã PIN 4 số dự phòng
                  </p>
                  <p className="text-[11.5px] text-text-muted">
                    {pinEnabled
                      ? "Đang bật — mở khóa nhanh ở màn Login & bàn phím PIN"
                      : "Chưa cài đặt (tùy chọn)"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setPinFormOpen((v) => !v);
                }}
                className="tanage-chrome min-h-[36px] shrink-0 rounded-xl border border-border-glass bg-surface-subtle px-3 text-xs font-semibold text-text-main"
              >
                {pinEnabled ? "Đổi / Gỡ" : "Cài PIN"}
              </button>
            </div>

            {pinFormOpen && (
              <form
                onSubmit={(e) => void handleSaveBackupPin(e)}
                className="mt-3 space-y-2.5"
              >
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    value={pinDraft}
                    onChange={(e) =>
                      setPinDraft(e.target.value.replace(/\D/g, "").slice(0, 4))
                    }
                    placeholder="Nhập 4 chữ số PIN"
                    className="tanage-tabular min-h-[44px] min-w-0 flex-1 rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base tracking-[0.35em] text-text-main focus:border-accent-lime focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={isSavingPin || pinDraft.length !== 4}
                    className="tanage-chrome min-h-[44px] shrink-0 rounded-2xl bg-accent-lime px-4 text-xs font-extrabold text-accent-lime-foreground disabled:opacity-45"
                  >
                    Lưu PIN
                  </button>
                </div>

                {pinEnabled && (
                  <button
                    type="button"
                    onClick={handleRemoveBackupPin}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-alert-coral underline underline-offset-4"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Gỡ mã PIN 4 số dự phòng</span>
                  </button>
                )}
              </form>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
