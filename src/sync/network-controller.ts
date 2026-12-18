import { useSyncExternalStore } from "react";
import { onlineManager } from "@tanstack/react-query";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";

export interface NetworkStatusSnapshot {
  readonly browserOnline: boolean;
  readonly simulatedOffline: boolean;
  readonly isEffectiveOnline: boolean;
}

type OnlineTransitionReason = "browser-online" | "manual-online";
type OnlineTransitionListener = (reason: OnlineTransitionReason) => void;

function readBrowserOnline(): boolean {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine;
}

/**
 * Single source of truth for effective network availability across TanStack Query,
 * ForegroundSyncEngine, LoopbackCloudAdapter, and TopGlassHeader telemetry.
 *
 * isEffectiveOnline = browserOnline && !deviceSettings.simulatedOffline
 */
class NetworkConnectivityController {
  private snapshot: NetworkStatusSnapshot;
  private listeners = new Set<() => void>();
  private onlineTransitionListeners = new Set<OnlineTransitionListener>();
  private started = false;
  private unsubscribeDeviceSettings: (() => void) | null = null;
  private handleWindowOnline: (() => void) | null = null;
  private handleWindowOffline: (() => void) | null = null;

  constructor() {
    const browserOnline = readBrowserOnline();
    const simulatedOffline =
      useDeviceSettingsStore.getState().simulatedOffline;
    this.snapshot = {
      browserOnline,
      simulatedOffline,
      isEffectiveOnline: browserOnline && !simulatedOffline,
    };
    onlineManager.setOnline(this.snapshot.isEffectiveOnline);
  }

  start(): void {
    if (this.started || typeof window === "undefined") return;
    this.started = true;

    this.handleWindowOnline = () => {
      this.recompute(true, this.snapshot.simulatedOffline, "browser-online");
    };
    this.handleWindowOffline = () => {
      this.recompute(false, this.snapshot.simulatedOffline, null);
    };

    window.addEventListener("online", this.handleWindowOnline);
    window.addEventListener("offline", this.handleWindowOffline);

    this.unsubscribeDeviceSettings = useDeviceSettingsStore.subscribe(
      (state, prevState) => {
        if (state.simulatedOffline !== prevState.simulatedOffline) {
          this.recompute(
            readBrowserOnline(),
            state.simulatedOffline,
            !state.simulatedOffline ? "manual-online" : null,
          );
        }
      },
    );

    // Sync once on start in case localStorage hydrated after construction
    this.recompute(
      readBrowserOnline(),
      useDeviceSettingsStore.getState().simulatedOffline,
      null,
    );
  }

  stop(): void {
    if (!this.started || typeof window === "undefined") return;
    this.started = false;
    if (this.handleWindowOnline) {
      window.removeEventListener("online", this.handleWindowOnline);
      this.handleWindowOnline = null;
    }
    if (this.handleWindowOffline) {
      window.removeEventListener("offline", this.handleWindowOffline);
      this.handleWindowOffline = null;
    }
    this.unsubscribeDeviceSettings?.();
    this.unsubscribeDeviceSettings = null;
  }

  private recompute(
    browserOnline: boolean,
    simulatedOffline: boolean,
    transitionHint: OnlineTransitionReason | null,
  ): void {
    const prevEffective = this.snapshot.isEffectiveOnline;
    const nextEffective = browserOnline && !simulatedOffline;

    if (
      this.snapshot.browserOnline === browserOnline &&
      this.snapshot.simulatedOffline === simulatedOffline &&
      prevEffective === nextEffective
    ) {
      return;
    }

    this.snapshot = {
      browserOnline,
      simulatedOffline,
      isEffectiveOnline: nextEffective,
    };

    onlineManager.setOnline(nextEffective);

    for (const listener of this.listeners) {
      listener();
    }

    if (!prevEffective && nextEffective) {
      const reason: OnlineTransitionReason = transitionHint ?? "browser-online";
      for (const cb of this.onlineTransitionListeners) {
        cb(reason);
      }
    }
  }

  isEffectiveOnline(): boolean {
    const browserOnline = readBrowserOnline();
    const simulatedOffline =
      useDeviceSettingsStore.getState().simulatedOffline;
    return browserOnline && !simulatedOffline;
  }

  getSnapshot = (): NetworkStatusSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onBecomeOnline(listener: OnlineTransitionListener): () => void {
    this.onlineTransitionListeners.add(listener);
    return () => {
      this.onlineTransitionListeners.delete(listener);
    };
  }
}

export const networkController = new NetworkConnectivityController();

export function useNetworkStatus(): NetworkStatusSnapshot {
  return useSyncExternalStore(
    networkController.subscribe,
    networkController.getSnapshot,
    networkController.getSnapshot,
  );
}
