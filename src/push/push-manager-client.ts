import { useSyncExternalStore } from "react";
import {
  getActivePushRegistrationMeta,
  getOrCreateDeviceId,
  setActivePushRegistrationMeta,
} from "@/db/tanage-db";
import { getPWAEnvironment } from "@/pwa/environment";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type PillarTabId,
  type PushDeviceSummary,
  type ServerExecutiveDigest,
} from "../../shared/contracts";

/* ============================================================================
 * Tanage Layer 6 — Cross-OS Push Client Manager (`src/push/push-manager-client.ts`)
 * - Bounded `resolveActiveServiceWorkerRegistration(4000ms)` (never hangs on SW ready)
 * - Prefetches VAPID public key + SW registration BEFORE user tap (preserves iOS gesture)
 * - Auto-detects VAPID key rotation and re-subscribes cleanly
 * - Mirrors `activePushRegistrationMeta` in `TanageVaultDB.appMeta` for `sw.ts` renewal
 * - Client-side Lock 1 (`unsubscribeCurrentDevicePush`) runs BEFORE `authClient.signOut()`
 * ========================================================================== */

const DEFAULT_SW_TIMEOUT_MS = 4_000;

export type SwResolutionResult =
  | {
      readonly status: "ready";
      readonly registration: ServiceWorkerRegistration;
    }
  | {
      readonly status: "sw_inactive_in_dev";
      readonly message: string;
    }
  | {
      readonly status: "unsupported" | "sw_unavailable";
      readonly message: string;
    };

export type PushEnvironmentCapability =
  | "checking"
  | "ready"
  | "ios_install_required"
  | "sw_inactive_in_dev"
  | "permission_denied"
  | "unsupported";

export interface PushClientSnapshot {
  readonly capability: PushEnvironmentCapability;
  readonly capabilityMessage: string | null;
  readonly isSubscribedOnThisDevice: boolean;
  readonly permission: NotificationPermission | "unsupported";
  readonly vapidPublicKey: string | null;
  readonly devices: readonly PushDeviceSummary[];
  readonly preferences: NotificationPreferences;
  readonly currentDeviceId: string | null;
  readonly currentAppOrigin: string;
  readonly isPrefetching: boolean;
  readonly lastError: string | null;
}

export interface PushActionResult<T = undefined> {
  readonly ok: boolean;
  readonly message: string;
  readonly statusCode?: number;
  readonly retryAfterSec?: number;
  readonly data?: T;
}

const rpcClient = createTanageRpcClient("");

function decodeBase64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLength);
  const raw = window.atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function encodeArrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return window
    .btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function extractSubscriptionServerKeyB64Url(
  sub: PushSubscription,
): string | null {
  try {
    const rawKey = sub.options?.applicationServerKey;
    if (!rawKey) return null;
    return encodeArrayBufferToBase64Url(rawKey);
  } catch {
    return null;
  }
}

export function detectPushDeviceLabel(): string {
  if (typeof navigator === "undefined") return "Thiết bị Tanage";
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return "iPhone (Màn hình chính)";
  if (/iPad/i.test(ua)) return "iPad (Màn hình chính)";
  if (/SM-|SamsungBrowser/i.test(ua)) return "Samsung Android PWA";
  if (/Pixel/i.test(ua)) return "Google Pixel PWA";
  if (/Android/i.test(ua)) return "Android Chrome PWA";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac Desktop";
  if (/Windows/i.test(ua)) return "Windows Desktop";
  return "Thiết bị cá nhân Tanage";
}

export async function clearAppBadgeSafe(): Promise<void> {
  if (typeof navigator === "undefined") return;
  if (typeof navigator.clearAppBadge !== "function") return;
  try {
    await navigator.clearAppBadge();
  } catch {
    // Ignore Badging API restrictions
  }
}

/**
 * Bounded Service Worker registration lookup:
 * NEVER hangs infinitely on `navigator.serviceWorker.ready`.
 * If `pnpm dev:full` is running without `VITE_PWA_DEV=true`, resolves cleanly
 * within `<= 4_000ms` with `"sw_inactive_in_dev"` + actionable Vietnamese guidance.
 */
export async function resolveActiveServiceWorkerRegistration(
  timeoutMs = DEFAULT_SW_TIMEOUT_MS,
): Promise<SwResolutionResult> {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return {
      status: "unsupported",
      message: "Trình duyệt hiện tại không hỗ trợ Service Worker & Web Push.",
    };
  }

  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing?.active) {
      return { status: "ready", registration: existing };
    }

    // In DEV without VITE_PWA_DEV=true, getRegistration() returns undefined immediately.
    // Give a brief grace window (<= timeoutMs) in case registration is still booting,
    // then return a clear Vietnamese instruction to switch to `pnpm dev:pwa:full`.
    const effectiveWaitMs =
      import.meta.env.DEV && !existing
        ? Math.min(timeoutMs, 1_500)
        : Math.max(500, timeoutMs);

    let timerId: number | null = null;
    const readyOrTimeout = await Promise.race<ServiceWorkerRegistration | null>([
      navigator.serviceWorker.ready.catch(() => null),
      new Promise<null>((resolve) => {
        timerId = window.setTimeout(() => resolve(null), effectiveWaitMs);
      }),
    ]);

    if (timerId !== null) {
      window.clearTimeout(timerId);
    }

    if (readyOrTimeout) {
      return { status: "ready", registration: readyOrTimeout };
    }

    const retryReg = await navigator.serviceWorker.getRegistration();
    if (retryReg?.active) {
      return { status: "ready", registration: retryReg };
    }

    if (import.meta.env.DEV) {
      return {
        status: "sw_inactive_in_dev",
        message:
          "Service Worker chưa chạy ở chế độ dev thường (`pnpm dev:full`). Hãy khởi chạy bằng `pnpm dev:pwa:full` (hoặc `pnpm dev:pwa:lan` khi test điện thoại) để bật Chuông thông báo.",
      };
    }

    return {
      status: "sw_unavailable",
      message:
        "Service Worker chưa sẵn sàng. Hãy tải lại ứng dụng hoặc kiểm tra kết nối HTTPS.",
    };
  } catch {
    return {
      status: "sw_unavailable",
      message:
        "Không thể truy cập Service Worker trên trình duyệt này (cần HTTPS hoặc localhost).",
    };
  }
}

class PushManagerClient {
  private readonly listeners = new Set<() => void>();
  private cachedSwRegistration: ServiceWorkerRegistration | null = null;
  private prefetchInFlight: Promise<PushClientSnapshot> | null = null;

  private state: PushClientSnapshot = {
    capability: "checking",
    capabilityMessage: null,
    isSubscribedOnThisDevice: false,
    permission:
      typeof Notification !== "undefined"
        ? Notification.permission
        : "unsupported",
    vapidPublicKey: null,
    devices: [],
    preferences: {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      quietHours: { ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours },
    },
    currentDeviceId: null,
    currentAppOrigin:
      typeof window !== "undefined"
        ? window.location.origin
        : "http://localhost:5173",
    isPrefetching: false,
    lastError: null,
  };

  getSnapshot = (): PushClientSnapshot => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private updateState(patch: Partial<PushClientSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  resetForSignOut(): void {
    this.cachedSwRegistration = null;
    this.updateState({
      isSubscribedOnThisDevice: false,
      devices: [],
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        quietHours: { ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours },
      },
      lastError: null,
    });
  }

  private evaluateBaseEnvironment(): {
    readonly ok: boolean;
    readonly capability: PushEnvironmentCapability;
    readonly message: string | null;
  } {
    if (typeof window === "undefined" || typeof navigator === "undefined") {
      return {
        ok: false,
        capability: "unsupported",
        message: "Môi trường hiện tại không hỗ trợ Web Push.",
      };
    }

    const env = getPWAEnvironment();
    if (env.os === "ios" && env.displayMode !== "standalone") {
      return {
        ok: false,
        capability: "ios_install_required",
        message:
          "Trên iPhone/iPad, bạn cần bấm Chia sẻ -> Thêm vào Màn hình chính rồi mở Tanage từ biểu tượng mới để nhận chuông thông báo đẩy.",
      };
    }

    if (!window.isSecureContext) {
      return {
        ok: false,
        capability: "unsupported",
        message:
          "Web Push yêu cầu HTTPS (hoặc localhost). Hãy dùng `pnpm dev:pwa:lan` hoặc tên miền HTTPS.",
      };
    }

    if (
      !("serviceWorker" in navigator) ||
      typeof Notification === "undefined" ||
      typeof PushManager === "undefined"
    ) {
      return {
        ok: false,
        capability: "unsupported",
        message:
          "Trình duyệt này chưa hỗ trợ PushManager / Notification API.",
      };
    }

    if (Notification.permission === "denied") {
      return {
        ok: false,
        capability: "permission_denied",
        message:
          "Bạn đang chặn quyền Thông báo cho Tanage. Hãy mở Cài đặt trình duyệt/iOS -> Thông báo và cho phép lại.",
      };
    }

    return { ok: true, capability: "ready", message: null };
  }

  /**
   * Prefetches VAPID public key, ServiceWorkerRegistration, and current server push
   * status BEFORE the user taps the Electric Lime toggle (critical for preserving
   * Safari iOS first user-gesture activation on `Notification.requestPermission()`).
   */
  async prefetchPrerequisites(): Promise<PushClientSnapshot> {
    if (this.prefetchInFlight) {
      return this.prefetchInFlight;
    }

    const work = (async () => {
      this.updateState({ isPrefetching: true, lastError: null });

      const currentAppOrigin =
        typeof window !== "undefined"
          ? window.location.origin
          : "http://localhost:5173";
      const permission: NotificationPermission | "unsupported" =
        typeof Notification !== "undefined"
          ? Notification.permission
          : "unsupported";

      const deviceId = await getOrCreateDeviceId().catch(() => null);
      const baseEnv = this.evaluateBaseEnvironment();

      // Always try fetching VAPID key & server status when authenticated
      let vapidPublicKey = this.state.vapidPublicKey;
      let devices = this.state.devices;
      let preferences = this.state.preferences;

      try {
        const statusRes = await rpcClient.api.v1.push.status.$get();
        if (statusRes.status === 200) {
          const data = await statusRes.json();
          vapidPublicKey = data.vapidPublicKey;
          devices = data.devices;
          preferences = data.effectivePreferences;
        } else {
          const keyRes = await rpcClient.api.v1.push["vapid-public-key"].$get();
          if (keyRes.status === 200) {
            const keyData = await keyRes.json();
            vapidPublicKey = keyData.vapidPublicKey;
          }
        }
      } catch {
        // Offline or API unreachable: fall back to cached local meta
        const localMeta = await getActivePushRegistrationMeta().catch(
          () => null,
        );
        if (localMeta) {
          vapidPublicKey = vapidPublicKey ?? localMeta.vapidPublicKeyUsed;
          preferences = localMeta.preferences;
        }
      }

      if (!baseEnv.ok) {
        this.cachedSwRegistration = null;
        this.updateState({
          capability: baseEnv.capability,
          capabilityMessage: baseEnv.message,
          isSubscribedOnThisDevice: false,
          permission,
          vapidPublicKey,
          devices,
          preferences,
          currentDeviceId: deviceId,
          currentAppOrigin,
          isPrefetching: false,
        });
        return this.state;
      }

      const swRes = await resolveActiveServiceWorkerRegistration(
        DEFAULT_SW_TIMEOUT_MS,
      );
      if (swRes.status !== "ready") {
        this.cachedSwRegistration = null;
        this.updateState({
          capability:
            swRes.status === "sw_inactive_in_dev"
              ? "sw_inactive_in_dev"
              : "unsupported",
          capabilityMessage: swRes.message,
          isSubscribedOnThisDevice: false,
          permission,
          vapidPublicKey,
          devices,
          preferences,
          currentDeviceId: deviceId,
          currentAppOrigin,
          isPrefetching: false,
        });
        return this.state;
      }

      this.cachedSwRegistration = swRes.registration;

      let browserSub: PushSubscription | null = null;
      try {
        browserSub = await swRes.registration.pushManager.getSubscription();
      } catch {
        browserSub = null;
      }

      // Check if browser holds a valid subscription AND matches a server device or needs silent VAPID key rotation
      let isSubscribedOnThisDevice = false;
      if (browserSub && permission === "granted") {
        const subKey = extractSubscriptionServerKeyB64Url(browserSub);
        const keyMatchesServer =
          !vapidPublicKey || !subKey || subKey === vapidPublicKey;

        const matchingServerDevice = deviceId
          ? devices.find((d) => d.deviceId === deviceId)
          : undefined;

        if (!keyMatchesServer && vapidPublicKey && deviceId) {
          // VAPID key rotated on server: re-subscribe silently since permission is already granted
          const rotated = await this.rotateAndSyncGrantedSubscription(
            swRes.registration,
            browserSub,
            vapidPublicKey,
            deviceId,
            preferences,
          );
          if (rotated) {
            isSubscribedOnThisDevice = true;
            devices = rotated.devices;
          }
        } else if (matchingServerDevice) {
          isSubscribedOnThisDevice = matchingServerDevice.preferences.enabled;
        }
      }

      this.updateState({
        capability: "ready",
        capabilityMessage: null,
        isSubscribedOnThisDevice,
        permission,
        vapidPublicKey,
        devices,
        preferences,
        currentDeviceId: deviceId,
        currentAppOrigin,
        isPrefetching: false,
      });

      return this.state;
    })();

    this.prefetchInFlight = work;
    try {
      return await work;
    } finally {
      if (this.prefetchInFlight === work) {
        this.prefetchInFlight = null;
      }
    }
  }

  private async rotateAndSyncGrantedSubscription(
    registration: ServiceWorkerRegistration,
    oldSub: PushSubscription,
    nextVapidPublicKey: string,
    deviceId: string,
    preferences: NotificationPreferences,
  ): Promise<{ readonly devices: readonly PushDeviceSummary[] } | null> {
    try {
      await oldSub.unsubscribe().catch(() => undefined);
      const nextSub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeBase64UrlToUint8Array(nextVapidPublicKey),
      });
      const json = nextSub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        return null;
      }
      const deviceLabel = detectPushDeviceLabel();
      const appOrigin = window.location.origin;

      const res = await rpcClient.api.v1.push.subscribe.$post({
        json: {
          deviceId,
          deviceLabel,
          appOrigin,
          vapidPublicKeyUsed: nextVapidPublicKey,
          subscription: {
            endpoint: json.endpoint,
            expirationTime: json.expirationTime ?? null,
            keys: {
              p256dh: json.keys.p256dh,
              auth: json.keys.auth,
            },
          },
          preferences,
        },
      });
      if (res.status !== 200) return null;

      await setActivePushRegistrationMeta({
        deviceId,
        deviceLabel,
        appOrigin,
        vapidPublicKeyUsed: nextVapidPublicKey,
        preferences,
        updatedAt: Date.now(),
      });

      const statusRes = await rpcClient.api.v1.push.status.$get();
      if (statusRes.status === 200) {
        const data = await statusRes.json();
        return { devices: data.devices };
      }
      return { devices: this.state.devices };
    } catch {
      return null;
    }
  }

  /**
   * Activates Web Push on the current device.
   * Uses prefetched `cachedSwRegistration` & `vapidPublicKey` so `Notification.requestPermission()`
   * runs immediately in the iOS Safari tap gesture without preceding network latency.
   */
  async enablePushOnCurrentDevice(
    desiredPreferences?: NotificationPreferences,
  ): Promise<PushActionResult<{ readonly scheduledRemindersCount: number }>> {
    const baseEnv = this.evaluateBaseEnvironment();
    if (!baseEnv.ok) {
      this.updateState({
        capability: baseEnv.capability,
        capabilityMessage: baseEnv.message,
      });
      return {
        ok: false,
        message: baseEnv.message ?? "Thiết bị chưa sẵn sàng bật chuông.",
      };
    }

    // Step 1 (IMMEDIATE inside user gesture!): Request permission before ANY network await
    let permission: NotificationPermission = Notification.permission;
    if (permission === "default") {
      try {
        permission = await Notification.requestPermission();
      } catch {
        permission = Notification.permission;
      }
    }

    this.updateState({ permission });
    if (permission !== "granted") {
      const deniedMsg =
        permission === "denied"
          ? "Quyền thông báo bị từ chối. Hãy bật lại trong Cài đặt trình duyệt / iOS."
          : "Bạn chưa cấp quyền thông báo cho Tanage.";
      this.updateState({
        capability: permission === "denied" ? "permission_denied" : "ready",
        capabilityMessage: permission === "denied" ? deniedMsg : null,
        lastError: deniedMsg,
      });
      return { ok: false, message: deniedMsg };
    }

    // Step 2: Use prefetched SW registration & VAPID key (or fetch if not yet prefetched)
    let registration = this.cachedSwRegistration;
    if (!registration) {
      const swRes = await resolveActiveServiceWorkerRegistration(
        DEFAULT_SW_TIMEOUT_MS,
      );
      if (swRes.status !== "ready") {
        this.updateState({
          capability:
            swRes.status === "sw_inactive_in_dev"
              ? "sw_inactive_in_dev"
              : "unsupported",
          capabilityMessage: swRes.message,
          lastError: swRes.message,
        });
        return { ok: false, message: swRes.message };
      }
      registration = swRes.registration;
      this.cachedSwRegistration = registration;
    }

    let vapidPublicKey = this.state.vapidPublicKey;
    if (!vapidPublicKey) {
      try {
        const keyRes = await rpcClient.api.v1.push["vapid-public-key"].$get();
        if (keyRes.status === 200) {
          const data = await keyRes.json();
          vapidPublicKey = data.vapidPublicKey;
          this.updateState({ vapidPublicKey });
        }
      } catch {
        // Handled below
      }
    }

    if (!vapidPublicKey) {
      const msg =
        "Không lấy được khóa công khai VAPID từ máy chủ. Kiểm tra cổng API Tanage.";
      this.updateState({ lastError: msg });
      return { ok: false, message: msg };
    }

    // Step 3: Subscribe or rotate VAPID subscription in PushManager
    let browserSub: PushSubscription;
    try {
      const existing = await registration.pushManager.getSubscription();
      const existingKey = existing
        ? extractSubscriptionServerKeyB64Url(existing)
        : null;

      if (existing && (!existingKey || existingKey === vapidPublicKey)) {
        browserSub = existing;
      } else {
        if (existing) {
          await existing.unsubscribe().catch(() => undefined);
        }
        browserSub = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeBase64UrlToUint8Array(vapidPublicKey),
        });
      }
    } catch (error) {
      const msg =
        error instanceof Error && error.name === "NotAllowedError"
          ? "Trình duyệt từ chối đăng ký Push (NotAllowedError). Hãy thử bấm lại nút bật chuông."
          : "Không thể tạo đăng ký Push trên trình duyệt. Kiểm tra kết nối mạng hoặc quyền thông báo.";
      this.updateState({ lastError: msg });
      return { ok: false, message: msg };
    }

    const subJson = browserSub.toJSON();
    const p256dh = subJson.keys?.p256dh;
    const auth = subJson.keys?.auth;
    if (!subJson.endpoint || !p256dh || !auth) {
      const msg = "Trình duyệt trả về khóa mã hóa Push không đầy đủ.";
      this.updateState({ lastError: msg });
      return { ok: false, message: msg };
    }

    const deviceId = await getOrCreateDeviceId();
    const deviceLabel = detectPushDeviceLabel();
    const appOrigin = window.location.origin;
    const nextPrefs: NotificationPreferences = {
      ...(desiredPreferences ?? this.state.preferences),
      enabled: true,
    };

    // Step 4: Register with server `/api/v1/push/subscribe` (bound to `appOrigin`)
    try {
      const res = await rpcClient.api.v1.push.subscribe.$post({
        json: {
          deviceId,
          deviceLabel,
          appOrigin,
          vapidPublicKeyUsed: vapidPublicKey,
          subscription: {
            endpoint: subJson.endpoint,
            expirationTime: subJson.expirationTime ?? null,
            keys: { p256dh, auth },
          },
          preferences: nextPrefs,
        },
      });

      if (res.status !== 200) {
        const errBody = await res.json().catch(() => null);
        const errMsg =
          errBody && "error" in errBody
            ? errBody.error.message
            : `Đăng ký chuông thất bại (HTTP ${res.status}).`;
        this.updateState({ lastError: errMsg });
        return { ok: false, message: errMsg, statusCode: res.status };
      }

      const data = await res.json();

      // Mirror registration metadata into TanageVaultDB.appMeta for `sw.ts` pushsubscriptionchange
      await setActivePushRegistrationMeta({
        deviceId,
        deviceLabel,
        appOrigin,
        vapidPublicKeyUsed: vapidPublicKey,
        preferences: nextPrefs,
        updatedAt: Date.now(),
      });

      // Refresh device list for this user
      const nextDevices = [
        data.device,
        ...this.state.devices.filter((d) => d.deviceId !== data.device.deviceId),
      ];

      this.updateState({
        capability: "ready",
        capabilityMessage: null,
        isSubscribedOnThisDevice: true,
        devices: nextDevices,
        preferences: nextPrefs,
        currentDeviceId: deviceId,
        currentAppOrigin: appOrigin,
        lastError: null,
      });

      return {
        ok: true,
        message:
          data.scheduledRemindersCount > 0
            ? `Đã bật chuông cá nhân · Đã xếp lịch ${data.scheduledRemindersCount} nhắc lịch sắp tới.`
            : "Đã bật chuông thông báo cá nhân trên thiết bị này.",
        data: { scheduledRemindersCount: data.scheduledRemindersCount },
      };
    } catch {
      const msg = "Không thể kết nối máy chủ Tanage để lưu đăng ký chuông.";
      this.updateState({ lastError: msg });
      return { ok: false, message: msg };
    }
  }

  async updatePreferences(
    nextPreferences: NotificationPreferences,
  ): Promise<PushActionResult<{ readonly rescheduledRemindersCount: number }>> {
    const previousPrefs = this.state.preferences;
    this.updateState({ preferences: nextPreferences, lastError: null });

    try {
      const res = await rpcClient.api.v1.push.preferences.$patch({
        json: {
          preferences: nextPreferences,
        },
      });

      if (res.status !== 200) {
        const errBody = await res.json().catch(() => null);
        const errMsg =
          errBody && "error" in errBody
            ? errBody.error.message
            : "Không thể cập nhật tùy chọn thông báo.";
        this.updateState({ preferences: previousPrefs, lastError: errMsg });
        return { ok: false, message: errMsg, statusCode: res.status };
      }

      const data = await res.json();

      const existingMeta = await getActivePushRegistrationMeta().catch(
        () => null,
      );
      if (existingMeta) {
        await setActivePushRegistrationMeta({
          ...existingMeta,
          preferences: data.preferences,
          updatedAt: Date.now(),
        });
      }

      this.updateState({
        preferences: data.preferences,
        isSubscribedOnThisDevice:
          this.state.isSubscribedOnThisDevice && data.preferences.enabled,
        devices: this.state.devices.map((d) => ({
          ...d,
          preferences: data.preferences,
        })),
      });

      return {
        ok: true,
        message: "Đã cập nhật tùy chọn nhắc lịch cá nhân.",
        data: { rescheduledRemindersCount: data.rescheduledRemindersCount },
      };
    } catch {
      this.updateState({
        preferences: previousPrefs,
        lastError: "Mất kết nối máy chủ khi lưu tùy chọn thông báo.",
      });
      return {
        ok: false,
        message: "Mất kết nối máy chủ khi lưu tùy chọn thông báo.",
      };
    }
  }

  async disablePushOnCurrentDevice(): Promise<PushActionResult> {
    const result = await unsubscribeCurrentDevicePush({ timeoutMs: 4_000 });
    await this.prefetchPrerequisites().catch(() => undefined);
    return {
      ok: result.ok,
      message: result.ok
        ? "Đã tắt và gỡ chuông thông báo khỏi thiết bị này."
        : "Đã gỡ đăng ký cục bộ trên trình duyệt.",
    };
  }

  async triggerTestBell(
    delaySeconds: 0 | 6,
    targetTab: PillarTabId,
  ): Promise<
    PushActionResult<{
      readonly runAtMs: number;
      readonly activeDevicesCount: number;
    }>
  > {
    try {
      const res = await rpcClient.api.v1.push["test-bell"].$post({
        json: {
          delaySeconds,
          targetTab,
        },
      });

      if (res.status === 429) {
        const errBody = await res.json();
        const retryAfterRaw = res.headers.get("retry-after");
        const retryAfterSec = retryAfterRaw
          ? Number.parseInt(retryAfterRaw, 10)
          : undefined;
        return {
          ok: false,
          statusCode: 429,
          retryAfterSec: Number.isFinite(retryAfterSec)
            ? retryAfterSec
            : undefined,
          message: errBody.error.message,
        };
      }

      if (res.status !== 200) {
        const errBody = await res.json().catch(() => null);
        const errMsg =
          errBody && "error" in errBody
            ? errBody.error.message
            : `Không thể gửi chuông thử (HTTP ${res.status}).`;
        return { ok: false, statusCode: res.status, message: errMsg };
      }

      const data = await res.json();
      return {
        ok: true,
        message:
          delaySeconds === 6
            ? "Đã hẹn chuông sau 6 giây — hãy khóa màn hình ngay để kiểm tra!"
            : "Đã gửi chuông thử ngay tới các thiết bị của bạn.",
        data: {
          runAtMs: data.runAtMs,
          activeDevicesCount: data.activeDevicesCount,
        },
      };
    } catch {
      return {
        ok: false,
        message: "Không thể kết nối máy chủ Tanage để gửi chuông thử.",
      };
    }
  }
}

export const pushManagerClient = new PushManagerClient();

export function usePushClientState(): PushClientSnapshot {
  return useSyncExternalStore(
    pushManagerClient.subscribe,
    pushManagerClient.getSnapshot,
    pushManagerClient.getSnapshot,
  );
}

/**
 * Client-Side Lock 1 for Double-Lock Sign-Out:
 * Runs BEFORE `authClient.signOut()` while the HttpOnly session cookie is still alive:
 * 1. Calls `DELETE /api/v1/push/unsubscribe` (bounded by `timeoutMs`)
 * 2. Unsubscribes the browser's `PushSubscription` directly
 * 3. Deletes `activePushRegistrationMeta` from `TanageVaultDB.appMeta` and clears app badge
 */
export async function unsubscribeCurrentDevicePush(
  options: { readonly timeoutMs?: number } = {},
): Promise<{ readonly ok: boolean; readonly unsubscribedBrowser: boolean }> {
  const timeoutMs = Math.max(500, options.timeoutMs ?? 2_500);
  let unsubscribedBrowser = false;
  let serverDeleted = false;

  const work = (async () => {
    const deviceId = await getOrCreateDeviceId().catch(() => undefined);
    let endpoint: string | undefined;
    let browserSub: PushSubscription | null = null;

    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg?.pushManager) {
          browserSub = await reg.pushManager.getSubscription();
          endpoint = browserSub?.endpoint;
        }
      } catch {
        browserSub = null;
      }
    }

    if (deviceId || endpoint) {
      const controller = new AbortController();
      const abortTimer = window.setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch("/api/v1/push/unsubscribe", {
          method: "DELETE",
          credentials: "include",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            ...(deviceId ? { "x-tanage-device-id": deviceId } : {}),
          },
          body: JSON.stringify({
            ...(deviceId ? { deviceId } : {}),
            ...(endpoint ? { endpoint } : {}),
          }),
        });
        serverDeleted = res.ok;
      } catch {
        // Offline or timeout — server-side `/sign-out` hook serves as Lock 2
      } finally {
        window.clearTimeout(abortTimer);
      }
    }

    if (browserSub) {
      try {
        unsubscribedBrowser = await browserSub.unsubscribe();
      } catch {
        unsubscribedBrowser = false;
      }
    }

    await setActivePushRegistrationMeta(null).catch(() => undefined);
    await clearAppBadgeSafe();
    pushManagerClient.resetForSignOut();
  })();

  let outerTimer: number | null = null;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      outerTimer = window.setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (outerTimer !== null) {
    window.clearTimeout(outerTimer);
  }

  return { ok: serverDeleted || unsubscribedBrowser, unsubscribedBrowser };
}

/* ============================================================================
 * Server Executive Digest RPC Helpers (`GET /api/v1/brain/digest` & `send-now`)
 * ========================================================================== */

export async function fetchServerExecutiveDigest(): Promise<ServerExecutiveDigest | null> {
  const res = await rpcClient.api.v1.brain.digest.$get();
  if (res.status !== 200) {
    return null;
  }
  const data = await res.json();
  return data.digest;
}

export async function sendWeeklyDigestNow(): Promise<
  PushActionResult<{ readonly activeDevicesCount: number }>
> {
  try {
    const res = await rpcClient.api.v1.brain.digest["send-now"].$post();

    if (res.status === 429) {
      const errBody = await res.json();
      return {
        ok: false,
        statusCode: 429,
        message: errBody.error.message,
      };
    }

    if (res.status !== 200) {
      const errBody = await res.json().catch(() => null);
      const errMsg =
        errBody && "error" in errBody
          ? errBody.error.message
          : `Không thể gửi bản tổng kết tuần (HTTP ${res.status}).`;
      return { ok: false, statusCode: res.status, message: errMsg };
    }

    const data = await res.json();
    return {
      ok: true,
      message: `Đã gửi bản tổng kết tuần tới ${data.activeDevicesCount} thiết bị cá nhân của bạn.`,
      data: { activeDevicesCount: data.activeDevicesCount },
    };
  } catch {
    return {
      ok: false,
      message: "Không thể kết nối máy chủ để gửi bản tổng kết tuần.",
    };
  }
}
