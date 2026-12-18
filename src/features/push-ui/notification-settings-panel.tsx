import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  Bell,
  BellOff,
  BellRing,
  CalendarHeart,
  Clock3,
  Cloud,
  Download,
  Loader2,
  MoonStar,
  RefreshCw,
  Send,
  Smartphone,
  Timer,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  pushManagerClient,
  usePushClientState,
} from "@/push/push-manager-client";
import {
  disableLocalNotifications,
  enableLocalNotifications,
  getBrowserNotificationPermission,
  sendLocalTestNotification,
} from "@/push/use-notification-center";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import {
  useNotificationCenterStore,
  type NotificationTargetLink,
} from "@/stores/notification-center-store";
import type {
  NotificationPreferences,
  PreClassLeadMinutes,
} from "../../../shared/contracts";

export interface NotificationSettingsPanelProps {
  readonly active?: boolean;
  readonly onOpenIOSGuide: () => void;
  readonly onOpenSyncSettings?: () => void;
  readonly onNavigate?: (target: NotificationTargetLink) => void;
}

const LEAD_MINUTES_OPTIONS: readonly PreClassLeadMinutes[] = [10, 15, 30];

interface IOSSwitchRowProps {
  readonly icon: React.ReactNode;
  readonly iconBgClass: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
}

function IOSSwitchRow({
  icon,
  iconBgClass,
  title,
  subtitle,
  checked,
  disabled = false,
  onToggle,
}: IOSSwitchRowProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-surface-subtle/70",
        disabled && "opacity-50",
      )}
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
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold text-text-main">
            {title}
          </p>
          {subtitle && (
            <p className="truncate text-[12px] text-text-muted">{subtitle}</p>
          )}
        </div>
      </div>

      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex h-[26px] w-[46px] shrink-0 items-center rounded-full transition-colors",
          checked ? "bg-accent-lime" : "bg-text-muted/25",
        )}
      >
        <span
          className={cn(
            "inline-block h-[20px] w-[20px] rounded-full shadow-sm transition-transform",
            checked
              ? "translate-x-[23px] bg-accent-lime-foreground"
              : "translate-x-[3px] bg-white dark:bg-surface-solid",
          )}
        />
      </span>
    </button>
  );
}

export function NotificationSettingsPanel({
  active = true,
  onOpenIOSGuide,
  onOpenSyncSettings,
  onNavigate,
}: NotificationSettingsPanelProps) {
  const pushState = usePushClientState();
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const isLiveMode = syncTransportMode === "hono_rpc";

  const localPrefs = useNotificationCenterStore((s) => s.localPreferences);
  const updateLocalPrefs = useNotificationCenterStore(
    (s) => s.updateLocalPreferences,
  );
  const appendHistory = useNotificationCenterStore((s) => s.appendHistory);

  const [isTogglingMaster, setIsTogglingMaster] = useState(false);
  const [isSavingPrefs, setIsSavingPrefs] = useState(false);
  const [isTestingBell, setIsTestingBell] = useState(false);
  const [browserPermission, setBrowserPermission] = useState(() =>
    getBrowserNotificationPermission(),
  );

  useEffect(() => {
    if (!active) return;
    setBrowserPermission(getBrowserNotificationPermission());
    if (isLiveMode) {
      void pushManagerClient.prefetchPrerequisites();
    }
  }, [active, isLiveMode]);

  const handleToggleLiveMaster = useCallback(async () => {
    haptics.threshold();
    setIsTogglingMaster(true);
    try {
      if (pushState.isSubscribedOnThisDevice) {
        const res = await pushManagerClient.disablePushOnCurrentDevice();
        toast.info(res.message);
      } else {
        const res = await pushManagerClient.enablePushOnCurrentDevice(
          pushState.preferences,
        );
        if (res.ok) {
          haptics.success();
          toast.success(res.message);
        } else {
          toast.error(res.message);
        }
      }
      setBrowserPermission(getBrowserNotificationPermission());
    } finally {
      setIsTogglingMaster(false);
    }
  }, [pushState.isSubscribedOnThisDevice, pushState.preferences]);

  const handleToggleLocalMaster = useCallback(async () => {
    haptics.threshold();
    setIsTogglingMaster(true);
    try {
      if (localPrefs.enabled) {
        disableLocalNotifications();
        toast.info("Đã tắt nhắc lịch trên thiết bị này");
      } else {
        const res = await enableLocalNotifications();
        setBrowserPermission(res.permission);
        haptics.success();
        toast.success(res.message);
      }
    } finally {
      setIsTogglingMaster(false);
    }
  }, [localPrefs.enabled]);

  const handleUpdatePrefs = useCallback(
    async (patch: Partial<NotificationPreferences>) => {
      haptics.tick();
      if (!isLiveMode) {
        updateLocalPrefs(patch);
        return;
      }

      setIsSavingPrefs(true);
      try {
        const next: NotificationPreferences = {
          ...pushState.preferences,
          ...patch,
          quietHours: {
            ...pushState.preferences.quietHours,
            ...(patch.quietHours ?? {}),
          },
        };
        const res = await pushManagerClient.updatePreferences(next);
        if (!res.ok) {
          toast.error(res.message);
        }
      } finally {
        setIsSavingPrefs(false);
      }
    },
    [isLiveMode, pushState.preferences, updateLocalPrefs],
  );

  const handleLiveTestBell = useCallback(
    async (delaySeconds: 0 | 6) => {
      if (isTestingBell) return;
      haptics.tick();
      setIsTestingBell(true);
      try {
        const res = await pushManagerClient.triggerTestBell(
          delaySeconds,
          "routine",
        );
        if (res.ok) {
          haptics.success();
          toast.success(res.message);
          appendHistory({
            title:
              delaySeconds === 6
                ? "Đã hẹn chuông thử (6 giây)"
                : "Đã gửi chuông thử máy chủ",
            body: `Đích đến: ${res.data?.activeDevicesCount ?? 1} thiết bị đang bật thông báo.`,
            category: "system",
            target: { tab: "routine" },
          });
        } else {
          toast.error(res.message);
        }
      } finally {
        setIsTestingBell(false);
      }
    },
    [appendHistory, isTestingBell],
  );

  const handleLocalTestBell = useCallback(async () => {
    if (isTestingBell) return;
    setIsTestingBell(true);
    try {
      const res = await sendLocalTestNotification(onNavigate);
      setBrowserPermission(getBrowserNotificationPermission());
      if (res.osDelivered) {
        haptics.success();
      }
    } finally {
      setIsTestingBell(false);
    }
  }, [isTestingBell, onNavigate]);

  const activePrefs = isLiveMode ? pushState.preferences : localPrefs;
  const isEnabled = isLiveMode
    ? pushState.isSubscribedOnThisDevice
    : localPrefs.enabled;
  const prefsDisabled = isLiveMode
    ? !pushState.isSubscribedOnThisDevice || isSavingPrefs || isTogglingMaster
    : !localPrefs.enabled || isTogglingMaster;

  const canEnableLivePush =
    pushState.capability === "ready" && !pushState.isPrefetching;

  return (
    <div className="space-y-4">
      {/* 1. Master Notification Control (adapts cleanly to Live vs Local mode) */}
      {isLiveMode ? (
        <section className="space-y-2.5">
          <div className="overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
            {pushState.isPrefetching && pushState.capability === "checking" ? (
              <div className="flex items-center gap-2.5 px-4 py-3.5 text-[13px] text-text-muted">
                <Loader2 className="h-4 w-4 animate-spin text-primary dark:text-accent-lime" />
                <span>Đang kiểm tra trạng thái thông báo của thiết bị...</span>
              </div>
            ) : pushState.capability === "ios_install_required" ? (
              <div className="space-y-2.5 p-3.5">
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-highlight-gold" />
                  <p className="text-[13px] leading-snug text-text-main">
                    Trên iPhone/iPad, bạn cần cài Tanage ra{" "}
                    <strong>Màn hình chính</strong> để nhận thông báo đẩy khi
                    đóng ứng dụng.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenIOSGuide}
                  className="tanage-chrome inline-flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-accent-lime px-3.5 text-[13px] font-bold text-accent-lime-foreground"
                >
                  <Download className="h-4 w-4" />
                  <span>Xem cách cài ra Màn hình chính</span>
                </button>
              </div>
            ) : pushState.capability === "permission_denied" ? (
              <div className="space-y-2.5 p-3.5">
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-alert-coral" />
                  <p className="text-[13px] leading-snug text-text-main">
                    {pushState.capabilityMessage ??
                      "Quyền thông báo đang bị chặn. Hãy mở Cài đặt trình duyệt hoặc iOS → Thông báo và cho phép Tanage."}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void pushManagerClient.prefetchPrerequisites()}
                  className="tanage-chrome inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-xl border border-border-glass bg-surface-solid px-3 text-[13px] font-semibold text-text-main"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Kiểm tra lại quyền</span>
                </button>
              </div>
            ) : pushState.capability === "sw_inactive_in_dev" ||
              pushState.capability === "unsupported" ? (
              <div className="space-y-2.5 p-3.5">
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-highlight-gold" />
                  <p className="text-[13px] leading-snug text-text-muted">
                    {pushState.capabilityMessage ??
                      "Trình duyệt này chưa sẵn sàng cho Web Push nền."}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isTestingBell}
                  onClick={() => void handleLocalTestBell()}
                  className="tanage-chrome inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-xl border border-border-glass bg-surface-solid px-3 text-[13px] font-semibold text-text-main"
                >
                  <Send className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
                  <span>Thử thông báo trong ứng dụng</span>
                </button>
              </div>
            ) : (
              <div className="p-3">
                <button
                  type="button"
                  disabled={
                    isTogglingMaster ||
                    (!pushState.isSubscribedOnThisDevice && !canEnableLivePush)
                  }
                  onClick={() => void handleToggleLiveMaster()}
                  className={cn(
                    "tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl px-4 text-[14px] font-bold transition-colors disabled:opacity-50",
                    pushState.isSubscribedOnThisDevice
                      ? "border border-border-glass bg-surface-solid text-text-main"
                      : "bg-accent-lime text-accent-lime-foreground",
                  )}
                >
                  {isTogglingMaster ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : pushState.isSubscribedOnThisDevice ? (
                    <BellOff className="h-4 w-4 text-alert-coral" />
                  ) : (
                    <BellRing className="h-4 w-4" />
                  )}
                  <span>
                    {pushState.isSubscribedOnThisDevice
                      ? "Tắt thông báo trên máy này"
                      : "Bật thông báo đẩy (kể cả khi tắt app)"}
                  </span>
                </button>
                {pushState.lastError && !pushState.isSubscribedOnThisDevice && (
                  <p className="mt-2 px-1 text-[12px] text-alert-coral">
                    {pushState.lastError}
                  </p>
                )}
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className="space-y-2.5">
          <div className="overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
            <IOSSwitchRow
              icon={<BellRing className="h-4 w-4 text-accent-lime-foreground" />}
              iconBgClass="bg-accent-lime"
              title="Nhắc lịch trên thiết bị"
              subtitle={
                !localPrefs.enabled
                  ? "Đang tắt · Bật để nhận nhắc khi đến giờ"
                  : browserPermission === "granted"
                    ? "Đang bật · Đã cấp quyền hiện thông báo máy"
                    : browserPermission === "denied"
                      ? "Đang nhắc trong app (trình duyệt đang chặn quyền)"
                      : "Đang bật nhắc trong ứng dụng"
              }
              checked={localPrefs.enabled}
              disabled={isTogglingMaster}
              onToggle={() => void handleToggleLocalMaster()}
            />

            {localPrefs.enabled && browserPermission === "default" && (
              <div className="border-t border-border-glass/70 px-3.5 py-2.5">
                <button
                  type="button"
                  onClick={async () => {
                    haptics.tick();
                    const res = await enableLocalNotifications();
                    setBrowserPermission(res.permission);
                    toast.info(res.message);
                  }}
                  className="text-[12px] font-bold text-primary underline underline-offset-4 dark:text-accent-lime"
                >
                  Cấp quyền hiển thị thông báo trình duyệt
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 2. Reminder Rules (iOS Grouped Settings List) */}
      <section className="space-y-1.5">
        <p className="px-1 text-[12px] font-bold tracking-wide text-text-muted uppercase">
          Tùy chọn nhắc lịch
        </p>

        <div className="divide-y divide-border-glass/70 overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
          {/* Pre-class lead time */}
          <div
            className={cn(
              "flex items-center justify-between gap-2 px-3.5 py-3",
              prefsDisabled && "opacity-50",
            )}
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                <Clock3 className="h-4 w-4" />
              </span>
              <span className="text-[14px] font-semibold text-text-main">
                Nhắc trước giờ
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {LEAD_MINUTES_OPTIONS.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  disabled={prefsDisabled}
                  onClick={() =>
                    void handleUpdatePrefs({ preClassLeadMinutes: mins })
                  }
                  className={cn(
                    "tanage-chrome min-h-[34px] rounded-xl px-2.5 text-[12px] font-bold transition-colors",
                    activePrefs.preClassLeadMinutes === mins
                      ? "bg-accent-lime text-accent-lime-foreground"
                      : "bg-surface-solid text-text-muted",
                  )}
                >
                  {mins}p
                </button>
              ))}
            </div>
          </div>

          <IOSSwitchRow
            icon={<Bell className="h-4 w-4 text-highlight-gold" />}
            iconBgClass="bg-highlight-gold/15"
            title="Nhắc deadline & học phí"
            subtitle="Cảnh báo bài tập sắp hạn và lớp chờ thu"
            checked={activePrefs.deadlineAndTuitionAlerts}
            disabled={prefsDisabled}
            onToggle={() =>
              void handleUpdatePrefs({
                deadlineAndTuitionAlerts: !activePrefs.deadlineAndTuitionAlerts,
              })
            }
          />

          <IOSSwitchRow
            icon={<Timer className="h-4 w-4 text-emerald-600 dark:text-emerald-300" />}
            iconBgClass="bg-emerald-500/15"
            title="Thông báo xong Pomodoro"
            subtitle="Báo ngay khi hết phiên tập trung"
            checked={activePrefs.pomodoroPushEnabled}
            disabled={prefsDisabled}
            onToggle={() =>
              void handleUpdatePrefs({
                pomodoroPushEnabled: !activePrefs.pomodoroPushEnabled,
              })
            }
          />

          {isLiveMode && (
            <IOSSwitchRow
              icon={<CalendarHeart className="h-4 w-4 text-sky-500" />}
              iconBgClass="bg-sky-500/15"
              title="Tổng kết tối Chủ nhật"
              subtitle="Báo cáo chi tiêu, học phí & tuần học mới"
              checked={activePrefs.weeklySundayDigest}
              disabled={prefsDisabled}
              onToggle={() =>
                void handleUpdatePrefs({
                  weeklySundayDigest: !activePrefs.weeklySundayDigest,
                })
              }
            />
          )}

          {/* Quiet Hours Toggle + Editable Start/End Times */}
          <div>
            <IOSSwitchRow
              icon={<MoonStar className="h-4 w-4 text-indigo-400" />}
              iconBgClass="bg-indigo-500/15"
              title="Giờ yên lặng"
              subtitle={`${activePrefs.quietHours.startHm} – ${activePrefs.quietHours.endHm} không làm phiền`}
              checked={activePrefs.quietHours.enabled}
              disabled={prefsDisabled}
              onToggle={() =>
                void handleUpdatePrefs({
                  quietHours: {
                    ...activePrefs.quietHours,
                    enabled: !activePrefs.quietHours.enabled,
                  },
                })
              }
            />
            {activePrefs.quietHours.enabled && !prefsDisabled && (
              <div className="grid grid-cols-2 gap-2 border-t border-border-glass/60 bg-canvas/45 px-3.5 py-2.5">
                <label className="space-y-1">
                  <span className="block text-[11px] font-semibold text-text-muted">
                    Bắt đầu yên lặng
                  </span>
                  <input
                    type="time"
                    value={activePrefs.quietHours.startHm}
                    onChange={(e) => {
                      if (e.target.value) {
                        void handleUpdatePrefs({
                          quietHours: {
                            ...activePrefs.quietHours,
                            startHm: e.target.value,
                          },
                        });
                      }
                    }}
                    className="tanage-tabular min-h-[40px] w-full rounded-xl border border-border-glass bg-surface-solid px-2.5 font-mono text-base font-semibold text-text-main focus:border-accent-lime focus:outline-none"
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-[11px] font-semibold text-text-muted">
                    Kết thúc yên lặng
                  </span>
                  <input
                    type="time"
                    value={activePrefs.quietHours.endHm}
                    onChange={(e) => {
                      if (e.target.value) {
                        void handleUpdatePrefs({
                          quietHours: {
                            ...activePrefs.quietHours,
                            endHm: e.target.value,
                          },
                        });
                      }
                    }}
                    className="tanage-tabular min-h-[40px] w-full rounded-xl border border-border-glass bg-surface-solid px-2.5 font-mono text-base font-semibold text-text-main focus:border-accent-lime focus:outline-none"
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3. Test Notification Controls */}
      <section className="space-y-1.5">
        <p className="px-1 text-[12px] font-bold tracking-wide text-text-muted uppercase">
          Kiểm tra chuông thông báo
        </p>
        <div className="rounded-2xl border border-border-glass bg-surface-subtle/45 p-3">
          {isLiveMode && pushState.isSubscribedOnThisDevice ? (
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isTestingBell}
                onClick={() => void handleLiveTestBell(0)}
                className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-primary px-3 text-[13px] font-bold text-primary-foreground active:scale-95 disabled:opacity-50"
              >
                {isTestingBell ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                <span>Gửi thử ngay</span>
              </button>
              <button
                type="button"
                disabled={isTestingBell}
                onClick={() => void handleLiveTestBell(6)}
                className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-border-glass bg-surface-solid px-3 text-[13px] font-semibold text-text-main active:scale-95 disabled:opacity-50"
              >
                <Timer className="h-4 w-4 text-primary dark:text-accent-lime" />
                <span>Hẹn sau 6 giây</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={isTestingBell}
              onClick={() => void handleLocalTestBell()}
              className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-border-glass bg-surface-solid px-3.5 text-[13px] font-bold text-text-main active:scale-98 disabled:opacity-50"
            >
              {isTestingBell ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4 text-primary dark:text-accent-lime" />
              )}
              <span>Gửi thông báo thử ngay</span>
            </button>
          )}
          <p className="mt-2 text-[12px] leading-snug text-text-muted">
            {isLiveMode && isEnabled
              ? "Chọn \"Hẹn sau 6 giây\" rồi khóa màn hình điện thoại để kiểm tra chuông đẩy nền."
              : "Bấm để kiểm tra chuông hiển thị trực tiếp và ghi nhận vào Trung tâm thông báo."}
          </p>
        </div>
      </section>

      {/* 4. Connected Devices (Live Mode) OR Switch-to-Server Tip (Local Mode) */}
      {isLiveMode && pushState.devices.length > 0 && (
        <section className="space-y-1.5">
          <p className="px-1 text-[12px] font-bold tracking-wide text-text-muted uppercase">
            Thiết bị đang nhận chuông ({pushState.devices.length})
          </p>
          <div className="divide-y divide-border-glass/70 overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
            {pushState.devices.map((dev) => {
              const isCurrent = dev.deviceId === pushState.currentDeviceId;
              return (
                <div
                  key={dev.deviceId}
                  className="flex items-center justify-between gap-2.5 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Smartphone className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-semibold text-text-main">
                        {dev.deviceLabel}
                        {isCurrent ? " (Máy này)" : ""}
                      </p>
                      <p className="truncate text-[11px] text-text-muted">
                        {dev.preferences.enabled ? "Đang bật" : "Đang tắt"}
                      </p>
                    </div>
                  </div>
                  <span
                    className={cn(
                      "h-2.5 w-2.5 shrink-0 rounded-full",
                      dev.preferences.enabled
                        ? "bg-accent-lime"
                        : "bg-text-muted/35",
                    )}
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}

      {!isLiveMode && (
        <div className="rounded-2xl border border-border-glass bg-surface-subtle/45 p-3.5">
          <div className="flex items-start gap-2.5">
            <Cloud className="mt-0.5 h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-[12px] leading-relaxed text-text-muted">
                Chế độ <strong className="text-text-main">Lưu trên máy</strong>{" "}
                tự nhắc lịch khi bạn đang mở Tanage. Muốn nhận thông báo đẩy ra
                màn hình khóa kể cả khi tắt hẳn app, hãy bật{" "}
                <strong className="text-text-main">Đồng bộ máy chủ</strong>.
              </p>
              {onOpenSyncSettings && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    onOpenSyncSettings();
                  }}
                  className="text-[12px] font-bold text-primary underline underline-offset-4 dark:text-accent-lime"
                >
                  Mở Cài đặt → Lưu trữ &amp; Đồng bộ
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
