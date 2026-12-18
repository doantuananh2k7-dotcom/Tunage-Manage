import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { useRegisterSW } from "virtual:pwa-register/react";
import type {
  BeforeInstallPromptEvent,
  SwActivatedBroadcast,
} from "@/pwa/pwa-types";
import {
  detectDisplayMode,
  getPWAEnvironment,
} from "@/pwa/environment";
import type { PWAEnvironment } from "@/pwa/environment";
import { useVietnamClock } from "@/pwa/useVietnamClock";
import type { VietnamClockSnapshot } from "@/pwa/useVietnamClock";

export type ConnectivityState = "online" | "degraded_liefi" | "offline";

export type StoragePersistenceStatus =
  | "persisted"
  | "ios_standalone_isolated"
  | "standard"
  | "unsupported";

export interface StoragePersistenceInfo {
  readonly status: StoragePersistenceStatus;
  readonly label: string;
  readonly usageBytes: number | null;
  readonly quotaBytes: number | null;
}

export interface PWALifecycleContextValue {
  readonly env: PWAEnvironment;
  readonly clock: VietnamClockSnapshot;
  readonly connectivity: ConnectivityState;
  readonly isProbingConnectivity: boolean;
  readonly probeConnectivity: () => Promise<ConnectivityState>;
  readonly reportNetworkTimeout: () => void;
  readonly needRefresh: boolean;
  readonly offlineReady: boolean;
  readonly isCheckingUpdate: boolean;
  readonly applyUpdate: () => Promise<void>;
  readonly dismissUpdateToast: () => void;
  readonly checkForUpdateNow: (force?: boolean) => Promise<void>;
  readonly canPromptNativeInstall: boolean;
  readonly shouldShowInstallBanner: boolean;
  readonly shouldShowIOSInstallPrompt: boolean;
  readonly isInstallSnoozed: boolean;
  readonly promptNativeInstall: () => Promise<"accepted" | "dismissed" | "unavailable">;
  readonly snoozeInstallPrompt: () => void;
  readonly clearInstallSnooze: () => void;
  readonly storagePersistence: StoragePersistenceInfo;
  readonly requestPersistentStorage: () => Promise<void>;
  readonly buildId: string;
  readonly lastResumedAt: number | null;
  readonly lastUpdateCheckAt: number | null;
  readonly isFrozen: boolean;
}

const INSTALL_SNOOZE_KEY = "tanage:install-snooze-until";
const SW_LIFECYCLE_CHANNEL = "tanage:sw-lifecycle";
const SNOOZE_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const UPDATE_CHECK_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
const LIEFI_PROBE_TIMEOUT_MS = 4_000;

function readInstallSnoozeUntil(): number {
  if (typeof window === "undefined") {
    return 0;
  }
  try {
    const raw = window.localStorage.getItem(INSTALL_SNOOZE_KEY);
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function isSwActivatedMessage(value: unknown): value is SwActivatedBroadcast {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as {
    readonly type?: unknown;
    readonly buildId?: unknown;
  };
  return (
    candidate.type === "SW_ACTIVATED" && typeof candidate.buildId === "string"
  );
}

function isEditableInputFocused(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) {
    return false;
  }
  if (active instanceof HTMLTextAreaElement) {
    return !active.readOnly;
  }
  if (active instanceof HTMLInputElement) {
    return !active.readOnly && active.type !== "button" && active.type !== "checkbox";
  }
  return active.isContentEditable;
}

function resolveStorageLabel(
  persisted: boolean,
  env: PWAEnvironment,
  supported: boolean,
): { readonly status: StoragePersistenceStatus; readonly label: string } {
  if (!supported) {
    if (env.os === "ios" && env.displayMode === "standalone") {
      return {
        status: "ios_standalone_isolated",
        label: "Phân vùng Màn hình chính iOS (Đã cách ly khỏi Safari tab)",
      };
    }
    return {
      status: "unsupported",
      label: "Trình duyệt chưa hỗ trợ StorageManager",
    };
  }
  if (persisted) {
    return {
      status: "persisted",
      label: "Đã khóa bảo vệ bộ nhớ bền vững",
    };
  }
  if (env.os === "ios" && env.displayMode === "standalone") {
    return {
      status: "ios_standalone_isolated",
      label: "Phân vùng Màn hình chính iOS (Đã cách ly khỏi Safari tab)",
    };
  }
  return {
    status: "standard",
    label: "Lưu trữ tiêu chuẩn trình duyệt (chưa khóa bền vững)",
  };
}

const PWALifecycleContext = createContext<PWALifecycleContextValue | null>(null);

export function PWALifecycleProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const [env, setEnv] = useState<PWAEnvironment>(getPWAEnvironment);
  const { clock, refreshClock } = useVietnamClock();

  const [connectivity, setConnectivity] = useState<ConnectivityState>(() =>
    typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "online",
  );
  const [isProbingConnectivity, setIsProbingConnectivity] = useState(false);

  const [deferredInstallPrompt, setDeferredInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [installSnoozeUntil, setInstallSnoozeUntil] = useState<number>(
    readInstallSnoozeUntil,
  );

  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [lastUpdateCheckAt, setLastUpdateCheckAt] = useState<number | null>(
    null,
  );
  const [lastResumedAt, setLastResumedAt] = useState<number | null>(null);
  const [isFrozen, setIsFrozen] = useState(false);

  const [storagePersistence, setStoragePersistence] =
    useState<StoragePersistenceInfo>(() => ({
      ...resolveStorageLabel(
        false,
        getPWAEnvironment(),
        typeof navigator !== "undefined" &&
          Boolean(navigator.storage?.persisted),
      ),
      usageBytes: null,
      quotaBytes: null,
    }));

  const swRegistrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const lastUpdateCheckRef = useRef<number>(0);
  const initiatedSelfUpdateRef = useRef<boolean>(false);
  const probeAbortRef = useRef<AbortController | null>(null);

  // Single-source SW orchestration via virtual:pwa-register/react
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    offlineReady: [offlineReady],
    updateServiceWorker,
  } = useRegisterSW({
    immediate: true,
    onRegisteredSW(_swUrl, registration) {
      if (registration) {
        swRegistrationRef.current = registration;
      }
    },
    onRegisterError() {
      // Dev mode without VITE_PWA_DEV or restricted WebView contexts
    },
  });

  // Flow 1: Reactive Display Mode (standalone <-> browser)
  useEffect(() => {
    if (typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(display-mode: standalone)");
    const syncDisplayMode = () => {
      setEnv((prev) => {
        const nextMode = detectDisplayMode();
        if (prev.displayMode === nextMode) {
          return prev;
        }
        return { ...prev, displayMode: nextMode };
      });
    };
    mq.addEventListener("change", syncDisplayMode);
    return () => {
      mq.removeEventListener("change", syncDisplayMode);
    };
  }, []);

  // Flow 5A: 3-Level Connectivity & Lie-Fi HEAD Probe
  const probeConnectivity = useCallback(async (): Promise<ConnectivityState> => {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setConnectivity("offline");
      return "offline";
    }

    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setIsProbingConnectivity(true);

    const timeoutId = window.setTimeout(() => {
      controller.abort();
    }, LIEFI_PROBE_TIMEOUT_MS);

    try {
      const response = await fetch(
        `/manifest.webmanifest?_t=${Date.now()}`,
        {
          method: "HEAD",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      window.clearTimeout(timeoutId);

      if (response.status === 200) {
        setConnectivity("online");
        return "online";
      }
      setConnectivity("degraded_liefi");
      return "degraded_liefi";
    } catch {
      window.clearTimeout(timeoutId);
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        setConnectivity("offline");
        return "offline";
      }
      setConnectivity("degraded_liefi");
      return "degraded_liefi";
    } finally {
      if (probeAbortRef.current === controller) {
        probeAbortRef.current = null;
      }
      setIsProbingConnectivity(false);
    }
  }, []);

  const reportNetworkTimeout = useCallback(() => {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setConnectivity("offline");
      return;
    }
    setConnectivity("degraded_liefi");
    void probeConnectivity();
  }, [probeConnectivity]);

  useEffect(() => {
    const handleOffline = () => {
      probeAbortRef.current?.abort();
      setConnectivity("offline");
    };

    const handleOnline = () => {
      // Transition through degraded_liefi until HEAD probe returns HTTP 200
      setConnectivity("degraded_liefi");
      void probeConnectivity();
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      probeAbortRef.current?.abort();
    };
  }, [probeConnectivity]);

  // Flow 5B: Persistent Storage Audit & Auto-Lock on Standalone / AppInstalled
  const inspectAndRequestStorage = useCallback(
    async (shouldRequestPersist: boolean, currentEnv: PWAEnvironment) => {
      const hasStorage =
        typeof navigator !== "undefined" &&
        typeof navigator.storage !== "undefined";

      if (!hasStorage) {
        setStoragePersistence({
          ...resolveStorageLabel(false, currentEnv, false),
          usageBytes: null,
          quotaBytes: null,
        });
        return;
      }

      let persisted = false;
      let usageBytes: number | null = null;
      let quotaBytes: number | null = null;

      try {
        if (typeof navigator.storage.persisted === "function") {
          persisted = await navigator.storage.persisted();
        }
        if (
          !persisted &&
          shouldRequestPersist &&
          typeof navigator.storage.persist === "function"
        ) {
          persisted = await navigator.storage.persist();
        }
        if (typeof navigator.storage.estimate === "function") {
          const estimate = await navigator.storage.estimate();
          usageBytes =
            typeof estimate.usage === "number" ? estimate.usage : null;
          quotaBytes =
            typeof estimate.quota === "number" ? estimate.quota : null;
        }
      } catch {
        // Safely swallow StorageManager errors on restricted WebViews
      }

      setStoragePersistence({
        ...resolveStorageLabel(persisted, currentEnv, true),
        usageBytes,
        quotaBytes,
      });
    },
    [],
  );

  const requestPersistentStorage = useCallback(async () => {
    await inspectAndRequestStorage(true, env);
  }, [env, inspectAndRequestStorage]);

  useEffect(() => {
    const autoPersist = env.displayMode === "standalone";
    void inspectAndRequestStorage(autoPersist, env);
  }, [env, inspectAndRequestStorage]);

  // Flow 2: Cross-OS Install Orchestration (beforeinstallprompt & appinstalled)
  useEffect(() => {
    const handleBeforeInstallPrompt = (event: BeforeInstallPromptEvent) => {
      event.preventDefault();
      setDeferredInstallPrompt(event);
    };

    const handleAppInstalled = () => {
      setDeferredInstallPrompt(null);
      const updatedEnv: PWAEnvironment = {
        ...getPWAEnvironment(),
        displayMode: "standalone",
      };
      setEnv(updatedEnv);
      void inspectAndRequestStorage(true, updatedEnv);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);
    return () => {
      window.removeEventListener(
        "beforeinstallprompt",
        handleBeforeInstallPrompt,
      );
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, [inspectAndRequestStorage]);

  const snoozeInstallPrompt = useCallback(() => {
    const until = Date.now() + SNOOZE_DURATION_MS;
    setInstallSnoozeUntil(until);
    try {
      window.localStorage.setItem(INSTALL_SNOOZE_KEY, String(until));
    } catch {
      // Ignore private-mode storage error
    }
  }, []);

  const clearInstallSnooze = useCallback(() => {
    setInstallSnoozeUntil(0);
    try {
      window.localStorage.removeItem(INSTALL_SNOOZE_KEY);
    } catch {
      // Ignore storage error
    }
  }, []);

  const promptNativeInstall = useCallback(async (): Promise<
    "accepted" | "dismissed" | "unavailable"
  > => {
    if (!deferredInstallPrompt) {
      return "unavailable";
    }
    try {
      await deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      setDeferredInstallPrompt(null);
      if (choice.outcome === "dismissed") {
        snoozeInstallPrompt();
      }
      return choice.outcome;
    } catch {
      return "unavailable";
    }
  }, [deferredInstallPrompt, snoozeInstallPrompt]);

  // Flow 3 & 4: Throttled Background Update Check (15-min cooldown)
  const checkForUpdateNow = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastUpdateCheckRef.current < UPDATE_CHECK_COOLDOWN_MS) {
      return;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      return;
    }
    const registration =
      swRegistrationRef.current ??
      (typeof navigator !== "undefined" && "serviceWorker" in navigator
        ? (await navigator.serviceWorker.getRegistration()) ?? null
        : null);

    if (!registration) {
      return;
    }
    swRegistrationRef.current = registration;
    lastUpdateCheckRef.current = now;
    setLastUpdateCheckAt(now);
    setIsCheckingUpdate(true);
    try {
      await registration.update();
    } catch {
      // Ignore transient offline/update network failure
    } finally {
      setIsCheckingUpdate(false);
    }
  }, []);

  // Flow 3: Visibility / Freeze / Resume / bfcache (pageshow) Lifecycle
  useEffect(() => {
    const handleWakeup = () => {
      setIsFrozen(false);
      setLastResumedAt(Date.now());
      refreshClock();
      void checkForUpdateNow(false);

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        setConnectivity("offline");
      } else {
        setConnectivity((prev) => {
          if (prev !== "online") {
            void probeConnectivity();
          }
          return prev;
        });
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        handleWakeup();
      }
    };

    const handleFreeze = () => {
      setIsFrozen(true);
    };

    const handleResume = () => {
      handleWakeup();
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        handleWakeup();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener("freeze", handleFreeze);
    document.addEventListener("resume", handleResume);
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener("freeze", handleFreeze);
      document.removeEventListener("resume", handleResume);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [checkForUpdateNow, probeConnectivity, refreshClock]);

  // Flow 4: BroadcastChannel safe refresh for sibling background tabs (no duplicate controllerchange!)
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") {
      return;
    }
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(SW_LIFECYCLE_CHANNEL);
      channel.onmessage = (event: MessageEvent<unknown>) => {
        if (!isSwActivatedMessage(event.data)) {
          return;
        }
        if (initiatedSelfUpdateRef.current) {
          return;
        }
        if (event.data.buildId === __TANAGE_BUILD_ID__) {
          return;
        }
        // Only reload sibling tab safely if hidden OR no editable input is focused
        if (
          document.visibilityState === "hidden" ||
          !isEditableInputFocused()
        ) {
          window.location.reload();
        }
      };
    } catch {
      // Ignore BroadcastChannel issues in isolated WebViews
    }
    return () => {
      channel?.close();
    };
  }, []);

  const applyUpdate = useCallback(async () => {
    initiatedSelfUpdateRef.current = true;
    await updateServiceWorker(true);
  }, [updateServiceWorker]);

  const dismissUpdateToast = useCallback(() => {
    setNeedRefresh(false);
  }, [setNeedRefresh]);

  const isInstallSnoozed = installSnoozeUntil > Date.now();
  const canPromptNativeInstall =
    env.displayMode === "browser" &&
    !env.isInAppBrowser &&
    deferredInstallPrompt !== null;

  const shouldShowInstallBanner =
    canPromptNativeInstall && !isInstallSnoozed;

  const shouldShowIOSInstallPrompt =
    env.displayMode === "browser" &&
    !env.isInAppBrowser &&
    env.os === "ios" &&
    !isInstallSnoozed;

  const value = useMemo<PWALifecycleContextValue>(
    () => ({
      env,
      clock,
      connectivity,
      isProbingConnectivity,
      probeConnectivity,
      reportNetworkTimeout,
      needRefresh,
      offlineReady,
      isCheckingUpdate,
      applyUpdate,
      dismissUpdateToast,
      checkForUpdateNow,
      canPromptNativeInstall,
      shouldShowInstallBanner,
      shouldShowIOSInstallPrompt,
      isInstallSnoozed,
      promptNativeInstall,
      snoozeInstallPrompt,
      clearInstallSnooze,
      storagePersistence,
      requestPersistentStorage,
      buildId: __TANAGE_BUILD_ID__,
      lastResumedAt,
      lastUpdateCheckAt,
      isFrozen,
    }),
    [
      env,
      clock,
      connectivity,
      isProbingConnectivity,
      probeConnectivity,
      reportNetworkTimeout,
      needRefresh,
      offlineReady,
      isCheckingUpdate,
      applyUpdate,
      dismissUpdateToast,
      checkForUpdateNow,
      canPromptNativeInstall,
      shouldShowInstallBanner,
      shouldShowIOSInstallPrompt,
      isInstallSnoozed,
      promptNativeInstall,
      snoozeInstallPrompt,
      clearInstallSnooze,
      storagePersistence,
      requestPersistentStorage,
      lastResumedAt,
      lastUpdateCheckAt,
      isFrozen,
    ],
  );

  return (
    <PWALifecycleContext.Provider value={value}>
      {children}
    </PWALifecycleContext.Provider>
  );
}

export function usePWALifecycle(): PWALifecycleContextValue {
  const ctx = useContext(PWALifecycleContext);
  if (ctx === null) {
    throw new Error("usePWALifecycle must be used inside PWALifecycleProvider");
  }
  return ctx;
}
