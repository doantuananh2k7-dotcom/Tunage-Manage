import { useSyncExternalStore } from "react";
import {
  authClient,
  classifyWebAuthnClientEnvironment,
} from "@/auth/auth-client";
import { SEEDED_META_KEY, hasAnyLocalDomainData } from "@/db/seed";
import {
  APP_META_KEYS,
  db,
  getAllDomainTables,
  getBoundUserId,
  getCachedAuthProfile,
  getOrCreateDeviceId,
  getPasskeyEnrolledUserIds,
  getPasskeyPromptSnoozedUntil,
  markPasskeyEnrolledForUser,
  setBoundUserId,
  setCachedAuthProfile,
  setPasskeyPromptSnoozedUntil,
  unmarkPasskeyEnrolledForUser,
} from "@/db/tanage-db";
import type { CachedAuthProfile } from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import { purgeAllMediaRuntimeCaches } from "@/media/media-abort-registry";
import {
  clearAppBadgeSafe,
  unsubscribeCurrentDevicePush,
} from "@/push/push-manager-client";
import { tanageQueryClient } from "@/queries/query-client";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { useNotificationCenterStore } from "@/stores/notification-center-store";
import { usePomodoroStore } from "@/stores/pomodoro-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import { tanageRealtimeClient } from "@/sync/realtime-client";
import type {
  AuthUserSummary,
  WebAuthnClientInfo,
} from "../../shared/contracts";

export const AUTH_LIFECYCLE_CHANNEL = "tanage:auth-lifecycle";
const PASSKEY_SNOOZE_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export type AuthSessionStatus =
  | "booting"
  | "unauthenticated"
  | "authenticated_offline_grace"
  | "authenticated_live";

export interface AuthSessionState {
  readonly status: AuthSessionStatus;
  readonly user: AuthUserSummary | null;
  readonly webauthn: WebAuthnClientInfo;
  readonly seatsUsed: number | null;
  readonly maxSeats: number | null;
  readonly reauthRequired: boolean;
  readonly reauthReason: string | null;
  readonly reauthSheetOpen: boolean;
  readonly pendingOutboxCount: number;
  readonly passkeyPromptOpen: boolean;
  readonly passkeyEnrolledOnThisDevice: boolean;
  readonly isPurging: boolean;
  readonly lastNotice: string | null;
}

type AuthLifecycleMessage =
  | {
      readonly type: "ACCOUNT_PURGED";
      readonly originTabId: string;
      readonly nextBoundUserId: string | null;
      readonly at: number;
    }
  | {
      readonly type: "SIGNED_IN";
      readonly originTabId: string;
      readonly userId: string;
      readonly at: number;
    };

function buildDefaultWebAuthnInfo(): WebAuthnClientInfo {
  const clientEnv = classifyWebAuthnClientEnvironment();
  const hintMode =
    clientEnv.status === "raw_ip_unsupported"
      ? "raw_ip_unsupported"
      : clientEnv.status === "insecure_context"
        ? "insecure_context"
        : "ready";

  const hostname =
    typeof window !== "undefined" ? window.location.hostname : "localhost";
  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "http://localhost:5173";

  return {
    rpId: hostname || "localhost",
    expectedOrigins: [origin],
    hintMode,
  };
}

function cachedProfileToSummary(profile: CachedAuthProfile): AuthUserSummary {
  return {
    id: profile.userId,
    email: profile.email,
    name: profile.name,
    role: profile.role,
    createdAt: profile.cachedAt,
  };
}

async function purgeNonPrecacheRuntimeCaches(): Promise<void> {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const names = await window.caches.keys();
    await Promise.all(
      names
        .filter((name) => !name.startsWith("workbox-precache"))
        .map((name) => window.caches.delete(name)),
    );
  } catch {
    // Ignore restricted Cache Storage contexts
  }
}

class SessionCoordinator {
  private readonly rpcClient = createTanageRpcClient("");
  private readonly tabId = createSafeId("tab");
  private readonly listeners = new Set<() => void>();

  private channel: BroadcastChannel | null = null;
  private bootstrapped = false;
  private refreshInFlight: Promise<void> | null = null;
  private unsubUnauthorized: (() => void) | null = null;
  private unsubRevoked: (() => void) | null = null;
  private unsubStreamProbe: (() => void) | null = null;
  private unsubOnline: (() => void) | null = null;

  private state: AuthSessionState = {
    status: "booting",
    user: null,
    webauthn: buildDefaultWebAuthnInfo(),
    seatsUsed: null,
    maxSeats: null,
    reauthRequired: false,
    reauthReason: null,
    reauthSheetOpen: false,
    pendingOutboxCount: 0,
    passkeyPromptOpen: false,
    passkeyEnrolledOnThisDevice: false,
    isPurging: false,
    lastNotice: null,
  };

  getSnapshot = (): AuthSessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private updateState(patch: Partial<AuthSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private postLifecycleMessage(message: AuthLifecycleMessage): void {
    if (!this.channel) return;
    try {
      this.channel.postMessage(message);
    } catch {
      // Ignore closed channel
    }
  }

  /**
   * 6-Layer Atomic Client Account Purge (Law 4):
   * (a) Clears all 12 Dexie domain tables + syncOutbox + undoJournal
   * (b) Resets lastServerCursor = 0, cachedAuthProfile = null, boundUserId, pinHashRecord
   * (c) Cancels & clears TanStack Query RAM cache
   * (d) Resets Pomodoro store, UIShell store (+ QuickCapture drafts), local PIN & lock state
   * (e) Deletes all runtime Cache Storage caches outside Workbox precache
   * (f) Broadcasts purge across open tabs via BroadcastChannel("tanage:auth-lifecycle")
   */
  async atomicClientAccountPurge(
    nextBoundUserId: string | null,
    options: {
      readonly broadcast?: boolean;
      readonly notice?: string | null;
    } = {},
  ): Promise<void> {
    const shouldBroadcast = options.broadcast ?? true;

    this.updateState({
      isPurging: true,
      reauthRequired: false,
      reauthReason: null,
      reauthSheetOpen: false,
      passkeyPromptOpen: false,
    });

    // Stop realtime SSE, background sync & abort all in-flight media XHRs + revoke ObjectURLs
    purgeAllMediaRuntimeCaches();
    tanageRealtimeClient.setAuthBlocked(true, null);
    tanageRealtimeClient.resetRuntimeState();
    foregroundSyncEngine.setAuthPaused(true);
    foregroundSyncEngine.resetRuntimeState();

    // (c) Cancel any in-flight queries & wipe RAM cache immediately
    await tanageQueryClient.cancelQueries();
    tanageQueryClient.clear();

    // (a) + (b) Atomic Dexie transaction clearing all 13 domain tables + pendingBlobs + outbox + undo + auth/PIN meta
    const txTables = [
      ...getAllDomainTables(),
      db.pendingBlobs,
      db.syncOutbox,
      db.undoJournal,
      db.appMeta,
    ];
    await db.transaction("rw", txTables, async () => {
      await Promise.all([
        ...getAllDomainTables().map((table) => table.clear()),
        db.pendingBlobs.clear(),
        db.syncOutbox.clear(),
        db.undoJournal.clear(),
        db.appMeta.put({ key: APP_META_KEYS.LAST_SERVER_CURSOR, value: 0 }),
        db.appMeta.delete(APP_META_KEYS.LAST_SYNCED_AT),
        db.appMeta.delete(APP_META_KEYS.SEEDED),
        db.appMeta.delete(APP_META_KEYS.CACHED_AUTH_PROFILE),
        db.appMeta.delete(APP_META_KEYS.PIN_HASH_RECORD),
        db.appMeta.delete(APP_META_KEYS.ACTIVE_PUSH_REGISTRATION_META),
        nextBoundUserId
          ? db.appMeta.put({
              key: APP_META_KEYS.BOUND_USER_ID,
              value: nextBoundUserId,
            })
          : db.appMeta.delete(APP_META_KEYS.BOUND_USER_ID),
      ]);
    });

    // (d) Reset Pomodoro, UIShell (incl. QuickCapture drafts), Notifications & local lock PIN state
    usePomodoroStore.getState().resetForAccountPurge();
    useUIShellStore.getState().resetForAccountPurge();
    useNotificationCenterStore.getState().resetForAccountPurge();
    useDeviceSettingsStore.getState().resetPinAndLockForAccountPurge();

    // (e) Clear non-precache Cache Storage entries & app badge
    await purgeNonPrecacheRuntimeCaches();
    await clearAppBadgeSafe();

    // Re-clear TanStack Query once more in case any unmount observer repopulated cache
    tanageQueryClient.clear();

    // (f) Notify sibling tabs via BroadcastChannel
    if (shouldBroadcast) {
      this.postLifecycleMessage({
        type: "ACCOUNT_PURGED",
        originTabId: this.tabId,
        nextBoundUserId,
        at: Date.now(),
      });
    }

    this.updateState({
      status: nextBoundUserId ? this.state.status : "unauthenticated",
      user: nextBoundUserId ? this.state.user : null,
      seatsUsed: null,
      maxSeats: null,
      reauthRequired: false,
      reauthReason: null,
      reauthSheetOpen: false,
      pendingOutboxCount: 0,
      passkeyPromptOpen: false,
      passkeyEnrolledOnThisDevice: false,
      isPurging: false,
      lastNotice: options.notice ?? null,
    });
  }

  /**
   * 0ms Cold Boot Coordinator:
   * Opens straight into AppShell from `cachedAuthProfile` if previously signed in (Offline Grace),
   * then silently verifies live cookie state with `/api/v1/auth/me` when online.
   */
  async bootstrap(): Promise<void> {
    if (this.bootstrapped) return;
    this.bootstrapped = true;

    this.setupCrossTabChannel();
    this.setupSyncAndRealtimeHooks();

    // 1. Read non-sensitive cached profile from IndexedDB appMeta (0ms local read)
    const [cachedProfile, enrolledIds, pendingCount] = await Promise.all([
      getCachedAuthProfile(),
      getPasskeyEnrolledUserIds(),
      db.syncOutbox.count().catch(() => 0),
    ]);

    const transportMode = useDeviceSettingsStore.getState().syncTransportMode;

    if (cachedProfile) {
      this.updateState({
        status: "authenticated_offline_grace",
        user: cachedProfileToSummary(cachedProfile),
        pendingOutboxCount: pendingCount,
        passkeyEnrolledOnThisDevice: enrolledIds.includes(cachedProfile.userId),
      });

      if (transportMode === "hono_rpc") {
        // Keep sync/SSE allowed until server says otherwise (if server is offline, offline grace works)
        foregroundSyncEngine.setAuthPaused(false);
        tanageRealtimeClient.setAuthBlocked(false);
      }
    } else {
      this.updateState({
        status: "unauthenticated",
        user: null,
        pendingOutboxCount: pendingCount,
        passkeyEnrolledOnThisDevice: false,
      });

      if (transportMode === "hono_rpc") {
        // Do NOT hammer /sync or /realtime when unauthenticated
        foregroundSyncEngine.setAuthPaused(true);
        tanageRealtimeClient.setAuthBlocked(true);
      }
    }

    // 2. Non-blocking background verification when online in Hono RPC Live mode
    if (
      transportMode === "hono_rpc" &&
      networkController.isEffectiveOnline()
    ) {
      void this.refreshFromServer({ justSignedInViaOtp: false });
    }
  }

  private setupCrossTabChannel(): void {
    if (
      typeof window === "undefined" ||
      typeof BroadcastChannel === "undefined"
    ) {
      return;
    }

    try {
      this.channel = new BroadcastChannel(AUTH_LIFECYCLE_CHANNEL);
      this.channel.onmessage = (event: MessageEvent<unknown>) => {
        const msg = event.data as Partial<AuthLifecycleMessage> | null;
        if (!msg || msg.originTabId === this.tabId) return;

        if (msg.type === "ACCOUNT_PURGED") {
          purgeAllMediaRuntimeCaches();
          tanageRealtimeClient.setAuthBlocked(true, null);
          tanageRealtimeClient.resetRuntimeState();
          foregroundSyncEngine.setAuthPaused(true);
          foregroundSyncEngine.resetRuntimeState();
          void tanageQueryClient.cancelQueries().finally(() => {
            tanageQueryClient.clear();
          });
          usePomodoroStore.getState().resetForAccountPurge();
          useUIShellStore.getState().resetForAccountPurge();
          useNotificationCenterStore.getState().resetForAccountPurge();
          useDeviceSettingsStore.getState().resetPinAndLockForAccountPurge();

          if (!msg.nextBoundUserId) {
            this.updateState({
              status: "unauthenticated",
              user: null,
              seatsUsed: null,
              maxSeats: null,
              reauthRequired: false,
              reauthReason: null,
              reauthSheetOpen: false,
              passkeyPromptOpen: false,
              lastNotice: "Tài khoản đã đăng xuất từ một tab Tanage khác.",
            });
          } else {
            void this.refreshFromServer({ justSignedInViaOtp: false });
          }
          return;
        }

        if (msg.type === "SIGNED_IN") {
          void this.refreshFromServer({ justSignedInViaOtp: false });
        }
      };
    } catch {
      this.channel = null;
    }
  }

  private setupSyncAndRealtimeHooks(): void {
    this.unsubUnauthorized?.();
    this.unsubUnauthorized = foregroundSyncEngine.onUnauthorized((reason) => {
      void this.handleSessionInvalidated(reason, false);
    });

    this.unsubRevoked?.();
    this.unsubRevoked = tanageRealtimeClient.onAuthRevoked((reason) => {
      void this.handleSessionInvalidated(reason, true);
    });

    this.unsubStreamProbe?.();
    this.unsubStreamProbe = tanageRealtimeClient.onStreamAuthProbe(() => {
      if (
        useDeviceSettingsStore.getState().syncTransportMode === "hono_rpc" &&
        networkController.isEffectiveOnline()
      ) {
        void this.refreshFromServer({ justSignedInViaOtp: false });
      }
    });

    this.unsubOnline?.();
    this.unsubOnline = networkController.onBecomeOnline(() => {
      if (useDeviceSettingsStore.getState().syncTransportMode === "hono_rpc") {
        void this.refreshFromServer({ justSignedInViaOtp: false });
      }
    });
  }

  async refreshFromServer(
    options: { readonly justSignedInViaOtp?: boolean } = {},
  ): Promise<void> {
    if (this.refreshInFlight && !options.justSignedInViaOtp) {
      return this.refreshInFlight;
    }

    const work = (async () => {
      try {
        const res = await this.rpcClient.api.v1.auth.me.$get();
        if (res.status !== 200) {
          // Server unreachable/5xx (e.g. Vite proxy 502 when dev:api is off): keep Offline Grace!
          return;
        }

        const data = await res.json();
        this.updateState({ webauthn: data.webauthn });

        if (data.authenticated && data.user) {
          await this.reconcileAuthenticatedUser(data.user, {
            justSignedInViaOtp: Boolean(options.justSignedInViaOtp),
            webauthn: data.webauthn,
            seatsUsed: data.seatsUsed ?? null,
            maxSeats: data.maxSeats ?? null,
          });
          return;
        }

        // Server authoritatively reported unauthenticated (no cookie / expired / revoked seat)
        if (this.state.user !== null) {
          await this.handleSessionInvalidated(
            "Phiên đăng nhập đã hết hạn hoặc ghế tài khoản đã bị thu hồi.",
            false,
          );
        } else {
          foregroundSyncEngine.setAuthPaused(true);
          tanageRealtimeClient.setAuthBlocked(true);
          this.updateState({
            status: "unauthenticated",
            user: null,
            seatsUsed: null,
            maxSeats: null,
          });
        }
      } catch {
        // Network error / dev:api stopped -> silently preserve Offline Grace Access
      }
    })();

    this.refreshInFlight = work;
    try {
      await work;
    } finally {
      if (this.refreshInFlight === work) {
        this.refreshInFlight = null;
      }
    }
  }

  private async reconcileAuthenticatedUser(
    user: AuthUserSummary,
    meta: {
      readonly justSignedInViaOtp: boolean;
      readonly webauthn: WebAuthnClientInfo;
      readonly seatsUsed: number | null;
      readonly maxSeats: number | null;
    },
  ): Promise<void> {
    const previousBoundUserId = await getBoundUserId();

    if (previousBoundUserId !== null && previousBoundUserId !== user.id) {
      // Switching to a different account on this browser -> full 6-layer atomic purge first!
      await this.atomicClientAccountPurge(user.id, { broadcast: true });
    } else if (previousBoundUserId === null) {
      // Safe Unbound Vault Claiming (Law 4)
      const [seededRow, hasData] = await Promise.all([
        db.appMeta.get(SEEDED_META_KEY),
        hasAnyLocalDomainData(),
      ]);
      const hasPreexistingData = Boolean(seededRow) || hasData;

      if (user.role === "owner") {
        // Owner adopts existing Layer 3-4 local vault WITHOUT wiping TanageDB!
        await setBoundUserId(user.id);
        if (hasPreexistingData) {
          await this.enqueueOwnerAdoptedVaultIfServerEmpty();
        }
      } else {
        // First login of a Member: guarantee a 100% spotless empty private oasis
        if (hasPreexistingData) {
          await this.atomicClientAccountPurge(user.id, { broadcast: true });
        } else {
          await setBoundUserId(user.id);
        }
      }
    }

    await setCachedAuthProfile({
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      cachedAt: Date.now(),
    });

    const [enrolledIds, snoozedUntil, pendingCount] = await Promise.all([
      getPasskeyEnrolledUserIds(),
      getPasskeyPromptSnoozedUntil(),
      db.syncOutbox.count().catch(() => 0),
    ]);

    const enrolledOnDevice = enrolledIds.includes(user.id);
    const clientWebAuthn = classifyWebAuthnClientEnvironment();
    const shouldPromptPasskey =
      meta.justSignedInViaOtp &&
      clientWebAuthn.status === "ready" &&
      meta.webauthn.hintMode === "ready" &&
      !enrolledOnDevice &&
      Date.now() > snoozedUntil;

    const wasUnauthenticatedOrReauth =
      this.state.status !== "authenticated_live" || this.state.reauthRequired;

    this.updateState({
      status: "authenticated_live",
      user,
      webauthn: meta.webauthn,
      seatsUsed: meta.seatsUsed,
      maxSeats: meta.maxSeats,
      reauthRequired: false,
      reauthReason: null,
      reauthSheetOpen: false,
      pendingOutboxCount: pendingCount,
      passkeyEnrolledOnThisDevice: enrolledOnDevice,
      passkeyPromptOpen: shouldPromptPasskey || this.state.passkeyPromptOpen,
      lastNotice: null,
    });

    if (useDeviceSettingsStore.getState().syncTransportMode === "hono_rpc") {
      foregroundSyncEngine.setAuthPaused(false);
      tanageRealtimeClient.setAuthBlocked(false);
      if (wasUnauthenticatedOrReauth) {
        await tanageQueryClient.invalidateQueries();
        void foregroundSyncEngine.flushOutbox("mount");
      }
    }

    if (wasUnauthenticatedOrReauth) {
      this.postLifecycleMessage({
        type: "SIGNED_IN",
        originTabId: this.tabId,
        userId: user.id,
        at: Date.now(),
      });
    }
  }

  private async enqueueOwnerAdoptedVaultIfServerEmpty(): Promise<void> {
    try {
      const deviceId = await getOrCreateDeviceId();
      const probeRes = await this.rpcClient.api.v1.sync.pull.$get({
        header: { "x-tanage-device-id": deviceId },
        query: { sinceCursor: "0", limit: "1" },
      });
      if (probeRes.status !== 200) return;

      const pullData = await probeRes.json();
      const existingOutboxCount = await db.syncOutbox.count();
      if (
        pullData.serverCursor === 0 &&
        pullData.changes.length === 0 &&
        existingOutboxCount === 0
      ) {
        await foregroundSyncEngine.enqueueActiveLocalRecordsForInitialUpload();
      }
    } catch {
      // Non-critical; regular pull/resetRequired recovery handles remaining sync cleanly
    }
  }

  async handleSessionInvalidated(
    reason: string,
    isExplicitRevocation: boolean,
  ): Promise<void> {
    // 1. Immediately halt SSE (connGen++, zero reconnect loops) & pause outbox push
    tanageRealtimeClient.setAuthBlocked(true, reason);
    foregroundSyncEngine.setAuthPaused(true);

    const pendingOutboxCount = await db.syncOutbox.count().catch(() => 0);

    // 2. If explicitly revoked AND zero unsynced outbox items -> clean immediate purge back to AuthGate
    if (isExplicitRevocation && pendingOutboxCount === 0) {
      await this.atomicClientAccountPurge(null, {
        broadcast: true,
        notice: reason,
      });
      return;
    }

    // 3. Preserve Dexie + syncOutbox intact; surface ReauthRequired banner & 3-option sheet!
    this.updateState({
      reauthRequired: true,
      reauthReason: reason,
      reauthSheetOpen: isExplicitRevocation,
      pendingOutboxCount,
      lastNotice: reason,
    });
  }

  async completeInteractiveSignIn(viaOtp: boolean): Promise<void> {
    await this.refreshFromServer({ justSignedInViaOtp: viaOtp });
  }

  setReauthSheetOpen(open: boolean): void {
    void db.syncOutbox
      .count()
      .catch(() => this.state.pendingOutboxCount)
      .then((count) => {
        this.updateState({
          reauthSheetOpen: open,
          pendingOutboxCount: count,
        });
      });
  }

  setPasskeyPromptOpen(open: boolean): void {
    this.updateState({ passkeyPromptOpen: open });
  }

  async recordPasskeyEnrolled(userId: string): Promise<void> {
    await markPasskeyEnrolledForUser(userId);
    this.updateState({
      passkeyEnrolledOnThisDevice: true,
      passkeyPromptOpen: false,
    });
  }

  async recordPasskeyRemovedOnDevice(
    userId: string,
    remainingPasskeysCount: number,
  ): Promise<void> {
    if (remainingPasskeysCount <= 0) {
      await unmarkPasskeyEnrolledForUser(userId);
      this.updateState({ passkeyEnrolledOnThisDevice: false });
    }
  }

  async snoozePasskeyPrompt(): Promise<void> {
    await setPasskeyPromptSnoozedUntil(Date.now() + PASSKEY_SNOOZE_DURATION_MS);
    this.updateState({ passkeyPromptOpen: false });
  }

  async getPendingOutboxCount(): Promise<number> {
    const count = await db.syncOutbox.count().catch(() => 0);
    this.updateState({ pendingOutboxCount: count });
    return count;
  }

  async signOutAndPurge(notice?: string): Promise<void> {
    // Layer 6 Double-Lock Sign-Out (Client Lock 1):
    // Unsubscribe current device push endpoint on server & browser BEFORE Better Auth invalidates session cookie.
    try {
      await unsubscribeCurrentDevicePush({ timeoutMs: 2_500 });
    } catch {
      // Server-side `/sign-out` interceptor in BetterAuthAdapter acts as Lock 2
    }

    try {
      await authClient.signOut();
    } catch {
      // Still purge local vault even if network/server is offline
    }
    await this.atomicClientAccountPurge(null, {
      broadcast: true,
      notice: notice ?? "Đã đăng xuất và xóa sạch dữ liệu cục bộ trên thiết bị.",
    });
  }

  clearLastNotice(): void {
    this.updateState({ lastNotice: null });
  }
}

export const sessionCoordinator = new SessionCoordinator();

export function useAuthSession(): AuthSessionState {
  return useSyncExternalStore(
    sessionCoordinator.subscribe,
    sessionCoordinator.getSnapshot,
    sessionCoordinator.getSnapshot,
  );
}
