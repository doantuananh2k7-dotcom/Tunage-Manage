import { useSyncExternalStore } from "react";
import {
  getLastServerCursor,
  getOrCreateDeviceId,
  setClockOffsetMs,
} from "@/db/tanage-db";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import { RealtimeEventSchema } from "../../shared/contracts";
import type { ActiveFocusBroadcast, RealtimeEvent } from "../../shared/contracts";

export type RealtimeConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "paused_hidden"
  | "loopback";

export interface RealtimeSnapshot {
  readonly status: RealtimeConnectionStatus;
  readonly connectedDevices: number;
  readonly serverCursor: number;
  readonly activeFocus: ActiveFocusBroadcast | null;
  readonly localDeviceId: string | null;
  readonly lastPacketAtEpochMs: number | null;
  readonly lastError: string | null;
  readonly connGen: number;
}

const HIDE_CLOSE_GRACE_MS = 4_000;
const HEARTBEAT_WATCHDOG_MS = 28_000;
const WATCHDOG_POLL_INTERVAL_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 15_000;

const SSE_EVENT_NAMES = [
  "connected",
  "heartbeat",
  "sync.cursor_advanced",
  "presence.updated",
  "auth.revoked",
] as const;

function sanitizeLiveFocus(
  focus: ActiveFocusBroadcast | null,
  nowMs = Date.now(),
): ActiveFocusBroadcast | null {
  if (!focus) return null;
  if (
    focus.status === "running" &&
    focus.endAtEpochMs !== null &&
    nowMs >= focus.endAtEpochMs
  ) {
    return null;
  }
  return focus;
}

/**
 * Mobile-Lifecycle Personal SSE Client (Section 2.6):
 * - Monotonic connection generation (`connGen++`) prevents zombie iOS WebKit sockets
 *   and drops any late frames arriving from stale EventSource instances.
 * - Combines `hiddenAtEpochMs` wall-clock diff (> 4s) + 28s heartbeat watchdog so
 *   frozen iOS timers can never strand an orphaned HTTP/1.1 connection.
 * - Cleans up unconditionally on `pagehide`, offline toggle, `destroy()`, and Vite HMR dispose.
 * - Strictly validates every inbound frame via `RealtimeEventSchema.safeParse`.
 */
class TanageRealtimeClient {
  private readonly rpcClient = createTanageRpcClient("");
  private started = false;
  private enabled = true;
  private authBlocked = false;
  private connGen = 0;
  private reconnectAttempt = 0;
  private consecutiveErrorCount = 0;
  private hiddenAtEpochMs: number | null = null;
  private lastPacketAtEpochMs = 0;
  private localDeviceId: string | null = null;
  private es: EventSource | null = null;
  private hideCloseTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private listeners = new Set<() => void>();
  private onConnectedCallbacks = new Set<() => void>();
  private onAuthRevokedCallbacks = new Set<(reason: string) => void>();
  private onStreamAuthProbeCallbacks = new Set<() => void>();

  private unsubNetwork: (() => void) | null = null;
  private unsubOnline: (() => void) | null = null;
  private handleVisibilityChange: (() => void) | null = null;
  private handlePageHide: (() => void) | null = null;
  private handlePageShow: ((event: PageTransitionEvent) => void) | null = null;

  private snapshot: RealtimeSnapshot = {
    status: "disconnected",
    connectedDevices: 0,
    serverCursor: 0,
    activeFocus: null,
    localDeviceId: null,
    lastPacketAtEpochMs: null,
    lastError: null,
    connGen: 0,
  };

  getSnapshot = (): RealtimeSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onConnected(callback: () => void): () => void {
    this.onConnectedCallbacks.add(callback);
    return () => {
      this.onConnectedCallbacks.delete(callback);
    };
  }

  onAuthRevoked(callback: (reason: string) => void): () => void {
    this.onAuthRevokedCallbacks.add(callback);
    return () => {
      this.onAuthRevokedCallbacks.delete(callback);
    };
  }

  onStreamAuthProbe(callback: () => void): () => void {
    this.onStreamAuthProbeCallbacks.add(callback);
    return () => {
      this.onStreamAuthProbeCallbacks.delete(callback);
    };
  }

  setAuthBlocked(blocked: boolean, reason: string | null = null): void {
    if (this.authBlocked === blocked && !blocked) return;
    this.authBlocked = blocked;
    if (blocked) {
      this.clearHideTimer();
      this.consecutiveErrorCount = 0;
      this.closeSocket("disconnected", reason);
      this.updateSnapshot({
        activeFocus: null,
        connectedDevices: 0,
      });
      return;
    }

    if (this.started && this.enabled && networkController.isEffectiveOnline()) {
      this.reconnectAttempt = 0;
      this.consecutiveErrorCount = 0;
      void this.openFreshConnection();
    }
  }

  resetRuntimeState(): void {
    this.clearHideTimer();
    this.consecutiveErrorCount = 0;
    this.reconnectAttempt = 0;
    this.lastPacketAtEpochMs = 0;
    this.closeSocket("disconnected", null);
    this.updateSnapshot({
      connectedDevices: 0,
      serverCursor: 0,
      activeFocus: null,
      lastPacketAtEpochMs: null,
      lastError: null,
    });
  }

  private updateSnapshot(patch: Partial<RealtimeSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearHideTimer(): void {
    if (this.hideCloseTimer !== null) {
      window.clearTimeout(this.hideCloseTimer);
      this.hideCloseTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer !== null) {
      window.clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private closeSocket(
    nextStatus: RealtimeConnectionStatus,
    lastError: string | null = null,
  ): void {
    this.connGen += 1;
    this.clearReconnectTimer();
    if (this.es) {
      try {
        this.es.close();
      } catch {
        // Ignore close errors on already-aborted sockets
      }
      this.es = null;
    }
    this.updateSnapshot({
      status: nextStatus,
      connGen: this.connGen,
      lastError,
      ...(nextStatus === "disconnected" || nextStatus === "loopback"
        ? { connectedDevices: 0 }
        : {}),
    });
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.clearHideTimer();
      this.closeSocket("loopback", null);
      this.updateSnapshot({ activeFocus: null, connectedDevices: 0 });
      return;
    }
    if (this.started && !this.authBlocked && networkController.isEffectiveOnline()) {
      this.reconnectAttempt = 0;
      void this.openFreshConnection();
    }
  }

  start(): void {
    if (this.started || typeof window === "undefined") return;
    this.started = true;

    this.handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        this.hiddenAtEpochMs = Date.now();
        this.clearReconnectTimer();
        this.clearHideTimer();
        const capturedGen = this.connGen;
        this.hideCloseTimer = window.setTimeout(() => {
          this.hideCloseTimer = null;
          if (
            capturedGen === this.connGen &&
            document.visibilityState === "hidden"
          ) {
            this.closeSocket("paused_hidden", null);
          }
        }, HIDE_CLOSE_GRACE_MS);
        return;
      }

      // Visibility restored -> visible
      this.clearHideTimer();
      const hiddenDurationMs =
        this.hiddenAtEpochMs !== null ? Date.now() - this.hiddenAtEpochMs : 0;
      this.hiddenAtEpochMs = null;

      if (!this.enabled || this.authBlocked) return;
      if (!networkController.isEffectiveOnline()) {
        this.closeSocket("disconnected", null);
        return;
      }

      const packetAgeMs =
        this.lastPacketAtEpochMs > 0
          ? Date.now() - this.lastPacketAtEpochMs
          : 0;
      const needsFresh =
        hiddenDurationMs > HIDE_CLOSE_GRACE_MS ||
        !this.es ||
        this.es.readyState !== EventSource.OPEN ||
        (this.lastPacketAtEpochMs > 0 && packetAgeMs > HEARTBEAT_WATCHDOG_MS);

      if (needsFresh) {
        this.reconnectAttempt = 0;
        void this.openFreshConnection();
      }
    };

    this.handlePageHide = () => {
      this.clearHideTimer();
      this.hiddenAtEpochMs = Date.now();
      this.closeSocket("paused_hidden", null);
    };

    this.handlePageShow = () => {
      this.clearHideTimer();
      const hiddenDurationMs =
        this.hiddenAtEpochMs !== null ? Date.now() - this.hiddenAtEpochMs : 0;
      this.hiddenAtEpochMs = null;

      if (!this.enabled || this.authBlocked || !networkController.isEffectiveOnline()) return;

      const packetAgeMs =
        this.lastPacketAtEpochMs > 0
          ? Date.now() - this.lastPacketAtEpochMs
          : 0;
      if (
        hiddenDurationMs > HIDE_CLOSE_GRACE_MS ||
        !this.es ||
        this.es.readyState !== EventSource.OPEN ||
        (this.lastPacketAtEpochMs > 0 && packetAgeMs > HEARTBEAT_WATCHDOG_MS)
      ) {
        this.reconnectAttempt = 0;
        void this.openFreshConnection();
      }
    };

    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    window.addEventListener("pagehide", this.handlePageHide);
    window.addEventListener("pageshow", this.handlePageShow);

    this.unsubOnline = networkController.onBecomeOnline(() => {
      if (!this.enabled || this.authBlocked) return;
      this.reconnectAttempt = 0;
      void this.openFreshConnection();
    });

    this.unsubNetwork = networkController.subscribe(() => {
      if (!networkController.isEffectiveOnline()) {
        this.clearHideTimer();
        this.closeSocket("disconnected", null);
      }
    });

    this.watchdogTimer = window.setInterval(() => {
      // Expire stale remote activeFocus locally even if no new SSE event arrived
      const liveFocus = sanitizeLiveFocus(this.snapshot.activeFocus);
      if (liveFocus !== this.snapshot.activeFocus) {
        this.updateSnapshot({ activeFocus: liveFocus });
      }

      if (
        !this.enabled ||
        this.authBlocked ||
        !networkController.isEffectiveOnline() ||
        document.visibilityState !== "visible"
      ) {
        return;
      }

      if (
        this.es &&
        this.lastPacketAtEpochMs > 0 &&
        Date.now() - this.lastPacketAtEpochMs > HEARTBEAT_WATCHDOG_MS
      ) {
        this.reconnectAttempt = 0;
        void this.openFreshConnection();
      }
    }, WATCHDOG_POLL_INTERVAL_MS);

    if (!this.enabled) {
      this.updateSnapshot({ status: "loopback", connectedDevices: 0 });
      return;
    }

    if (networkController.isEffectiveOnline() && !this.authBlocked) {
      void this.openFreshConnection();
    } else {
      this.updateSnapshot({ status: "disconnected", connectedDevices: 0 });
    }
  }

  destroy(): void {
    this.started = false;
    this.clearHideTimer();
    this.clearWatchdogTimer();
    this.closeSocket("disconnected", null);

    if (typeof window !== "undefined") {
      if (this.handleVisibilityChange) {
        document.removeEventListener(
          "visibilitychange",
          this.handleVisibilityChange,
        );
        this.handleVisibilityChange = null;
      }
      if (this.handlePageHide) {
        window.removeEventListener("pagehide", this.handlePageHide);
        this.handlePageHide = null;
      }
      if (this.handlePageShow) {
        window.removeEventListener("pageshow", this.handlePageShow);
        this.handlePageShow = null;
      }
    }

    this.unsubOnline?.();
    this.unsubOnline = null;
    this.unsubNetwork?.();
    this.unsubNetwork = null;
  }

  private async openFreshConnection(): Promise<void> {
    if (
      typeof window === "undefined" ||
      typeof EventSource === "undefined" ||
      !this.enabled ||
      this.authBlocked ||
      !networkController.isEffectiveOnline()
    ) {
      return;
    }

    this.clearReconnectTimer();
    if (this.es) {
      try {
        this.es.close();
      } catch {
        // Ignore close error
      }
      this.es = null;
    }

    const gen = ++this.connGen;
    this.updateSnapshot({
      status: this.reconnectAttempt > 0 ? "reconnecting" : "connecting",
      connGen: gen,
      lastError: null,
    });

    let deviceId: string;
    let cursor: number;
    try {
      [deviceId, cursor] = await Promise.all([
        getOrCreateDeviceId(),
        getLastServerCursor(),
      ]);
    } catch {
      return;
    }

    // Abort if another generation superseded us while reading Dexie
    if (
      gen !== this.connGen ||
      !this.enabled ||
      this.authBlocked ||
      !networkController.isEffectiveOnline()
    ) {
      return;
    }

    this.localDeviceId = deviceId;
    this.updateSnapshot({ localDeviceId: deviceId });

    const streamUrl = `/api/v1/realtime/stream?deviceId=${encodeURIComponent(deviceId)}&cursor=${encodeURIComponent(String(cursor))}`;
    const es = new EventSource(streamUrl, { withCredentials: true });
    this.es = es;
    this.lastPacketAtEpochMs = Date.now();

    const handleRawFrame = (rawEvent: MessageEvent<string>) => {
      if (gen !== this.connGen) return;
      if (typeof rawEvent.data !== "string" || rawEvent.data.length === 0) {
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawEvent.data);
      } catch {
        return;
      }

      const validated = RealtimeEventSchema.safeParse(parsedJson);
      if (!validated.success) return;

      void this.handleValidatedEvent(gen, validated.data);
    };

    for (const eventName of SSE_EVENT_NAMES) {
      es.addEventListener(eventName, handleRawFrame as EventListener);
    }
    es.onmessage = handleRawFrame;

    es.onerror = () => {
      if (gen !== this.connGen) return;
      try {
        es.close();
      } catch {
        // Ignore close error
      }
      if (this.es === es) {
        this.es = null;
      }

      if (!this.enabled) {
        this.updateSnapshot({ status: "loopback" });
        return;
      }

      if (this.authBlocked) {
        this.updateSnapshot({ status: "disconnected", connectedDevices: 0 });
        return;
      }

      if (!networkController.isEffectiveOnline()) {
        this.updateSnapshot({ status: "disconnected", connectedDevices: 0 });
        return;
      }

      if (document.visibilityState === "hidden") {
        this.updateSnapshot({ status: "paused_hidden" });
        return;
      }

      this.consecutiveErrorCount += 1;
      if (this.consecutiveErrorCount >= 2) {
        for (const cb of this.onStreamAuthProbeCallbacks) {
          try {
            cb();
          } catch {
            // Non-critical probe callback
          }
        }
      }

      this.scheduleReconnect(gen);
    };
  }

  private scheduleReconnect(staleGen: number): void {
    if (staleGen !== this.connGen || this.authBlocked) return;
    this.clearReconnectTimer();

    this.reconnectAttempt += 1;
    const baseDelay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      1_000 * Math.pow(2, Math.min(this.reconnectAttempt - 1, 4)),
    );
    const jitter = Math.floor(Math.random() * 500);
    const delayMs = baseDelay + jitter;

    this.updateSnapshot({
      status: "reconnecting",
      lastError: "Mất kết nối luồng SSE — đang tự nối lại...",
    });

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (
        staleGen === this.connGen &&
        this.enabled &&
        !this.authBlocked &&
        networkController.isEffectiveOnline() &&
        document.visibilityState === "visible"
      ) {
        void this.openFreshConnection();
      }
    }, delayMs);
  }

  private async handleValidatedEvent(
    gen: number,
    event: RealtimeEvent,
  ): Promise<void> {
    if (gen !== this.connGen) return;

    const nowMs = Date.now();
    this.lastPacketAtEpochMs = nowMs;
    this.reconnectAttempt = 0;
    this.consecutiveErrorCount = 0;

    if (event.type === "auth.revoked") {
      this.setAuthBlocked(true, event.reason);
      for (const cb of this.onAuthRevokedCallbacks) {
        try {
          cb(event.reason);
        } catch {
          // Non-critical callback failure
        }
      }
      return;
    }

    void setClockOffsetMs(event.serverTime - nowMs, true).catch(() => undefined);

    if (event.type === "connected") {
      const liveFocus = sanitizeLiveFocus(event.activeFocus, nowMs);
      this.updateSnapshot({
        status: "connected",
        connectedDevices: event.connectedDevices,
        serverCursor: event.serverCursor,
        activeFocus: liveFocus,
        lastPacketAtEpochMs: nowMs,
        lastError: null,
      });
      foregroundSyncEngine.noteObservedServerCursor(event.serverCursor);

      for (const cb of this.onConnectedCallbacks) {
        try {
          cb();
        } catch {
          // Non-critical hook
        }
      }

      const localCursor = await getLastServerCursor();
      if (gen === this.connGen && event.serverCursor > localCursor) {
        void foregroundSyncEngine.flushOutbox("sse-catchup");
      }
      return;
    }

    if (event.type === "heartbeat") {
      this.updateSnapshot({
        status: "connected",
        connectedDevices: event.connectedDevices,
        serverCursor: event.serverCursor,
        activeFocus: sanitizeLiveFocus(this.snapshot.activeFocus, nowMs),
        lastPacketAtEpochMs: nowMs,
        lastError: null,
      });
      foregroundSyncEngine.noteObservedServerCursor(event.serverCursor);

      const localCursor = await getLastServerCursor();
      if (gen === this.connGen && event.serverCursor > localCursor) {
        void foregroundSyncEngine.flushOutbox("sse-catchup");
      }
      return;
    }

    if (event.type === "sync.cursor_advanced") {
      this.updateSnapshot({
        status: "connected",
        serverCursor: Math.max(this.snapshot.serverCursor, event.cursor),
        lastPacketAtEpochMs: nowMs,
      });
      foregroundSyncEngine.noteObservedServerCursor(event.cursor);

      const localCursor = await getLastServerCursor();
      const localDevice = this.localDeviceId ?? (await getOrCreateDeviceId());

      // Anti-Echo Guard: ignore own echo when localCursor already caught up
      if (
        event.originDeviceId === localDevice &&
        event.cursor <= localCursor
      ) {
        return;
      }

      if (gen === this.connGen && event.cursor > localCursor) {
        void foregroundSyncEngine.flushOutbox("sse-push");
      }
      return;
    }

    if (event.type === "presence.updated") {
      this.updateSnapshot({
        status: "connected",
        connectedDevices: event.connectedDevices,
        activeFocus: sanitizeLiveFocus(event.activeFocus, nowMs),
        lastPacketAtEpochMs: nowMs,
      });
    }
  }

  /**
   * Lightweight non-blocking Pomodoro focus broadcast (`POST /api/v1/realtime/focus`).
   * Strictly scoped to the same personal owner's devices; silently skips when offline/loopback.
   */
  async broadcastActiveFocus(
    payload: Omit<ActiveFocusBroadcast, "deviceId"> | null,
  ): Promise<void> {
    if (
      !this.enabled ||
      this.authBlocked ||
      !networkController.isEffectiveOnline()
    ) {
      return;
    }

    try {
      const deviceId = this.localDeviceId ?? (await getOrCreateDeviceId());
      this.localDeviceId = deviceId;

      const activeFocus: ActiveFocusBroadcast | null = payload
        ? {
            deviceId,
            focusLabel: payload.focusLabel.trim() || "Tập trung sâu",
            status: payload.status,
            endAtEpochMs: payload.endAtEpochMs,
            remainingSec: Math.max(0, Math.round(payload.remainingSec)),
            updatedAt: payload.updatedAt,
          }
        : null;

      const res = await this.rpcClient.api.v1.realtime.focus.$post({
        header: { "x-tanage-device-id": deviceId },
        json: {
          deviceId,
          activeFocus,
        },
      });

      if (res.status === 401) {
        const errBody = await res.json().catch(() => null);
        const reason =
          errBody?.error?.message ??
          "Phiên đăng nhập đã hết hạn hoặc bị thu hồi.";
        this.setAuthBlocked(true, reason);
        for (const cb of this.onAuthRevokedCallbacks) {
          try {
            cb(reason);
          } catch {
            // Non-critical callback failure
          }
        }
        return;
      }

      if (res.status === 200) {
        const body = await res.json();
        this.updateSnapshot({
          connectedDevices: body.connectedDevices,
          activeFocus: sanitizeLiveFocus(body.activeFocus),
        });
      }
    } catch {
      // Non-blocking background presence signal; never disrupts local Pomodoro UX
    }
  }
}

export const tanageRealtimeClient = new TanageRealtimeClient();

export function useRealtimeState(): RealtimeSnapshot {
  return useSyncExternalStore(
    tanageRealtimeClient.subscribe,
    tanageRealtimeClient.getSnapshot,
    tanageRealtimeClient.getSnapshot,
  );
}

// Mandatory Vite HMR disposal so dev reloads never leak EventSource slots (6-conn HTTP/1.1 limit)
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    tanageRealtimeClient.destroy();
  });
}
