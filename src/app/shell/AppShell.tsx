import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Bell,
  BellRing,
  BookOpen,
  CalendarClock,
  CalendarDays,
  ChevronDown,
  Download,
  Fingerprint,
  GraduationCap,
  Plus,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  WifiOff,
  X,
} from "lucide-react";
import { Toaster } from "sonner";
import {
  sessionCoordinator,
  useAuthSession,
} from "@/auth/session-coordinator";
import { InAppBrowserBanner } from "@/app/shell/InAppBrowserBanner";
import { ShellErrorBoundary } from "@/app/shell/ShellErrorBoundary";
import {
  ShellPortalProvider,
  useShellPortal,
} from "@/app/shell/shell-portal-context";
import {
  TABS,
  buildTabUrl,
  parseTabFromSearch,
  safeStartViewTransition,
} from "@/app/shell/tabs";
import type { TabId } from "@/app/shell/tabs";
import { UpdateToast } from "@/app/shell/UpdateToast";
import { TanageDynamicPill } from "@/components/ui/dynamic-live-pill";
import { ManualCopyFallbackSheet } from "@/components/ui/manual-copy-fallback-sheet";
import { QuickAddGridSheet } from "@/components/ui/quick-add-grid-sheet";
import { ShimmerSkeleton } from "@/components/ui/shimmer-skeleton";
import {
  MobileSpotlightSheet,
  usePullToSearch,
} from "@/components/ui/spotlight-search-sheet";
import type {
  SpotlightSearchResult,
  SpotlightSearchSheetHandle,
} from "@/components/ui/spotlight-search-sheet";
import { BotMascot } from "@/features/chat/BotMascot";
import {
  dismissVirtualKeyboard,
  useVisualViewportKeyboard,
} from "@/hooks/use-visual-viewport-keyboard";
import {
  cn,
  shellIconButtonVariants,
  tabItemVariants,
} from "@/lib/cn";
import { formatDateKeyWithWeekdayVN, getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  clearAppBadgeSafe,
  pushManagerClient,
  usePushClientState,
} from "@/push/push-manager-client";
import {
  useLocalNotificationScheduler,
  useNotificationCenter,
} from "@/push/use-notification-center";
import { usePWALifecycle } from "@/pwa/PWALifecycleProvider";
import type { SwPushNavigateMessage } from "@/pwa/pwa-types";
import { useTheme } from "@/pwa/theme";
import { useSyncTelemetry } from "@/queries/use-sync-telemetry";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import {
  useNotificationCenterStore,
  type NotificationTargetLink,
} from "@/stores/notification-center-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type { SettingsSectionId } from "@/stores/ui-shell-store";
import type { QuickCaptureMode } from "@/types/domain";

const loadRoutineView = () =>
  import("@/features/routine/routine-view").then((m) => ({
    default: m.RoutineView,
  }));
const loadScheduleView = () =>
  import("@/features/schedule/schedule-view").then((m) => ({
    default: m.ScheduleView,
  }));
const loadAcademicsView = () =>
  import("@/features/academics/academics-view").then((m) => ({
    default: m.AcademicsView,
  }));
const loadTutoringView = () =>
  import("@/features/tutoring/tutoring-view").then((m) => ({
    default: m.TutoringView,
  }));
const loadQuickCaptureSheet = () =>
  import("@/features/capture/quick-capture-sheet").then((m) => ({
    default: m.QuickCaptureSheet,
  }));

const RoutineView = lazy(loadRoutineView);
const ScheduleView = lazy(loadScheduleView);
const AcademicsView = lazy(loadAcademicsView);
const TutoringView = lazy(loadTutoringView);

const PWASettingsDrawer = lazy(() =>
  import("@/app/shell/PWASettingsDrawer").then((m) => ({
    default: m.PWASettingsDrawer,
  })),
);
const PushNotificationDrawer = lazy(() =>
  import("@/features/push-ui/push-notification-drawer").then((m) => ({
    default: m.PushNotificationDrawer,
  })),
);
const QuickCaptureSheet = lazy(loadQuickCaptureSheet);
const IOSInstallDrawer = lazy(() =>
  import("@/app/shell/IOSInstallDrawer").then((m) => ({
    default: m.IOSInstallDrawer,
  })),
);
const TanageAuthGate = lazy(() =>
  import("@/features/auth-ui/tanage-auth-gate").then((m) => ({
    default: m.TanageAuthGate,
  })),
);
const TanageLockScreen = lazy(() =>
  import("@/features/auth-ui/tanage-lock-screen").then((m) => ({
    default: m.TanageLockScreen,
  })),
);
const PasskeyEnrollmentSheet = lazy(() =>
  import("@/features/auth-ui/passkey-enrollment-sheet").then((m) => ({
    default: m.PasskeyEnrollmentSheet,
  })),
);
const ReauthRequiredSheet = lazy(() =>
  import("@/features/auth-ui/reauth-required-sheet").then((m) => ({
    default: m.ReauthRequiredSheet,
  })),
);
const TAChatSheet = lazy(() =>
  import("@/features/chat/TAChatSheet").then((m) => ({
    default: m.TAChatSheet,
  })),
);

const LEFT_TABS = TABS.slice(0, 2);
const RIGHT_TABS = TABS.slice(2, 4);

const TAB_ICON_MAP: Record<TabId, typeof CalendarClock> = {
  routine: CalendarClock,
  schedule: CalendarDays,
  academics: BookOpen,
  tutoring: GraduationCap,
};

/**
 * Isolated Header Offline/Sync Chip: subscribes to `useSyncTelemetry()` locally
 * so IndexedDB outbox updates never re-render the entire AppShell tree.
 */
const HeaderOfflineStatusChip = memo(function HeaderOfflineStatusChip({
  onOpenSyncSettings,
}: {
  readonly onOpenSyncSettings: () => void;
}) {
  const { connectivity } = usePWALifecycle();
  const syncTelemetry = useSyncTelemetry();

  const showChip =
    connectivity !== "online" ||
    syncTelemetry.badgeTone === "error" ||
    syncTelemetry.badgeTone === "quarantined";

  if (!showChip) return null;

  const isErrorTone =
    syncTelemetry.badgeTone === "error" ||
    syncTelemetry.badgeTone === "quarantined";

  return (
    <button
      type="button"
      onClick={onOpenSyncSettings}
      aria-label="Kiểm tra trạng thái kết nối"
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold",
        isErrorTone
          ? "bg-alert-coral/15 text-alert-coral"
          : "bg-highlight-gold/15 text-highlight-gold",
      )}
    >
      <WifiOff className="h-3 w-3" aria-hidden="true" />
      <span>{isErrorTone ? "Lỗi sync" : "Offline"}</span>
    </button>
  );
});

/**
 * Isolated Header Bell Button: owns `useNotificationCenter()` + `usePushClientState()`
 * so 60s unread count refreshes never re-render AppShellInner or active views.
 */
const HeaderBellButton = memo(function HeaderBellButton({
  syncTransportMode,
  onOpen,
}: {
  readonly syncTransportMode: "hono_rpc" | "loopback";
  readonly onOpen: () => void;
}) {
  const pushState = usePushClientState();
  const { unreadCount } = useNotificationCenter(true);
  const localNotifEnabled = useNotificationCenterStore(
    (s) => s.localPreferences.enabled,
  );

  const isBellActive =
    (syncTransportMode === "hono_rpc" && pushState.isSubscribedOnThisDevice) ||
    (syncTransportMode === "loopback" && localNotifEnabled);

  return (
    <button
      type="button"
      onClick={() => {
        haptics.tick();
        onOpen();
      }}
      aria-label={
        unreadCount > 0
          ? `Thông báo và nhắc lịch (${unreadCount} chưa đọc)`
          : "Thông báo và nhắc lịch"
      }
      className={cn(
        shellIconButtonVariants({ tone: "glass" }),
        "relative min-h-[40px] min-w-[40px]",
      )}
    >
      {isBellActive ? (
        <BellRing className="h-[18px] w-[18px] text-primary dark:text-accent-lime" />
      ) : (
        <Bell className="h-[18px] w-[18px]" aria-hidden="true" />
      )}
      {unreadCount > 0 && (
        <span
          aria-hidden="true"
          className="tanage-tabular absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-alert-coral px-1 font-mono text-[10px] leading-none font-extrabold text-white ring-2 ring-canvas"
        >
          {unreadCount > 9 ? "9+" : unreadCount}
        </span>
      )}
    </button>
  );
});

/**
 * Zero-DOM Foreground Local Reminder Scheduler Host so its domain/Pomodoro
 * subscriptions never trigger AppShellInner re-renders.
 */
const LocalNotificationSchedulerHost = memo(
  function LocalNotificationSchedulerHost({
    onNavigate,
  }: {
    readonly onNavigate: (target: NotificationTargetLink) => void;
  }) {
    useLocalNotificationScheduler(onNavigate);
    return null;
  },
);

interface AppShellInnerProps {
  readonly shellRootRef: React.RefObject<HTMLDivElement | null>;
}

function AppShellInner({ shellRootRef }: AppShellInnerProps) {
  const { resolvedTheme } = useTheme();
  const {
    env,
    needRefresh,
    applyUpdate,
    dismissUpdateToast,
    shouldShowInstallBanner,
    shouldShowIOSInstallPrompt,
    promptNativeInstall,
    snoozeInstallPrompt,
  } = usePWALifecycle();

  const { isOverlayOpen, isKeyboardOpen } = useShellPortal();
  const authSession = useAuthSession();
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const effectiveGpuSaver = useDeviceSettingsStore((s) => s.gpuSaverMode);
  const isLocked = useDeviceSettingsStore((s) => s.isLocked);
  const customPinEnabled = useDeviceSettingsStore((s) => s.customPinEnabled);
  const setLocked = useDeviceSettingsStore((s) => s.setLocked);

  const quickAddGridOpen = useUIShellStore((s) => s.quickAddGridOpen);
  const setQuickAddGridOpen = useUIShellStore((s) => s.setQuickAddGridOpen);
  const quickCaptureState = useUIShellStore((s) => s.quickCaptureState);
  const openQuickCaptureStore = useUIShellStore((s) => s.openQuickCapture);
  const setQuickCaptureOpen = useUIShellStore((s) => s.setQuickCaptureOpen);
  const triggerDeepLink = useUIShellStore((s) => s.triggerDeepLink);
  const setSubTab = useUIShellStore((s) => s.setSubTab);
  const settingsOpen = useUIShellStore((s) => s.settingsDrawerOpen);
  const settingsInitialSection = useUIShellStore(
    (s) => s.settingsInitialSection,
  );
  const setSettingsOpen = useUIShellStore((s) => s.setSettingsDrawerOpen);
  const pushDrawerOpen = useUIShellStore((s) => s.pushDrawerOpen);
  const setPushDrawerOpen = useUIShellStore((s) => s.setPushDrawerOpen);
  const iosGuideOpen = useUIShellStore((s) => s.iosGuideOpen);
  const setIosGuideOpen = useUIShellStore((s) => s.setIosGuideOpen);
  const chatSheetOpen = useUIShellStore((s) => s.chatSheetOpen);
  const setChatSheetOpen = useUIShellStore((s) => s.setChatSheetOpen);
  const spotlightOpen = useUIShellStore((s) => s.spotlightOpen);
  const setSpotlightOpen = useUIShellStore((s) => s.setSpotlightOpen);
  const createClassSignal = useUIShellStore((s) => s.createClassSignal);
  const triggerCreateClassSignal = useUIShellStore(
    (s) => s.triggerCreateClassSignal,
  );

  const [activeTab, setActiveTab] = useState<TabId>(() =>
    parseTabFromSearch(window.location.search),
  );
  const [visitedTabs, setVisitedTabs] = useState<Record<TabId, boolean>>(() => {
    const initial = parseTabFromSearch(window.location.search);
    return {
      routine: initial === "routine",
      schedule: initial === "schedule",
      academics: initial === "academics",
      tutoring: initial === "tutoring",
    };
  });

  // Track first-ever open of heavy overlays so closed sheets cost 0ms on cold boot
  // while keeping exit animations smooth after they have been opened once
  const [mountedOverlays, setMountedOverlays] = useState({
    quickAdd: false,
    quickCapture: false,
    settings: false,
    pushDrawer: false,
    iosGuide: false,
    chatSheet: false,
  });

  useEffect(() => {
    setMountedOverlays((prev) => {
      const nextQuickAdd = prev.quickAdd || quickAddGridOpen;
      const nextQuickCapture = prev.quickCapture || quickCaptureState.open;
      const nextSettings = prev.settings || settingsOpen;
      const nextPushDrawer = prev.pushDrawer || pushDrawerOpen;
      const nextIosGuide = prev.iosGuide || iosGuideOpen;
      const nextChatSheet = prev.chatSheet || chatSheetOpen;
      if (
        nextQuickAdd === prev.quickAdd &&
        nextQuickCapture === prev.quickCapture &&
        nextSettings === prev.settings &&
        nextPushDrawer === prev.pushDrawer &&
        nextIosGuide === prev.iosGuide &&
        nextChatSheet === prev.chatSheet
      ) {
        return prev;
      }
      return {
        quickAdd: nextQuickAdd,
        quickCapture: nextQuickCapture,
        settings: nextSettings,
        pushDrawer: nextPushDrawer,
        iosGuide: nextIosGuide,
        chatSheet: nextChatSheet,
      };
    });
  }, [
    chatSheetOpen,
    iosGuideOpen,
    pushDrawerOpen,
    quickAddGridOpen,
    quickCaptureState.open,
    settingsOpen,
  ]);

  // Idle-preload sibling tab chunks & quick capture so first tab tap is instant
  useEffect(() => {
    const preload = () => {
      void loadRoutineView();
      void loadScheduleView();
      void loadAcademicsView();
      void loadTutoringView();
      void loadQuickCaptureSheet();
    };
    const w = window as Window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const idleId = w.requestIdleCallback(preload, { timeout: 1800 });
      return () => w.cancelIdleCallback?.(idleId);
    }
    const timerId = window.setTimeout(preload, 900);
    return () => window.clearTimeout(timerId);
  }, []);

  const mainScrollRef = useRef<HTMLElement | null>(null);
  const spotlightRef = useRef<SpotlightSearchSheetHandle | null>(null);
  const scrollTopMapRef = useRef<Record<TabId, number>>({
    routine: 0,
    schedule: 0,
    academics: 0,
    tutoring: 0,
  });

  useEffect(() => {
    const node = shellRootRef.current;
    if (!node) return;
    node.dataset.overlayOpen = isOverlayOpen ? "true" : "false";
    node.dataset.gpuSaver = effectiveGpuSaver ? "true" : "false";
  }, [effectiveGpuSaver, isOverlayOpen, shellRootRef]);

  useEffect(() => {
    if (
      syncTransportMode === "hono_rpc" &&
      authSession.status === "authenticated_live"
    ) {
      void pushManagerClient.prefetchPrerequisites();
    }
  }, [authSession.status, syncTransportMode]);

  useEffect(() => {
    const normalized = parseTabFromSearch(window.location.search);
    const params = new URLSearchParams(window.location.search);
    if (params.get("tab") !== normalized) {
      window.history.replaceState(
        window.history.state,
        "",
        buildTabUrl(normalized),
      );
    }
    setActiveTab(normalized);
    void clearAppBadgeSafe();
  }, []);

  useEffect(() => {
    const applyTabFromSearch = (rawSearch: string, syncHistory: boolean) => {
      const next = parseTabFromSearch(rawSearch);
      if (syncHistory) {
        const nextUrl = buildTabUrl(next);
        if (window.location.search !== `?tab=${next}`) {
          window.history.replaceState(window.history.state, "", nextUrl);
        }
      }
      setVisitedTabs((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
      setActiveTab((prev) => {
        if (prev === next) return prev;
        if (mainScrollRef.current) {
          scrollTopMapRef.current[prev] = mainScrollRef.current.scrollTop;
          mainScrollRef.current.scrollTop = scrollTopMapRef.current[next] ?? 0;
        }
        return next;
      });
    };

    const syncFromCurrentUrl = () => {
      applyTabFromSearch(window.location.search, false);
      void clearAppBadgeSafe();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncFromCurrentUrl();
      }
    };

    const handleSwMessage = (event: MessageEvent<unknown>) => {
      const msg = event.data as Partial<SwPushNavigateMessage> | null;
      if (!msg || msg.type !== "TANAGE_PUSH_NAVIGATE") return;
      if (typeof msg.targetPath !== "string") return;
      try {
        const parsed = new URL(msg.targetPath, window.location.origin);
        applyTabFromSearch(parsed.search, true);
      } catch {
        applyTabFromSearch(msg.targetPath, true);
      }
      void clearAppBadgeSafe();
    };

    window.addEventListener("popstate", syncFromCurrentUrl);
    window.addEventListener("pageshow", syncFromCurrentUrl);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", handleSwMessage);
    }

    if (typeof window.launchQueue?.setConsumer === "function") {
      try {
        window.launchQueue.setConsumer((launchParams) => {
          if (typeof launchParams.targetURL === "string") {
            try {
              const parsed = new URL(launchParams.targetURL);
              applyTabFromSearch(parsed.search, true);
            } catch {
              // Ignore malformed launch URL
            }
          }
          void clearAppBadgeSafe();
        });
      } catch {
        // Ignore launchQueue registration errors
      }
    }

    return () => {
      window.removeEventListener("popstate", syncFromCurrentUrl);
      window.removeEventListener("pageshow", syncFromCurrentUrl);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", handleSwMessage);
      }
    };
  }, []);

  const handleSelectTab = useCallback(
    (nextTab: TabId) => {
      if (nextTab === activeTab) {
        mainScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      haptics.tick();
      window.history.replaceState(
        window.history.state,
        "",
        buildTabUrl(nextTab),
      );

      setVisitedTabs((prev) =>
        prev[nextTab] ? prev : { ...prev, [nextTab]: true },
      );

      safeStartViewTransition({
        scrollContainer: mainScrollRef.current,
        scrollTopMap: scrollTopMapRef.current,
        fromTab: activeTab,
        toTab: nextTab,
        commitTabChange: () => setActiveTab(nextTab),
      });
    },
    [activeTab],
  );

  const handleOpenQuickCapture = useCallback(
    (mode: QuickCaptureMode) => {
      openQuickCaptureStore(mode);
    },
    [openQuickCaptureStore],
  );

  const handleTriggerSyncSpotlight = useCallback(() => {
    spotlightRef.current?.openWithSyncFocus();
  }, []);

  const effectiveLocked = isLocked && customPinEnabled;

  const { isPulling, isPullReady, pullIndicatorRef, pullHandlers } =
    usePullToSearch(
      mainScrollRef,
      handleTriggerSyncSpotlight,
      effectiveLocked || isOverlayOpen || spotlightOpen,
    );

  const handleSpotlightNavigate = useCallback(
    (result: SpotlightSearchResult) => {
      triggerDeepLink({
        tab: result.tab,
        subTab: result.subTab,
        dateKey: result.dateKey,
        dayOfWeek: result.dayOfWeek,
        entityKind: result.entityKind,
        entityId: result.entityId,
      });
      handleSelectTab(result.tab);
    },
    [handleSelectTab, triggerDeepLink],
  );

  const handleNavigateNotification = useCallback(
    (target: NotificationTargetLink) => {
      if (target.entityKind && target.entityId) {
        triggerDeepLink({
          tab: target.tab,
          subTab: target.subTab,
          dateKey: target.dateKey,
          dayOfWeek: target.dayOfWeek,
          entityKind: target.entityKind,
          entityId: target.entityId,
        });
      } else if (target.subTab) {
        setSubTab(target.tab, target.subTab);
      }
      handleSelectTab(target.tab);
    },
    [handleSelectTab, setSubTab, triggerDeepLink],
  );

  const handleRequestCreateTutoringClass = useCallback(() => {
    handleSelectTab("tutoring");
    triggerCreateClassSignal();
  }, [handleSelectTab, triggerCreateClassSignal]);

  const handleOpenScheduleTab = useCallback(
    () => handleSelectTab("schedule"),
    [handleSelectTab],
  );
  const handleOpenAcademicsTab = useCallback(
    () => handleSelectTab("academics"),
    [handleSelectTab],
  );
  const handleOpenTutoringTab = useCallback(
    () => handleSelectTab("tutoring"),
    [handleSelectTab],
  );
  const handleOpenSyncSettings = useCallback(
    () => setSettingsOpen(true, "sync"),
    [setSettingsOpen],
  );
  const handleOpenSettingsSectionFromChat = useCallback(
    (section: SettingsSectionId) => setSettingsOpen(true, section),
    [setSettingsOpen],
  );
  const handleOpenPushDrawer = useCallback(
    () => setPushDrawerOpen(true),
    [setPushDrawerOpen],
  );
  const handleOpenIosGuide = useCallback(
    () => setIosGuideOpen(true),
    [setIosGuideOpen],
  );
  const handleSettingsOpenChange = useCallback(
    (next: boolean) => setSettingsOpen(next),
    [setSettingsOpen],
  );
  const handleUnlock = useCallback(() => setLocked(false), [setLocked]);

  const activeTabDef = TABS.find((t) => t.id === activeTab) ?? TABS[0]!;
  const shortTodayLabel = formatDateKeyWithWeekdayVN(getTodayDateKeyVN());

  const isCanvasInert = effectiveLocked || isOverlayOpen;

  const showAuthGate =
    syncTransportMode === "hono_rpc" &&
    (authSession.status === "unauthenticated" ||
      (authSession.status === "booting" && authSession.user === null));

  if (showAuthGate) {
    return (
      <>
        <Suspense fallback={<ShimmerSkeleton rows={4} />}>
          <TanageAuthGate />
        </Suspense>
        <ManualCopyFallbackSheet />
        <Toaster
          theme={resolvedTheme}
          position="top-center"
          offset="calc(env(safe-area-inset-top, 0px) + 10px)"
          mobileOffset="calc(env(safe-area-inset-top, 0px) + 10px)"
          toastOptions={{
            className:
              "rounded-2xl border border-border-glass bg-surface-solid text-text-main shadow-xl",
          }}
        />
      </>
    );
  }

  return (
    <>
      <div
        id="tanage-app-canvas"
        inert={isCanvasInert}
        aria-hidden={effectiveLocked}
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
      >
        <div
          aria-hidden="true"
          className="tanage-safe-top w-full shrink-0 bg-canvas"
        />

        {/* 1. Compact 1-Row Top Header (~54px) */}
        <header className="tanage-glass-chrome tanage-chrome tanage-safe-x z-30 shrink-0 border-b border-border-glass py-2">
          <div className="flex items-center justify-between gap-2">
            {/* Left: Current Tab Title + Short Date + Conditional Offline Dot */}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-[17px] leading-tight font-extrabold tracking-tight text-text-main">
                  {activeTabDef.label}
                </h1>
                <HeaderOfflineStatusChip
                  onOpenSyncSettings={handleOpenSyncSettings}
                />
              </div>
              <p className="tanage-tabular mt-0.5 truncate text-[12px] font-medium text-text-muted">
                {shortTodayLabel}
              </p>
            </div>

            {/* Right: Active Pomodoro Chip (only when running) + 3 Clean Icons */}
            <div className="flex shrink-0 items-center gap-1.5">
              <TanageDynamicPill />

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  handleTriggerSyncSpotlight();
                }}
                aria-label="Tìm kiếm"
                className={cn(
                  shellIconButtonVariants({ tone: "glass" }),
                  "min-h-[40px] min-w-[40px]",
                )}
              >
                <Search className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>

              <HeaderBellButton
                syncTransportMode={syncTransportMode}
                onOpen={handleOpenPushDrawer}
              />

              {/* TA-Bot 3D AI Assistant Button — positioned directly left of Settings */}
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setChatSheetOpen(true);
                }}
                aria-label="Mở Trợ lý AI TA-Bot"
                className={cn(
                  shellIconButtonVariants({ tone: "glass" }),
                  "relative min-h-[44px] min-w-[44px] border-accent-lime/35 p-0 shadow-[0_0_0_1px_rgba(198,244,50,0.08)]",
                )}
              >
                <BotMascot
                  variant="header"
                  mood={chatSheetOpen ? "listening" : "idle"}
                  size={34}
                />
              </button>

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setSettingsOpen(true);
                }}
                aria-label="Cài đặt"
                className={cn(
                  shellIconButtonVariants({ tone: "glass" }),
                  "relative min-h-[40px] min-w-[40px]",
                )}
              >
                <SlidersHorizontal
                  className="h-[18px] w-[18px]"
                  aria-hidden="true"
                />
                {needRefresh && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-accent-lime ring-2 ring-canvas"
                  />
                )}
              </button>
            </div>
          </div>

          {syncTransportMode === "hono_rpc" && authSession.reauthRequired && (
            <button
              type="button"
              onClick={() => {
                haptics.threshold();
                sessionCoordinator.setReauthSheetOpen(true);
              }}
              className="tanage-chrome mt-2 flex min-h-[40px] w-full items-center justify-between gap-2 rounded-2xl border border-highlight-gold/65 bg-highlight-gold/15 px-3 py-1.5 text-left"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0 text-highlight-gold" />
                <span className="truncate text-[12px] font-bold text-text-main">
                  Phiên đăng nhập đã hết hạn
                </span>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-accent-lime px-2.5 py-1 text-[11px] font-bold text-accent-lime-foreground">
                <Fingerprint className="h-3.5 w-3.5" />
                <span>Đăng nhập lại</span>
              </span>
            </button>
          )}
        </header>

        {env.isInAppBrowser && env.inAppBrowserName && (
          <div className="shrink-0">
            <InAppBrowserBanner appName={env.inAppBrowserName} />
          </div>
        )}

        {!env.isInAppBrowser &&
          (shouldShowInstallBanner || shouldShowIOSInstallPrompt) && (
            <div className="tanage-chrome mx-4 mt-2 shrink-0 rounded-2xl border border-border-glass bg-surface-glass px-3.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (shouldShowInstallBanner) {
                      void promptNativeInstall();
                    } else {
                      setIosGuideOpen(true);
                    }
                  }}
                  className="tanage-chrome flex min-h-[38px] min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground">
                    <Download className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <p className="truncate text-[13px] font-semibold text-text-main">
                    Cài Tanage ra màn hình chính
                  </p>
                </button>
                <button
                  type="button"
                  onClick={snoozeInstallPrompt}
                  aria-label="Đóng lời nhắc cài đặt"
                  className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-text-muted"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

        {/* 2. Main Scrollable Viewport */}
        <main
          ref={mainScrollRef}
          data-main-scroll="true"
          {...pullHandlers}
          className="tanage-scroll-region tanage-safe-x relative min-h-0 flex-1 overflow-y-auto pt-3 pb-8"
        >
          <div
            ref={pullIndicatorRef}
            style={{ height: "0px" }}
            aria-hidden={!isPulling}
            className={cn(
              "flex items-center justify-center overflow-hidden",
              isPulling && "mb-2",
            )}
          >
            {isPulling && (
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-bold transition-colors",
                  isPullReady
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-solid text-text-muted",
                )}
              >
                <Search className="h-3.5 w-3.5" />
                <span>{isPullReady ? "Thả để tìm kiếm" : "Kéo để tìm..."}</span>
              </span>
            )}
          </div>

          <div className="tanage-tab-transition-surface">
            <ShellErrorBoundary resetKey={activeTab}>
              <Suspense fallback={<ShimmerSkeleton rows={4} />}>
                {visitedTabs.routine && (
                  <div
                    className={activeTab === "routine" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "routine"}
                  >
                    <RoutineView
                      onOpenQuickCapture={handleOpenQuickCapture}
                      onOpenScheduleTab={handleOpenScheduleTab}
                      onNavigateNotification={handleNavigateNotification}
                    />
                  </div>
                )}
                {visitedTabs.schedule && (
                  <div
                    className={activeTab === "schedule" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "schedule"}
                  >
                    <ScheduleView
                      onOpenAcademicsTab={handleOpenAcademicsTab}
                      onOpenTutoringTab={handleOpenTutoringTab}
                    />
                  </div>
                )}
                {visitedTabs.academics && (
                  <div
                    className={activeTab === "academics" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "academics"}
                  >
                    <AcademicsView />
                  </div>
                )}
                {visitedTabs.tutoring && (
                  <div
                    className={activeTab === "tutoring" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "tutoring"}
                  >
                    <TutoringView openCreateClassSignal={createClassSignal} />
                  </div>
                )}
              </Suspense>
            </ShellErrorBoundary>
          </div>
        </main>

        <UpdateToast
          visible={needRefresh && !isKeyboardOpen && !effectiveLocked}
          onApply={applyUpdate}
          onDismiss={dismissUpdateToast}
        />

        {/* 3. Symmetric Bottom Navigation (or Compact Keyboard Done Bar when typing in main views like GPA) */}
        {isKeyboardOpen ? (
          !isOverlayOpen && (
            <div
              style={{ bottom: "var(--kb-inset-bottom, 0px)" }}
              className="tanage-chrome absolute inset-x-0 z-40 flex items-center justify-between border-t border-border-glass bg-surface-solid/95 px-4 py-2 backdrop-blur-md"
            >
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
          )
        ) : (
          <nav
            aria-label="Điều hướng chính"
            className="tanage-glass-chrome tanage-chrome tanage-safe-bottom z-30 shrink-0 border-t border-border-glass"
          >
            <div
              role="tablist"
              aria-label="Các mục chính"
              className="tanage-safe-x flex items-center justify-between gap-1 pt-1.5 pb-2"
            >
              {LEFT_TABS.map((tab) => {
                const Icon = TAB_ICON_MAP[tab.id];
                const isSelected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-label={tab.ariaLabel}
                    onClick={() => handleSelectTab(tab.id)}
                    className={tabItemVariants({ active: isSelected })}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute top-0 h-0.5 w-7 rounded-full bg-primary dark:bg-accent-lime"
                      />
                    )}
                    <Icon className="h-[20px] w-[20px]" aria-hidden="true" />
                    <span className="truncate text-[11px]">{tab.shortLabel}</span>
                  </button>
                );
              })}

              {/* Center Quick-Add Button -> Clean 2x2 Grid Sheet */}
              <button
                type="button"
                disabled={effectiveLocked}
                onClick={() => {
                  haptics.tick();
                  setQuickAddGridOpen(true);
                }}
                aria-label="Thêm mới"
                className="tanage-chrome -mt-3 flex h-[50px] w-[50px] shrink-0 items-center justify-center rounded-2xl bg-accent-lime text-accent-lime-foreground shadow-[var(--tanage-shadow-fab)] transition-transform active:scale-92"
              >
                <Plus className="h-6 w-6 stroke-[2.5]" aria-hidden="true" />
              </button>

              {RIGHT_TABS.map((tab) => {
                const Icon = TAB_ICON_MAP[tab.id];
                const isSelected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-label={tab.ariaLabel}
                    onClick={() => handleSelectTab(tab.id)}
                    className={tabItemVariants({ active: isSelected })}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute top-0 h-0.5 w-7 rounded-full bg-primary dark:bg-accent-lime"
                      />
                    )}
                    <Icon className="h-[20px] w-[20px]" aria-hidden="true" />
                    <span className="truncate text-[11px]">{tab.shortLabel}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </div>

      <LocalNotificationSchedulerHost onNavigate={handleNavigateNotification} />

      {/* 2x2 Quick Add Grid Sheet */}
      {(mountedOverlays.quickAdd || quickAddGridOpen) && (
        <QuickAddGridSheet
          open={quickAddGridOpen}
          onOpenChange={setQuickAddGridOpen}
          onSelectMode={handleOpenQuickCapture}
        />
      )}

      <Suspense fallback={null}>
        {(mountedOverlays.quickCapture || quickCaptureState.open) && (
          <QuickCaptureSheet
            open={quickCaptureState.open}
            onOpenChange={setQuickCaptureOpen}
            initialMode={quickCaptureState.mode}
            onRequestCreateTutoringClass={handleRequestCreateTutoringClass}
          />
        )}

        {(mountedOverlays.settings || settingsOpen) && (
          <PWASettingsDrawer
            open={settingsOpen}
            initialSection={settingsInitialSection}
            onOpenChange={handleSettingsOpenChange}
            onOpenIOSGuide={handleOpenIosGuide}
            onNavigateNotification={handleNavigateNotification}
          />
        )}

        {(mountedOverlays.pushDrawer || pushDrawerOpen) && (
          <PushNotificationDrawer
            open={pushDrawerOpen}
            onOpenChange={setPushDrawerOpen}
            onOpenIOSGuide={handleOpenIosGuide}
            onOpenSyncSettings={handleOpenSyncSettings}
            onNavigateTarget={handleNavigateNotification}
          />
        )}

        {(mountedOverlays.iosGuide || iosGuideOpen) && (
          <IOSInstallDrawer
            open={iosGuideOpen}
            onOpenChange={setIosGuideOpen}
            onSnooze={snoozeInstallPrompt}
          />
        )}

        {(mountedOverlays.chatSheet || chatSheetOpen) && (
          <TAChatSheet
            open={chatSheetOpen}
            activeTab={activeTab}
            onOpenChange={setChatSheetOpen}
            onOpenSettingsSection={handleOpenSettingsSectionFromChat}
          />
        )}

        {syncTransportMode === "hono_rpc" && <PasskeyEnrollmentSheet />}
        {syncTransportMode === "hono_rpc" && <ReauthRequiredSheet />}

        {effectiveLocked && (
          <TanageLockScreen isLocked={effectiveLocked} onUnlock={handleUnlock} />
        )}
      </Suspense>

      <ManualCopyFallbackSheet />

      <MobileSpotlightSheet
        ref={spotlightRef}
        open={spotlightOpen}
        onOpenChange={setSpotlightOpen}
        onNavigateResult={handleSpotlightNavigate}
      />

      {/* Always top-center so Toast never overlaps card action buttons */}
      <Toaster
        theme={resolvedTheme}
        position="top-center"
        offset="calc(env(safe-area-inset-top, 0px) + 10px)"
        mobileOffset="calc(env(safe-area-inset-top, 0px) + 10px)"
        toastOptions={{
          className:
            "rounded-2xl border border-border-glass bg-surface-solid text-text-main shadow-xl",
          actionButtonStyle: {
            backgroundColor: "var(--tanage-accent-lime)",
            color: "var(--tanage-accent-lime-foreground)",
            fontWeight: 700,
            borderRadius: "12px",
          },
        }}
      />
    </>
  );
}

export function AppShell() {
  const shellRootRef = useRef<HTMLDivElement | null>(null);
  const { isKeyboardOpen } = useVisualViewportKeyboard();

  return (
    <div className="flex h-full w-full justify-center overflow-hidden bg-stage">
      <div
        id="tanage-shell-root"
        ref={shellRootRef}
        data-overlay-open="false"
        data-gpu-saver="false"
        data-keyboard-open={isKeyboardOpen ? "true" : "false"}
        className="relative mx-auto flex h-[100dvh] w-full min-w-0 max-w-[430px] flex-col overflow-hidden bg-canvas text-text-main"
      >
        <ShellPortalProvider
          portalContainer={shellRootRef}
          isKeyboardOpen={isKeyboardOpen}
        >
          <AppShellInner shellRootRef={shellRootRef} />
        </ShellPortalProvider>
      </div>
    </div>
  );
}
