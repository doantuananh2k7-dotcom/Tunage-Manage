import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { AnimatePresence, m } from "motion/react";
import {
  BellRing,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Download,
  FileDown,
  FileUp,
  HardDrive,
  KeyRound,
  Laptop,
  Lock,
  Moon,
  Palette,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Smartphone,
  Sun,
  Trash2,
  UserRound,
  Vibrate,
} from "lucide-react";
import { toast } from "sonner";
import { grantFilePickerGrace } from "@/auth/appLock";
import { updateLocalOwnerDisplayName } from "@/auth/cryptoVault";
import { useAuthSession } from "@/auth/session-coordinator";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import { clearVaultToBlankSlate } from "@/db/seed";
import { AccountSecuritySection } from "@/features/auth-ui/account-security-section";
import { useOptionalAppLock } from "@/features/auth-ui/AppLockGuard";
import { SecuritySettingsSheet } from "@/features/auth-ui/SecuritySettingsSheet";
import { NotificationSettingsPanel } from "@/features/push-ui/notification-settings-panel";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { usePushClientState } from "@/push/push-manager-client";
import { usePWALifecycle } from "@/pwa/PWALifecycleProvider";
import { useTheme } from "@/pwa/theme";
import type { ThemePreference } from "@/pwa/theme";
import { tanageQueryClient } from "@/queries/query-client";
import { useSyncTelemetry } from "@/queries/use-sync-telemetry";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import {
  useNotificationCenterStore,
  type NotificationTargetLink,
} from "@/stores/notification-center-store";
import type { SettingsSectionId } from "@/stores/ui-shell-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import {
  retryQuarantinedOp,
  rollbackQuarantinedOp,
} from "@/sync/hono-rpc-adapter";
import {
  exportVaultBackupFile,
  restoreVaultBackupFile,
} from "@/sync/vault-backup";

export interface PWASettingsDrawerProps {
  readonly open: boolean;
  readonly initialSection?: SettingsSectionId | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenIOSGuide: () => void;
  readonly onNavigateNotification?: (target: NotificationTargetLink) => void;
}

const THEME_OPTIONS: readonly {
  readonly id: ThemePreference;
  readonly label: string;
  readonly Icon: typeof Moon;
}[] = [
  { id: "dark", label: "Tối", Icon: Moon },
  { id: "light", label: "Sáng", Icon: Sun },
  { id: "system", label: "Tự động", Icon: Laptop },
] as const;

const SECTION_TITLES: Record<SettingsSectionId, string> = {
  profile: "Cá nhân & Bảo mật",
  appearance: "Giao diện & Phản hồi",
  notifications: "Thông báo & Nhắc lịch",
  sync: "Lưu trữ & Đồng bộ",
  backup: "Sao lưu & Dữ liệu",
  app: "Ứng dụng trên máy",
};

interface IOSSettingsRowProps {
  readonly icon: React.ReactNode;
  readonly iconBgClass: string;
  readonly label: string;
  readonly value?: string;
  readonly valueTone?: "muted" | "accent" | "coral";
  readonly onClick: () => void;
}

function IOSSettingsRow({
  icon,
  iconBgClass,
  label,
  value,
  valueTone = "muted",
  onClick,
}: IOSSettingsRowProps) {
  return (
    <button
      type="button"
      onClick={() => {
        haptics.tick();
        onClick();
      }}
      className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-surface-subtle/80"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-xl",
            iconBgClass,
          )}
        >
          {icon}
        </span>
        <span className="truncate text-[15px] font-semibold text-text-main">
          {label}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {value && (
          <span
            className={cn(
              "max-w-[110px] truncate text-[13px] font-medium",
              valueTone === "coral"
                ? "font-bold text-alert-coral"
                : valueTone === "accent"
                  ? "font-bold text-primary dark:text-accent-lime"
                  : "text-text-muted",
            )}
          >
            {value}
          </span>
        )}
        <ChevronRight
          className="h-4 w-4 text-text-muted/65"
          aria-hidden="true"
        />
      </div>
    </button>
  );
}

function getDisplayInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "T";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function PWASettingsDrawer({
  open,
  initialSection = null,
  onOpenChange,
  onOpenIOSGuide,
  onNavigateNotification,
}: PWASettingsDrawerProps) {
  const overlayId = useId();
  const { registerOverlay, unregisterOverlay, isKeyboardOpen } = useShellPortal();
  const { preference, setPreference } = useTheme();
  const syncTelemetry = useSyncTelemetry();
  const authSession = useAuthSession();
  const appLock = useOptionalAppLock();
  const pushState = usePushClientState();
  const localNotifEnabled = useNotificationCenterStore(
    (s) => s.localPreferences.enabled,
  );

  const displayName = useDeviceSettingsStore((s) => s.displayName);
  const setDisplayName = useDeviceSettingsStore((s) => s.setDisplayName);
  const hapticsEnabled = useDeviceSettingsStore((s) => s.hapticsEnabled);
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const customPinEnabled = useDeviceSettingsStore((s) => s.customPinEnabled);
  const setHapticsEnabled = useDeviceSettingsStore((s) => s.setHapticsEnabled);
  const setSyncTransportMode = useDeviceSettingsStore(
    (s) => s.setSyncTransportMode,
  );
  const setLocked = useDeviceSettingsStore((s) => s.setLocked);
  const updatePinCodeAsync = useDeviceSettingsStore(
    (s) => s.updatePinCodeAsync,
  );
  const disableCustomPin = useDeviceSettingsStore((s) => s.disableCustomPin);

  const {
    env,
    needRefresh,
    isCheckingUpdate,
    applyUpdate,
    checkForUpdateNow,
    canPromptNativeInstall,
    promptNativeInstall,
  } = usePWALifecycle();

  const [activeSection, setActiveSection] = useState<SettingsSectionId | null>(
    null,
  );
  const [nameDraft, setNameDraft] = useState(displayName);
  const [pinSectionOpen, setPinSectionOpen] = useState(false);
  const [newPinDraft, setNewPinDraft] = useState("");
  const [confirmBlank, setConfirmBlank] = useState(false);
  const [isDataBusy, setIsDataBusy] = useState(false);
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isRestoringBackup, setIsRestoringBackup] = useState(false);
  const [busyQuarantineSeq, setBusyQuarantineSeq] = useState<number | null>(
    null,
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      registerOverlay(overlayId);
      setNameDraft(displayName);
      setConfirmBlank(false);
      setPinSectionOpen(false);
      setActiveSection(initialSection ?? null);
      return () => {
        unregisterOverlay(overlayId);
      };
    }
    unregisterOverlay(overlayId);
    return undefined;
  }, [displayName, initialSection, open, overlayId, registerOverlay, unregisterOverlay]);

  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0 });
    dismissVirtualKeyboard();
  }, [activeSection]);

  const handleCloseAll = useCallback(() => {
    dismissVirtualKeyboard();
    setActiveSection(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const handleBackAction = useCallback(() => {
    haptics.tick();
    dismissVirtualKeyboard();
    if (activeSection !== null) {
      setActiveSection(null);
      return;
    }
    onOpenChange(false);
  }, [activeSection, onOpenChange]);

  useOverlayBackBridge(open, handleBackAction);

  const handleSaveName = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleaned = nameDraft.trim() || "Bạn";
    setDisplayName(cleaned);
    updateLocalOwnerDisplayName(cleaned);
    appLock?.updateSessionDisplayName(cleaned);
    setNameDraft(cleaned);
    dismissVirtualKeyboard();
    haptics.success();
    toast.success("Đã cập nhật tên hiển thị");
  };

  const handleSavePin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(newPinDraft)) {
      haptics.warning();
      toast.error("Mã PIN phải gồm đúng 6 chữ số");
      return;
    }
    const ok = await updatePinCodeAsync(newPinDraft);
    if (ok) {
      haptics.success();
      dismissVirtualKeyboard();
      setNewPinDraft("");
      setPinSectionOpen(false);
      toast.success("Đã bật khóa màn hình bằng mã PIN");
    }
  };

  const handleDisablePin = async () => {
    await disableCustomPin();
    haptics.tick();
    setPinSectionOpen(false);
    toast.info("Đã tắt khóa màn hình PIN");
  };

  const handleLockNow = () => {
    if (!customPinEnabled) return;
    haptics.threshold();
    handleCloseAll();
    setLocked(true);
  };

  const handleExportBackup = async () => {
    if (isExportingBackup) return;
    setIsExportingBackup(true);
    haptics.tick();
    try {
      const res = await exportVaultBackupFile();
      if (res.method === "cancelled") {
        toast.info("Đã hủy xuất bản sao lưu");
      } else {
        haptics.success();
        toast.success(`Đã xuất ${res.recordCount} mục (${res.fileName})`);
      }
    } catch (error) {
      haptics.warning();
      toast.error(
        error instanceof Error ? error.message : "Không thể xuất tệp sao lưu",
      );
    } finally {
      setIsExportingBackup(false);
    }
  };

  const handleRestoreFileChange = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || isRestoringBackup) return;

    setIsRestoringBackup(true);
    try {
      const res = await restoreVaultBackupFile(file);
      await tanageQueryClient.invalidateQueries();
      haptics.success();
      toast.success(`Đã khôi phục ${res.recordCount} mục từ bản sao lưu`);
    } catch (error) {
      haptics.warning();
      toast.error(
        error instanceof Error ? error.message : "Tệp sao lưu không hợp lệ",
      );
    } finally {
      setIsRestoringBackup(false);
    }
  };

  const handleClearBlank = async () => {
    if (isDataBusy) return;
    setIsDataBusy(true);
    try {
      await clearVaultToBlankSlate();
      await tanageQueryClient.invalidateQueries();
      setConfirmBlank(false);
      haptics.success();
      toast.success("Đã xóa trắng dữ liệu — sẵn sàng nhập mới");
      handleCloseAll();
    } finally {
      setIsDataBusy(false);
    }
  };

  const handleManualSync = async () => {
    haptics.tick();
    if (!syncTelemetry.isEffectiveOnline) {
      toast.error("Thiết bị đang ngoại tuyến");
      return;
    }
    const ok = await foregroundSyncEngine.syncNow();
    if (ok) {
      haptics.success();
      toast.success("Đã đồng bộ xong");
    }
  };

  const themeLabel =
    THEME_OPTIONS.find((item) => item.id === preference)?.label ?? "Tối";
  const isLiveMode = syncTransportMode === "hono_rpc";
  const isNotifActive = isLiveMode
    ? pushState.isSubscribedOnThisDevice
    : localNotifEnabled;

  return (
    <AnimatePresence>
      {open && (
        <m.div
          role="dialog"
          aria-modal="true"
          aria-label="Cài đặt Tanage"
          initial={{ y: "100%", opacity: 0.92 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: "100%", opacity: 0.92 }}
          transition={{ duration: 0.26, ease: [0.32, 0.72, 0, 1] }}
          className="tanage-fullscreen-overlay absolute z-45 flex flex-col overflow-hidden bg-canvas text-text-main"
        >
          {/* Sticky iOS-Style Top Navigation Bar */}
          <header className="tanage-safe-top tanage-chrome z-20 shrink-0 border-b border-border-glass bg-surface-solid/95 backdrop-blur-md">
            <div className="relative flex min-h-[52px] items-center justify-between px-3">
              <div className="flex items-center">
                {activeSection !== null ? (
                  <button
                    type="button"
                    onClick={handleBackAction}
                    className="inline-flex min-h-[40px] items-center gap-0.5 rounded-xl px-1.5 text-[15px] font-semibold text-primary active:opacity-70 dark:text-accent-lime"
                  >
                    <ChevronLeft className="h-5 w-5 -ml-1" aria-hidden="true" />
                    <span>Cài đặt</span>
                  </button>
                ) : (
                  <span className="w-14" aria-hidden="true" />
                )}
              </div>

              <h2 className="pointer-events-none absolute left-1/2 max-w-[56%] -translate-x-1/2 truncate text-[16px] font-extrabold tracking-tight text-text-main">
                {activeSection ? SECTION_TITLES[activeSection] : "Cài đặt"}
              </h2>

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  handleCloseAll();
                }}
                className="min-h-[40px] rounded-xl px-2.5 text-[15px] font-bold text-primary active:opacity-70 dark:text-accent-lime"
              >
                Xong
              </button>
            </div>
          </header>

          {/* Main Scrollable Viewport (Horizontal Push Transition between Root & Sub-Page) */}
          <div
            ref={scrollContainerRef}
            data-tanage-scroll="true"
            className="tanage-scroll-region relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-4 pb-12"
          >
            <AnimatePresence mode="wait" initial={false}>
              {activeSection === null ? (
                <m.div
                  key="settings-root"
                  initial={{ x: -18, opacity: 0 }}
                  animate={{ x: 0, opacity: 1 }}
                  exit={{ x: -18, opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.32, 0.72, 0, 1] }}
                  className="space-y-5"
                >
                  {/* Top Apple-ID-Style Profile Card */}
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setActiveSection("profile");
                    }}
                    className="tanage-glass-card tanage-chrome flex w-full items-center gap-3.5 rounded-3xl p-3.5 text-left transition-transform active:scale-[0.99]"
                  >
                    <div className="flex h-13 w-13 shrink-0 items-center justify-center rounded-full bg-primary text-[16px] font-extrabold text-accent-lime shadow-sm">
                      {getDisplayInitials(
                        authSession.user?.name || displayName,
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[16px] font-extrabold text-text-main">
                        {authSession.user?.name || displayName}
                      </p>
                      <p className="mt-0.5 truncate text-[12px] text-text-muted">
                        {isLiveMode && authSession.user?.email
                          ? authSession.user.email
                          : "Lưu trực tiếp trên thiết bị"}
                        {customPinEnabled ? " · Đang bật PIN" : ""}
                      </p>
                    </div>
                    <ChevronRight
                      className="h-5 w-5 shrink-0 text-text-muted/65"
                      aria-hidden="true"
                    />
                  </button>

                  {/* Group 1: Cá nhân & Trải nghiệm */}
                  <section className="space-y-1.5">
                    <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                      Cá nhân &amp; Trải nghiệm
                    </p>
                    <div className="divide-y divide-border-glass/70 overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
                      <IOSSettingsRow
                        icon={<UserRound className="h-4 w-4 text-white" />}
                        iconBgClass="bg-sky-500"
                        label="Cá nhân & Bảo mật"
                        value={customPinEnabled ? "Có PIN" : undefined}
                        valueTone={customPinEnabled ? "accent" : "muted"}
                        onClick={() => setActiveSection("profile")}
                      />
                      <IOSSettingsRow
                        icon={<Palette className="h-4 w-4 text-white" />}
                        iconBgClass="bg-indigo-500"
                        label="Giao diện & Phản hồi"
                        value={themeLabel}
                        onClick={() => setActiveSection("appearance")}
                      />
                      <IOSSettingsRow
                        icon={<BellRing className="h-4 w-4 text-white" />}
                        iconBgClass="bg-alert-coral"
                        label="Thông báo & Nhắc lịch"
                        value={isNotifActive ? "Đang bật" : "Đang tắt"}
                        valueTone={isNotifActive ? "accent" : "muted"}
                        onClick={() => setActiveSection("notifications")}
                      />
                    </div>
                  </section>

                  {/* Group 2: Dữ liệu & Ứng dụng */}
                  <section className="space-y-1.5">
                    <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                      Dữ liệu &amp; Ứng dụng
                    </p>
                    <div className="divide-y divide-border-glass/70 overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
                      <IOSSettingsRow
                        icon={<Cloud className="h-4 w-4 text-white" />}
                        iconBgClass="bg-emerald-600"
                        label="Lưu trữ & Đồng bộ"
                        value={
                          syncTelemetry.quarantinedCount > 0
                            ? `${syncTelemetry.quarantinedCount} lỗi`
                            : isLiveMode
                              ? "Máy chủ"
                              : "Trên máy"
                        }
                        valueTone={
                          syncTelemetry.quarantinedCount > 0
                            ? "coral"
                            : "muted"
                        }
                        onClick={() => setActiveSection("sync")}
                      />
                      <IOSSettingsRow
                        icon={<HardDrive className="h-4 w-4 text-white" />}
                        iconBgClass="bg-amber-500"
                        label="Sao lưu & Dữ liệu"
                        value="JSON"
                        onClick={() => setActiveSection("backup")}
                      />
                      <IOSSettingsRow
                        icon={<Smartphone className="h-4 w-4 text-white" />}
                        iconBgClass="bg-slate-600"
                        label="Ứng dụng trên máy"
                        value={
                          needRefresh
                            ? "Có bản mới"
                            : env.displayMode === "standalone"
                              ? "Đã cài"
                              : "Trình duyệt"
                        }
                        valueTone={needRefresh ? "accent" : "muted"}
                        onClick={() => setActiveSection("app")}
                      />
                    </div>
                  </section>
                </m.div>
              ) : (
                <m.div
                  key={`settings-sub-${activeSection}`}
                  initial={{ x: 24, opacity: 0 }}
                  animate={{ x: 0, opacity: 1 }}
                  exit={{ x: 24, opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.32, 0.72, 0, 1] }}
                  className="space-y-4"
                >
                  {/* SUB-PAGE 1: Cá nhân & Bảo mật */}
                  {activeSection === "profile" && (
                    <div className="space-y-4">
                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Tên hiển thị
                        </p>
                        <form
                          onSubmit={handleSaveName}
                          className="rounded-3xl border border-border-glass bg-surface-solid p-3.5"
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={nameDraft}
                              onChange={(e) => setNameDraft(e.target.value)}
                              maxLength={40}
                              placeholder="Tên hiển thị của bạn"
                              aria-label="Tên hiển thị"
                              className="min-h-[44px] min-w-0 flex-1 rounded-2xl border border-border-glass bg-canvas px-3.5 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
                            />
                            <button
                              type="submit"
                              className="tanage-chrome min-h-[44px] shrink-0 rounded-2xl bg-accent-lime px-4 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
                            >
                              Lưu
                            </button>
                          </div>
                        </form>
                      </section>

                      <SecuritySettingsSheet
                        active={open && activeSection === "profile"}
                        onCloseParent={handleCloseAll}
                      />

                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Khóa màn hình PIN (6 số)
                        </p>
                        <div className="space-y-3 rounded-3xl border border-border-glass bg-surface-solid p-3.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <p className="text-[14px] font-semibold text-text-main">
                                Mã PIN 6 chữ số
                              </p>
                              <p className="text-[12px] text-text-muted">
                                {customPinEnabled
                                  ? "Đang bật khóa màn hình riêng tư"
                                  : "Đang tắt"}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {customPinEnabled && (
                                <button
                                  type="button"
                                  onClick={handleLockNow}
                                  className="tanage-chrome inline-flex min-h-[38px] items-center gap-1 rounded-xl bg-accent-lime px-3 text-[12px] font-bold text-accent-lime-foreground active:scale-95"
                                >
                                  <Lock className="h-3.5 w-3.5" />
                                  <span>Khóa ngay</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  haptics.tick();
                                  setPinSectionOpen((v) => !v);
                                }}
                                className="tanage-chrome min-h-[38px] rounded-xl border border-border-glass bg-surface-subtle px-3 text-[12px] font-semibold text-text-main"
                              >
                                {customPinEnabled ? "Đổi / Tắt" : "Đặt PIN"}
                              </button>
                            </div>
                          </div>

                          {pinSectionOpen && (
                            <form
                              onSubmit={(e) => void handleSavePin(e)}
                              className="space-y-2.5 border-t border-border-glass/70 pt-3"
                            >
                              <div className="flex items-center gap-2">
                                <input
                                  type="password"
                                  inputMode="numeric"
                                  maxLength={6}
                                  value={newPinDraft}
                                  onChange={(e) =>
                                    setNewPinDraft(
                                      e.target.value
                                        .replace(/\D/g, "")
                                        .slice(0, 6),
                                    )
                                  }
                                  placeholder="Nhập 6 chữ số PIN mới"
                                  className="tanage-tabular min-h-[44px] min-w-0 flex-1 rounded-2xl border border-border-glass bg-canvas px-3.5 font-mono text-base tracking-widest text-text-main focus:border-accent-lime focus:outline-none"
                                />
                                <button
                                  type="submit"
                                  className="tanage-chrome inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-2xl bg-accent-lime px-3.5 text-[13px] font-bold text-accent-lime-foreground"
                                >
                                  <KeyRound className="h-4 w-4" />
                                  <span>Lưu</span>
                                </button>
                              </div>
                              {customPinEnabled && (
                                <button
                                  type="button"
                                  onClick={() => void handleDisablePin()}
                                  className="text-[12px] font-semibold text-alert-coral underline underline-offset-4"
                                >
                                  Tắt khóa mã PIN
                                </button>
                              )}
                            </form>
                          )}
                        </div>
                      </section>

                      <AccountSecuritySection
                        drawerOpen={open && activeSection === "profile"}
                        onCloseDrawer={handleCloseAll}
                      />
                    </div>
                  )}

                  {/* SUB-PAGE 2: Giao diện & Phản hồi */}
                  {activeSection === "appearance" && (
                    <div className="space-y-4">
                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Chế độ hiển thị
                        </p>
                        <div className="rounded-3xl border border-border-glass bg-surface-solid p-3.5">
                          <div className="grid grid-cols-3 gap-2">
                            {THEME_OPTIONS.map(({ id, label, Icon }) => {
                              const active = preference === id;
                              return (
                                <button
                                  key={id}
                                  type="button"
                                  onClick={() => {
                                    haptics.tick();
                                    setPreference(id);
                                  }}
                                  className={cn(
                                    "tanage-chrome flex min-h-[54px] flex-col items-center justify-center gap-1.5 rounded-2xl border text-[13px] font-bold transition-colors active:scale-95",
                                    active
                                      ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                                      : "border-border-glass bg-surface-subtle text-text-main",
                                  )}
                                >
                                  <Icon className="h-4 w-4" aria-hidden="true" />
                                  <span>{label}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </section>

                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Phản hồi chạm
                        </p>
                        <div className="overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={hapticsEnabled}
                            onClick={() => {
                              const next = !hapticsEnabled;
                              setHapticsEnabled(next);
                              if (next) haptics.tick();
                            }}
                            className="tanage-chrome flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left"
                          >
                            <div className="flex items-center gap-3">
                              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                                <Vibrate className="h-4 w-4" />
                              </span>
                              <div>
                                <p className="text-[14px] font-semibold text-text-main">
                                  Rung nhẹ khi chạm
                                </p>
                                <p className="text-[12px] text-text-muted">
                                  Phản hồi xúc giác khi bấm nút và thao tác
                                </p>
                              </div>
                            </div>
                            <span
                              aria-hidden="true"
                              className={cn(
                                "relative inline-flex h-[26px] w-[46px] shrink-0 items-center rounded-full transition-colors",
                                hapticsEnabled
                                  ? "bg-accent-lime"
                                  : "bg-text-muted/25",
                              )}
                            >
                              <span
                                className={cn(
                                  "inline-block h-[20px] w-[20px] rounded-full shadow-sm transition-transform",
                                  hapticsEnabled
                                    ? "translate-x-[23px] bg-accent-lime-foreground"
                                    : "translate-x-[3px] bg-white dark:bg-surface-solid",
                                )}
                              />
                            </span>
                          </button>
                        </div>
                      </section>
                    </div>
                  )}

                  {/* SUB-PAGE 3: Thông báo & Nhắc lịch */}
                  {activeSection === "notifications" && (
                    <NotificationSettingsPanel
                      active={open && activeSection === "notifications"}
                      onOpenIOSGuide={() => {
                        handleCloseAll();
                        onOpenIOSGuide();
                      }}
                      onOpenSyncSettings={() => setActiveSection("sync")}
                      onNavigate={
                        onNavigateNotification
                          ? (target) => {
                              handleCloseAll();
                              onNavigateNotification(target);
                            }
                          : undefined
                      }
                    />
                  )}

                  {/* SUB-PAGE 4: Lưu trữ & Đồng bộ (The sole item kept from Advanced) */}
                  {activeSection === "sync" && (
                    <div className="space-y-4">
                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Chế độ lưu trữ &amp; đồng bộ
                        </p>
                        <div className="divide-y divide-border-glass/70 overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
                          <button
                            type="button"
                            onClick={() => {
                              haptics.tick();
                              setSyncTransportMode("loopback");
                              toast.info("Đã chuyển sang lưu trực tiếp trên máy");
                            }}
                            className="tanage-chrome flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left active:bg-surface-subtle/70"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-[15px] font-semibold text-text-main">
                                Lưu trên máy
                              </p>
                              <p className="mt-0.5 text-[12px] text-text-muted">
                                Dùng ngay không cần tài khoản, dữ liệu nằm hoàn
                                toàn trên thiết bị này
                              </p>
                            </div>
                            <span
                              className={cn(
                                "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border",
                                syncTransportMode === "loopback"
                                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                                  : "border-border-glass",
                              )}
                            >
                              {syncTransportMode === "loopback" && (
                                <Check className="h-3.5 w-3.5 stroke-[3]" />
                              )}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              haptics.tick();
                              setSyncTransportMode("hono_rpc");
                              toast.info("Đã chuyển sang đồng bộ máy chủ");
                            }}
                            className="tanage-chrome flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left active:bg-surface-subtle/70"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-[15px] font-semibold text-text-main">
                                Đồng bộ máy chủ
                              </p>
                              <p className="mt-0.5 text-[12px] text-text-muted">
                                Tự đồng bộ đa thiết bị và bật thông báo đẩy kể
                                cả khi đóng ứng dụng
                              </p>
                            </div>
                            <span
                              className={cn(
                                "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border",
                                syncTransportMode === "hono_rpc"
                                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                                  : "border-border-glass",
                              )}
                            >
                              {syncTransportMode === "hono_rpc" && (
                                <Check className="h-3.5 w-3.5 stroke-[3]" />
                              )}
                            </span>
                          </button>
                        </div>
                      </section>

                      {isLiveMode && (
                        <section className="space-y-1.5">
                          <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                            Trạng thái đồng bộ
                          </p>
                          <div className="space-y-3 rounded-3xl border border-border-glass bg-surface-solid p-4">
                            <div className="flex items-center justify-between text-[13px]">
                              <span className="text-text-muted">
                                Hàng đợi đồng bộ
                              </span>
                              <span className="tanage-tabular font-mono font-bold text-text-main">
                                {syncTelemetry.totalQueuedCount} chờ
                                {syncTelemetry.quarantinedCount > 0
                                  ? ` · ${syncTelemetry.quarantinedCount} lỗi`
                                  : ""}
                              </span>
                            </div>

                            <button
                              type="button"
                              onClick={() => void handleManualSync()}
                              className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-bold text-accent-lime-foreground active:scale-98"
                            >
                              <RefreshCw className="h-4 w-4" />
                              <span>Đồng bộ ngay</span>
                            </button>
                          </div>
                        </section>
                      )}

                      {syncTelemetry.quarantinedItems.length > 0 && (
                        <section className="space-y-2 rounded-3xl border border-alert-coral/40 bg-alert-coral/10 p-3.5">
                          <div className="flex items-center gap-1.5 text-[13px] font-bold text-alert-coral">
                            <ShieldAlert className="h-4 w-4" />
                            <span>
                              {syncTelemetry.quarantinedItems.length} mục đồng
                              bộ cần xử lý
                            </span>
                          </div>
                          {syncTelemetry.quarantinedItems.map((item) => (
                            <div
                              key={item.opId}
                              className="flex items-center justify-between gap-2 rounded-2xl bg-surface-solid p-2.5 text-[12px]"
                            >
                              <span className="truncate text-text-main">
                                {item.entityTable} · {item.lastError ?? "Lỗi"}
                              </span>
                              <div className="flex shrink-0 gap-1">
                                <button
                                  type="button"
                                  disabled={busyQuarantineSeq !== null}
                                  onClick={async () => {
                                    if (item.seq === undefined) return;
                                    setBusyQuarantineSeq(item.seq);
                                    try {
                                      const res = await retryQuarantinedOp(
                                        item.seq,
                                        () =>
                                          foregroundSyncEngine.scheduleFlush(),
                                      );
                                      toast.info(res.message);
                                    } finally {
                                      setBusyQuarantineSeq(null);
                                    }
                                  }}
                                  className="rounded-lg bg-accent-lime px-2.5 py-1 text-[11px] font-bold text-accent-lime-foreground"
                                >
                                  Thử lại
                                </button>
                                <button
                                  type="button"
                                  disabled={busyQuarantineSeq !== null}
                                  onClick={async () => {
                                    if (item.seq === undefined) return;
                                    setBusyQuarantineSeq(item.seq);
                                    try {
                                      const res = await rollbackQuarantinedOp(
                                        item.seq,
                                      );
                                      toast.info(res.message);
                                    } finally {
                                      setBusyQuarantineSeq(null);
                                    }
                                  }}
                                  aria-label="Hoàn tác mục lỗi"
                                  className="rounded-lg bg-surface-subtle px-2 py-1 text-[11px] font-semibold text-alert-coral"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </section>
                      )}
                    </div>
                  )}

                  {/* SUB-PAGE 5: Sao lưu & Dữ liệu (NO Sample Data loader!) */}
                  {activeSection === "backup" && (
                    <div className="space-y-4">
                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Tệp sao lưu (.json)
                        </p>
                        <div className="divide-y divide-border-glass/70 overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
                          <button
                            type="button"
                            disabled={isExportingBackup}
                            onClick={() => void handleExportBackup()}
                            className="tanage-chrome flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-surface-subtle/70 disabled:opacity-50"
                          >
                            <div className="flex items-center gap-3">
                              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                                <FileDown className="h-4 w-4" />
                              </span>
                              <div>
                                <p className="text-[14px] font-semibold text-text-main">
                                  {isExportingBackup
                                    ? "Đang xuất bản sao lưu..."
                                    : "Xuất toàn bộ dữ liệu (JSON)"}
                                </p>
                                <p className="text-[12px] text-text-muted">
                                  Lưu tệp dự phòng lịch học, lớp dạy và chi tiêu
                                </p>
                              </div>
                            </div>
                            <ChevronRight className="h-4 w-4 text-text-muted/65" />
                          </button>

                          <button
                            type="button"
                            disabled={isRestoringBackup}
                            onClick={() => {
                              grantFilePickerGrace();
                              fileInputRef.current?.click();
                            }}
                            className="tanage-chrome flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-surface-subtle/70 disabled:opacity-50"
                          >
                            <div className="flex items-center gap-3">
                              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-500/15 text-sky-500">
                                <FileUp className="h-4 w-4" />
                              </span>
                              <div>
                                <p className="text-[14px] font-semibold text-text-main">
                                  {isRestoringBackup
                                    ? "Đang khôi phục..."
                                    : "Khôi phục từ tệp JSON"}
                                </p>
                                <p className="text-[12px] text-text-muted">
                                  Nạp lại dữ liệu từ bản sao lưu đã xuất trước
                                  đó
                                </p>
                              </div>
                            </div>
                            <ChevronRight className="h-4 w-4 text-text-muted/65" />
                          </button>
                        </div>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".json,application/json"
                          className="hidden"
                          onChange={(e) => void handleRestoreFileChange(e)}
                        />
                      </section>

                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-alert-coral uppercase">
                          Đặt lại sổ
                        </p>
                        <div className="overflow-hidden rounded-3xl border border-alert-coral/35 bg-surface-solid">
                          {!confirmBlank ? (
                            <button
                              type="button"
                              onClick={() => {
                                haptics.warning();
                                setConfirmBlank(true);
                              }}
                              className="tanage-chrome flex min-h-[54px] w-full items-center gap-3 px-4 py-3 text-left text-alert-coral active:bg-alert-coral/10"
                            >
                              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-alert-coral/15">
                                <Trash2 className="h-4 w-4" />
                              </span>
                              <div>
                                <p className="text-[14px] font-bold">
                                  Xóa trắng sổ
                                </p>
                                <p className="text-[12px] text-text-muted">
                                  Xóa sạch dữ liệu trên máy để nhập mới từ đầu
                                </p>
                              </div>
                            </button>
                          ) : (
                            <div className="space-y-3 bg-alert-coral/10 p-4">
                              <p className="text-[13px] font-semibold leading-snug text-text-main">
                                Xóa sạch toàn bộ dữ liệu trên máy để bắt đầu sổ
                                trắng? Hành động này không thể hoàn tác nếu bạn
                                chưa xuất tệp sao lưu JSON.
                              </p>
                              <div className="grid grid-cols-2 gap-2">
                                <button
                                  type="button"
                                  disabled={isDataBusy}
                                  onClick={() => setConfirmBlank(false)}
                                  className="tanage-chrome min-h-[42px] rounded-xl border border-border-glass bg-surface-solid text-[13px] font-semibold text-text-main"
                                >
                                  Hủy
                                </button>
                                <button
                                  type="button"
                                  disabled={isDataBusy}
                                  onClick={() => void handleClearBlank()}
                                  className="tanage-chrome min-h-[42px] rounded-xl bg-alert-coral text-[13px] font-bold text-white disabled:opacity-50"
                                >
                                  {isDataBusy ? "Đang xóa..." : "Xác nhận xóa"}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </section>
                    </div>
                  )}

                  {/* SUB-PAGE 6: Ứng dụng trên máy (PWA) */}
                  {activeSection === "app" && (
                    <div className="space-y-4">
                      <section className="space-y-1.5">
                        <p className="px-2 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                          Cài đặt &amp; Cập nhật
                        </p>
                        <div className="divide-y divide-border-glass/70 overflow-hidden rounded-3xl border border-border-glass bg-surface-solid">
                          <div className="flex min-h-[52px] items-center justify-between px-4 py-3">
                            <span className="text-[14px] font-semibold text-text-main">
                              Trạng thái hiển thị
                            </span>
                            <span className="text-[13px] font-medium text-text-muted">
                              {env.displayMode === "standalone"
                                ? "Đã cài trên Màn hình chính"
                                : "Đang chạy trên trình duyệt"}
                            </span>
                          </div>

                          {env.displayMode !== "standalone" &&
                            (canPromptNativeInstall || env.os === "ios") && (
                              <button
                                type="button"
                                onClick={() => {
                                  haptics.tick();
                                  if (canPromptNativeInstall) {
                                    void promptNativeInstall();
                                  } else {
                                    handleCloseAll();
                                    onOpenIOSGuide();
                                  }
                                }}
                                className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-surface-subtle/70"
                              >
                                <div className="flex items-center gap-3">
                                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground">
                                    <Download className="h-4 w-4" />
                                  </span>
                                  <span className="text-[14px] font-bold text-text-main">
                                    Cài Tanage ra Màn hình chính
                                  </span>
                                </div>
                                <ChevronRight className="h-4 w-4 text-text-muted/65" />
                              </button>
                            )}

                          {needRefresh ? (
                            <button
                              type="button"
                              onClick={() => void applyUpdate()}
                              className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-surface-subtle/70"
                            >
                              <div className="flex items-center gap-3">
                                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground">
                                  <RefreshCw className="h-4 w-4" />
                                </span>
                                <span className="text-[14px] font-bold text-primary dark:text-accent-lime">
                                  Cập nhật phiên bản mới ngay
                                </span>
                              </div>
                              <ChevronRight className="h-4 w-4 text-text-muted/65" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isCheckingUpdate}
                              onClick={() => void checkForUpdateNow(true)}
                              className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-surface-subtle/70 disabled:opacity-50"
                            >
                              <div className="flex items-center gap-3">
                                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-surface-subtle text-text-main">
                                  <RefreshCw
                                    className={cn(
                                      "h-4 w-4",
                                      isCheckingUpdate && "animate-spin",
                                    )}
                                  />
                                </span>
                                <span className="text-[14px] font-semibold text-text-main">
                                  {isCheckingUpdate
                                    ? "Đang kiểm tra cập nhật..."
                                    : "Kiểm tra cập nhật"}
                                </span>
                              </div>
                              <ChevronRight className="h-4 w-4 text-text-muted/65" />
                            </button>
                          )}
                        </div>
                      </section>
                    </div>
                  )}
                </m.div>
              )}
            </AnimatePresence>
          </div>

          {/* Compact Keyboard Dismiss Bar inside Full-Screen Settings */}
          {isKeyboardOpen && (
            <div className="tanage-chrome flex shrink-0 items-center justify-between border-t border-border-glass bg-surface-solid px-4 py-2">
              <span className="text-[12px] font-medium text-text-muted">
                Chạm &ldquo;Xong&rdquo; để ẩn bàn phím
              </span>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  dismissVirtualKeyboard();
                }}
                aria-label="Hạ bàn phím"
                className="inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-accent-lime px-3.5 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
              >
                <ChevronDown className="h-4 w-4" />
                <span>Xong</span>
              </button>
            </div>
          )}
        </m.div>
      )}
    </AnimatePresence>
  );
}
