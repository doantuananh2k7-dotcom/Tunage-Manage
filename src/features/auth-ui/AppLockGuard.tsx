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
import { Shield } from "lucide-react";
import { Toaster } from "sonner";
import { useTheme } from "@/pwa/theme";
import {
  createAppLockLifecycleController,
  evaluateInitialBootLock,
  getAppLockConfig,
  lockScreenNow,
  markLiveSessionActive,
  setAppLockConfig,
  signOutFull,
  subscribeAppLockConfig,
} from "@/auth/appLock";
import type {
  AppLockConfig,
  AppLockLifecycleController,
  AuthSession,
  AutoLockTimeoutMin,
  BootLockEvaluation,
} from "@/auth/appLock";
import { LoginUI } from "@/features/auth-ui/LoginUI";
import { PostLoginWelcomeOverlay } from "@/features/auth-ui/PostLoginWelcomeOverlay";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";

/* ============================================================================
 * Layer 1 — Local Device Lock (`AppLockGuard` wrapping `AppShell`)
 *
 * STRICT ARCHITECTURE INVARIANTS:
 * 1. Synchronous 1-shot boot evaluation (`bootEvaluatedRef`) BEFORE first render
 *    so inner UI NEVER flashes before locking.
 * 2. Deferred mount before first unlock (`hasEverUnlockedRef`): when booted in
 *    locked state, `<AppShell />` is NOT mounted and its lazy chunk is NOT
 *    preloaded (keeping Login TTI & CPU minimal).
 * 3. 100% state preservation after first unlock: once unlocked, `<AppShell />`
 *    stays mounted across manual/auto re-locks; the lock UI overlays on top and
 *    applies `aria-hidden` + `inert` to the background tree.
 * 4. Strict separation: `lockNow()` NEVER clears `AuthSession`,
 *    `rememberedIdentifier`, or Cloud cookie; `signOut()` wipes all of them and
 *    calls `POST /api/auth/logout`.
 * 5. Privacy Veil listens strictly to `visibilitychange`, `pagehide`, `focus`,
 *    `pageshow` (NEVER `window.blur`) and honors 90s `filePickerGraceUntil`.
 * ========================================================================== */

export interface AppLockContextValue {
  readonly appUnlocked: boolean;
  readonly session: AuthSession | null;
  readonly lockConfig: AppLockConfig;
  readonly lockNow: () => void;
  readonly signOut: () => Promise<void>;
  readonly setLockEnabled: (enabled: boolean) => void;
  readonly setTimeoutMin: (timeoutMin: AutoLockTimeoutMin) => void;
  readonly grantFilePickerGrace: (durationMs?: number) => number;
  readonly updateSessionDisplayName: (displayName: string) => void;
}

const AppLockContext = createContext<AppLockContextValue | null>(null);

export function useAppLock(): AppLockContextValue {
  const ctx = useContext(AppLockContext);
  if (!ctx) {
    throw new Error("useAppLock must be used inside <AppLockGuard>");
  }
  return ctx;
}

export function useOptionalAppLock(): AppLockContextValue | null {
  return useContext(AppLockContext);
}

export interface AppLockGuardProps {
  readonly children: ReactNode;
  readonly preloadAppShell?: () => void;
}

export function AppLockGuard({
  children,
  preloadAppShell,
}: AppLockGuardProps) {
  const { resolvedTheme } = useTheme();
  // 1. Synchronous 1-shot boot evaluation BEFORE first render (zero inner UI flash)
  const bootEvaluatedRef = useRef(false);
  const bootEvalRef = useRef<BootLockEvaluation | null>(null);
  if (!bootEvaluatedRef.current) {
    bootEvaluatedRef.current = true;
    bootEvalRef.current = evaluateInitialBootLock();
  }
  const initialBoot = bootEvalRef.current!;

  // 2. Deferred mount gate before first unlock, 100% state preservation afterward
  const hasEverUnlockedRef = useRef<boolean>(!initialBoot.shouldBeLocked);

  const [appUnlocked, setAppUnlocked] = useState<boolean>(
    !initialBoot.shouldBeLocked,
  );
  const [session, setSession] = useState<AuthSession | null>(
    initialBoot.session,
  );
  const [lockConfig, setLockConfigState] = useState<AppLockConfig>(
    initialBoot.config,
  );
  const [veilActive, setVeilActive] = useState<boolean>(false);
  const [welcomeState, setWelcomeState] = useState<{
    readonly visible: boolean;
    readonly displayName: string;
  }>({ visible: false, displayName: "" });

  const appUnlockedRef = useRef(appUnlocked);
  appUnlockedRef.current = appUnlocked;

  const lockConfigRef = useRef(lockConfig);
  lockConfigRef.current = lockConfig;

  // Preload lazy AppShell chunk ONLY if session is already unlocked at boot
  const preloadedRef = useRef(false);
  useEffect(() => {
    if (appUnlocked && !preloadedRef.current) {
      preloadedRef.current = true;
      preloadAppShell?.();
    }
  }, [appUnlocked, preloadAppShell]);

  // Sync displayName from unlocked session to device settings store if set
  useEffect(() => {
    if (session?.displayName) {
      const currentName = useDeviceSettingsStore.getState().displayName;
      if (!currentName || currentName === "Bạn") {
        useDeviceSettingsStore.getState().setDisplayName(session.displayName);
      }
    }
  }, [session?.displayName]);

  // Subscribe to config changes
  useEffect(() => {
    return subscribeAppLockConfig(() => {
      setLockConfigState(getAppLockConfig());
    });
  }, []);

  // Privacy Veil & Auto-Lock Lifecycle Controller (NEVER listens to `window.blur`)
  const lifecycleRef = useRef<AppLockLifecycleController | null>(null);
  if (lifecycleRef.current === null) {
    lifecycleRef.current = createAppLockLifecycleController({
      isUnlocked: () => appUnlockedRef.current,
      getConfig: () => lockConfigRef.current,
      onVeilChange: (active) => setVeilActive(active),
      onLockRequired: () => {
        setAppUnlocked(false);
        setVeilActive(false);
      },
    });
  }

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return undefined;
    }
    return lifecycleRef.current!.attach(window, document);
  }, []);

  const handleUnlockSuccess = useCallback(
    (nextSession: AuthSession) => {
      markLiveSessionActive();
      hasEverUnlockedRef.current = true;
      if (!preloadedRef.current) {
        preloadedRef.current = true;
        preloadAppShell?.();
      }
      setSession(nextSession);
      setVeilActive(false);
      setAppUnlocked(true);
      setWelcomeState({
        visible: true,
        displayName: nextSession.displayName,
      });
    },
    [preloadAppShell],
  );

  // Screen Lock ONLY — preserves AuthSession, rememberedIdentifier & Cloud Cookie!
  const lockNow = useCallback(() => {
    lockScreenNow();
    setVeilActive(false);
    setWelcomeState((prev) =>
      prev.visible ? { ...prev, visible: false } : prev,
    );
    setAppUnlocked(false);
  }, []);

  // Full Sign Out — wipes sessions in both storages, rememberedIdentifier, marker & Cloud Cookie!
  const signOut = useCallback(async () => {
    await signOutFull();
    hasEverUnlockedRef.current = false;
    setSession(null);
    setVeilActive(false);
    setWelcomeState({ visible: false, displayName: "" });
    setAppUnlocked(false);
  }, []);

  const setLockEnabled = useCallback((enabled: boolean) => {
    const updated = setAppLockConfig({ enabled });
    setLockConfigState(updated);
  }, []);

  const setTimeoutMin = useCallback((timeoutMin: AutoLockTimeoutMin) => {
    const updated = setAppLockConfig({ timeoutMin });
    setLockConfigState(updated);
  }, []);

  const grantFilePickerGrace = useCallback((durationMs?: number) => {
    return lifecycleRef.current!.grantFilePickerGrace(durationMs);
  }, []);

  const updateSessionDisplayName = useCallback((displayName: string) => {
    setSession((prev) =>
      prev ? { ...prev, displayName: displayName.trim() || prev.displayName } : prev,
    );
  }, []);

  const handleFactoryResetComplete = useCallback(() => {
    hasEverUnlockedRef.current = false;
    setSession(null);
    setVeilActive(false);
    setWelcomeState({ visible: false, displayName: "" });
    setAppUnlocked(false);
  }, []);

  const handleWelcomeComplete = useCallback(() => {
    setWelcomeState((prev) =>
      prev.visible ? { ...prev, visible: false } : prev,
    );
  }, []);

  const contextValue = useMemo<AppLockContextValue>(
    () => ({
      appUnlocked,
      session,
      lockConfig,
      lockNow,
      signOut,
      setLockEnabled,
      setTimeoutMin,
      grantFilePickerGrace,
      updateSessionDisplayName,
    }),
    [
      appUnlocked,
      grantFilePickerGrace,
      lockConfig,
      lockNow,
      session,
      setLockEnabled,
      setTimeoutMin,
      signOut,
      updateSessionDisplayName,
    ],
  );

  // Defer mounting AppShell before first unlock; KEEP mounted across subsequent locks!
  const shouldMountApp = appUnlocked || hasEverUnlockedRef.current;
  const isLockedOverlayVisible = !appUnlocked;
  const isBackgroundInert = isLockedOverlayVisible || veilActive;

  return (
    <AppLockContext.Provider value={contextValue}>
      {shouldMountApp && (
        <div
          id="tanage-protected-app-root"
          aria-hidden={isBackgroundInert || undefined}
          inert={isBackgroundInert}
          className="h-full w-full"
        >
          {children}
        </div>
      )}

      {/* Lock / Login Overlay (mounted on top of preserved AppShell once ever unlocked) */}
      {isLockedOverlayVisible && (
        <div className="fixed inset-0 z-80 h-full w-full">
          <LoginUI
            isReunlockMode={hasEverUnlockedRef.current && session !== null}
            onUnlockSuccess={handleUnlockSuccess}
            onFactoryResetComplete={handleFactoryResetComplete}
          />
        </div>
      )}

      {/* Privacy Veil (App Switcher anti-shoulder-surfing screen) */}
      {veilActive && appUnlocked && (
        <div
          role="presentation"
          aria-label="Màn mờ bảo vệ riêng tư Tanage"
          className="fixed inset-0 z-85 flex flex-col items-center justify-center bg-canvas/94 backdrop-blur-2xl"
        >
          <div className="flex h-16 w-16 items-center justify-center rounded-[22px] border border-accent-lime/55 bg-primary text-accent-lime shadow-2xl">
            <Shield className="h-8 w-8" aria-hidden="true" />
          </div>
          <p className="mt-3 text-sm font-extrabold tracking-tight text-text-main">
            Tanage
          </p>
          <p className="mt-0.5 text-xs font-medium text-text-muted">
            Nội dung được bảo vệ riêng tư
          </p>
        </div>
      )}

      {/* Post-Login 60fps GPU Welcome Transition */}
      <PostLoginWelcomeOverlay
        visible={welcomeState.visible}
        displayName={welcomeState.displayName}
        onComplete={handleWelcomeComplete}
      />

      {!shouldMountApp && (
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
      )}
    </AppLockContext.Provider>
  );
}
