/// <reference lib="webworker" />

import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { clientsClaim } from "workbox-core";
import { ExpirationPlugin } from "workbox-expiration";
import * as navigationPreload from "workbox-navigation-preload";
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  matchPrecache,
  precacheAndRoute,
} from "workbox-precaching";
import type { PrecacheEntry } from "workbox-precaching";
import {
  NavigationRoute,
  registerRoute,
  setCatchHandler,
} from "workbox-routing";
import { CacheFirst } from "workbox-strategies";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
};

declare const __TANAGE_BUILD_ID__: string;

const SW_LIFECYCLE_CHANNEL = "tanage:sw-lifecycle";
const STATIC_MEDIA_CACHE = "tanage-static-media-v1";
const TANAGE_IDB_NAME = "TanageVaultDB";
const TANAGE_APP_META_STORE = "appMeta";
const ACTIVE_PUSH_META_KEY = "activePushRegistrationMeta";

interface SkipWaitingMessage {
  readonly type: "SKIP_WAITING";
}

interface DeclarativeNotificationDataLike {
  readonly targetPath?: string;
  readonly kind?: string;
  readonly entityId?: string;
  readonly eventId?: string;
}

interface DeclarativeNotificationLike {
  readonly title?: string;
  readonly lang?: string;
  readonly dir?: NotificationDirection;
  readonly body?: string;
  readonly navigate?: string;
  readonly tag?: string;
  readonly icon?: string;
  readonly badge?: string;
  readonly app_badge?: number;
  readonly data?: DeclarativeNotificationDataLike;
}

interface DeclarativePushEnvelopeLike {
  readonly web_push?: number;
  readonly app_badge?: number;
  readonly mutable?: boolean;
  readonly notification?: DeclarativeNotificationLike;
}

interface PushEventWithDeclarativeFallback extends PushEvent {
  readonly notification?: DeclarativeNotificationLike;
}

interface PushSubscriptionChangeEventLike extends ExtendableEvent {
  readonly oldSubscription?: PushSubscription | null;
  readonly newSubscription?: PushSubscription | null;
}

interface StoredActivePushRegistrationMeta {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly appOrigin: string;
  readonly vapidPublicKeyUsed: string;
  readonly preferences: {
    readonly enabled: boolean;
    readonly preClassLeadMinutes: 10 | 15 | 30;
    readonly pomodoroPushEnabled: boolean;
    readonly deadlineAndTuitionAlerts: boolean;
    readonly weeklySundayDigest: boolean;
    readonly quietHours: {
      readonly enabled: boolean;
      readonly startHm: string;
      readonly endHm: string;
    };
  };
}

function isSkipWaitingMessage(value: unknown): value is SkipWaitingMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value as { readonly type?: unknown }).type === "SKIP_WAITING"
  );
}

function isSameOriginClientSource(
  source: ExtendableMessageEvent["source"],
): boolean {
  if (source === null || !("url" in source) || typeof source.url !== "string") {
    return false;
  }
  try {
    return new URL(source.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function isPresignedOrMediaUrl(url: URL): boolean {
  if (url.pathname.startsWith("/api/v1/media/")) {
    return true;
  }
  if (
    url.searchParams.has("X-Amz-Signature") ||
    url.searchParams.has("X-Amz-Algorithm")
  ) {
    return true;
  }
  const href = url.href;
  return (
    href.includes("X-Amz-Signature") || href.includes("X-Amz-Algorithm")
  );
}

function isStreamOrAuthPath(request: Request, url: URL): boolean {
  if (isPresignedOrMediaUrl(url)) {
    return true;
  }
  const acceptHeader = (request.headers.get("accept") ?? "").toLowerCase();
  if (acceptHeader.includes("text/event-stream")) {
    return true;
  }
  return (
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/auth/") ||
    url.pathname.startsWith("/api/v1/media/") ||
    url.pathname.startsWith("/api/v1/") ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/__/") ||
    url.pathname.includes("/oauth") ||
    url.pathname.includes("/passkey") ||
    url.pathname.includes("/token")
  );
}

function decodeBase64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLength);
  const raw = atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function readActivePushMetaFromIdb(): Promise<StoredActivePushRegistrationMeta | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }

    try {
      const openReq = indexedDB.open(TANAGE_IDB_NAME);
      openReq.onerror = () => resolve(null);
      openReq.onsuccess = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(TANAGE_APP_META_STORE)) {
          db.close();
          resolve(null);
          return;
        }
        try {
          const tx = db.transaction(TANAGE_APP_META_STORE, "readonly");
          const store = tx.objectStore(TANAGE_APP_META_STORE);
          const getReq = store.get(ACTIVE_PUSH_META_KEY);
          getReq.onerror = () => {
            db.close();
            resolve(null);
          };
          getReq.onsuccess = () => {
            const row = getReq.result as
              | { readonly key?: string; readonly value?: unknown }
              | undefined;
            db.close();
            const val = row?.value;
            if (typeof val !== "object" || val === null) {
              resolve(null);
              return;
            }
            const meta = val as Partial<StoredActivePushRegistrationMeta>;
            if (
              typeof meta.deviceId === "string" &&
              meta.deviceId.length >= 4 &&
              typeof meta.deviceLabel === "string" &&
              typeof meta.appOrigin === "string" &&
              typeof meta.vapidPublicKeyUsed === "string" &&
              meta.vapidPublicKeyUsed.length >= 40 &&
              typeof meta.preferences === "object" &&
              meta.preferences !== null
            ) {
              resolve(meta as StoredActivePushRegistrationMeta);
              return;
            }
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      };
    } catch {
      resolve(null);
    }
  });
}

function extractRelativeTargetPath(rawTarget: unknown): string {
  if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
    return "/?tab=routine";
  }
  const trimmed = rawTarget.trim();
  try {
    const parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin === self.location.origin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/?tab=routine";
    }
  } catch {
    // Fall through to safe path normalization
  }
  return trimmed.startsWith("/") ? trimmed : "/?tab=routine";
}

function normalizeNotificationPayload(
  event: PushEventWithDeclarativeFallback,
): {
  readonly title: string;
  readonly body: string;
  readonly lang: string;
  readonly dir: NotificationDirection;
  readonly icon: string;
  readonly badge: string;
  readonly tag?: string;
  readonly appBadge?: number;
  readonly targetPath: string;
  readonly kind: string;
  readonly entityId?: string;
  readonly eventId: string;
} {
  let envelope: DeclarativePushEnvelopeLike | null = null;

  if (event.data) {
    try {
      const parsed = event.data.json() as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        envelope = parsed as DeclarativePushEnvelopeLike;
      }
    } catch {
      try {
        const text = event.data.text();
        if (text && text.trim().length > 0) {
          envelope = {
            web_push: 8030,
            notification: {
              title: "Tanage Personal OS",
              body: text.trim().slice(0, 300),
            },
          };
        }
      } catch {
        envelope = null;
      }
    }
  } else if (event.notification && typeof event.notification === "object") {
    envelope = {
      web_push: 8030,
      app_badge: event.notification.app_badge,
      notification: event.notification,
    };
  }

  const notif = envelope?.notification;
  const title =
    typeof notif?.title === "string" && notif.title.trim().length > 0
      ? notif.title.trim().slice(0, 120)
      : "Tanage Personal OS";
  const body =
    typeof notif?.body === "string" && notif.body.trim().length > 0
      ? notif.body.trim().slice(0, 380)
      : "Bạn có một nhắc lịch cá nhân mới từ Tanage.";
  const lang =
    typeof notif?.lang === "string" && notif.lang.trim().length > 0
      ? notif.lang
      : "vi-VN";
  const dir: NotificationDirection =
    notif?.dir === "rtl" || notif?.dir === "auto" || notif?.dir === "ltr"
      ? notif.dir
      : "ltr";

  const icon =
    typeof notif?.icon === "string" && notif.icon.trim().length > 0
      ? notif.icon
      : `${self.location.origin}/pwa-192x192.png`;
  const badge =
    typeof notif?.badge === "string" && notif.badge.trim().length > 0
      ? notif.badge
      : `${self.location.origin}/pwa-monochrome-badge.png`;

  const rawBadge =
    typeof envelope?.app_badge === "number"
      ? envelope.app_badge
      : typeof notif?.app_badge === "number"
        ? notif.app_badge
        : undefined;
  const appBadge =
    typeof rawBadge === "number" && Number.isFinite(rawBadge) && rawBadge >= 0
      ? Math.floor(rawBadge)
      : undefined;

  const targetPath = extractRelativeTargetPath(
    notif?.data?.targetPath ?? notif?.navigate,
  );
  const kind =
    typeof notif?.data?.kind === "string" && notif.data.kind.length > 0
      ? notif.data.kind
      : "test_bell";
  const entityId =
    typeof notif?.data?.entityId === "string" && notif.data.entityId.length > 0
      ? notif.data.entityId
      : undefined;
  const eventId =
    typeof notif?.data?.eventId === "string" && notif.data.eventId.length > 0
      ? notif.data.eventId
      : `sw-${Date.now()}`;
  const tag =
    typeof notif?.tag === "string" && notif.tag.trim().length > 0
      ? notif.tag.trim().slice(0, 64)
      : undefined;

  return {
    title,
    body,
    lang,
    dir,
    icon,
    badge,
    tag,
    appBadge,
    targetPath,
    kind,
    entityId,
    eventId,
  };
}

// 1. Precache Vite App Shell & purge outdated Workbox caches
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// 2. Claim open clients once activated (non-disruptive prompt flow waits for SKIP_WAITING)
clientsClaim();

// 3. Enable Navigation Preload during activate on supported browsers
navigationPreload.enable();

// 4. Offline-First SPA Navigation Route (serves / and shortcuts /?tab=... from precache)
// Strictly denies /api/*, internal /__* routes, and missing static file extensions (404)
const boundShellHandler = createHandlerBoundToURL("/index.html");
const navigationRoute = new NavigationRoute(
  async (options) => {
    const fetchEvent = options.event;
    if ("preloadResponse" in fetchEvent && fetchEvent.preloadResponse) {
      fetchEvent.waitUntil(
        Promise.resolve(fetchEvent.preloadResponse).catch(() => undefined),
      );
    }
    return boundShellHandler(options);
  },
  {
    denylist: [
      /^\/api\/auth\//,
      /^\/api\/v1\/media\//,
      /^\/api\/v1\//,
      /^\/api(\/|$)/,
      /^\/__\//,
      /X-Amz-Signature/i,
      /X-Amz-Algorithm/i,
      /\/[^/?]+\.[^/]+$/,
    ],
  },
);
registerRoute(navigationRoute);

// 5. Safe Same-Origin Runtime Caching: ONLY static fonts & images (never /api/*, never opaque status 0)
// Business/domain data & auth tokens are strictly excluded and owned by IndexedDB (Layer 3)
registerRoute(
  ({ url, request }) => {
    if (request.method !== "GET") {
      return false;
    }
    if (url.origin !== self.location.origin) {
      return false;
    }
    if (isStreamOrAuthPath(request, url)) {
      return false;
    }
    return request.destination === "font" || request.destination === "image";
  },
  new CacheFirst({
    cacheName: STATIC_MEDIA_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({
        maxEntries: 60,
        maxAgeSeconds: 30 * 24 * 60 * 60,
        purgeOnQuotaError: true,
      }),
    ],
  }),
);

// 6. Safe Catch Handler: only fallback to precached /index.html for non-API navigations
setCatchHandler(async ({ request }) => {
  const url = new URL(request.url);
  if (isStreamOrAuthPath(request, url)) {
    return Response.error();
  }
  if (
    request.mode === "navigate" &&
    url.origin === self.location.origin &&
    !url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/__/") &&
    !/\/[^/?]+\.[^/]+$/.test(url.pathname)
  ) {
    const cachedShell = await matchPrecache("/index.html");
    if (cachedShell) {
      return cachedShell;
    }
  }
  return Response.error();
});

// 7. Controlled Prompt-for-Update Handshake (only skipWaiting on validated SKIP_WAITING)
self.addEventListener("message", (event: ExtendableMessageEvent) => {
  if (!isSkipWaitingMessage(event.data)) {
    return;
  }
  if (!isSameOriginClientSource(event.source)) {
    return;
  }
  event.waitUntil(self.skipWaiting());
});

// 8. Notify background tabs via BroadcastChannel after activation
self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(
    Promise.resolve().then(() => {
      if (typeof BroadcastChannel === "undefined") {
        return;
      }
      try {
        const channel = new BroadcastChannel(SW_LIFECYCLE_CHANNEL);
        channel.postMessage({
          type: "SW_ACTIVATED",
          buildId: __TANAGE_BUILD_ID__,
          activatedAt: Date.now(),
        });
        channel.close();
      } catch {
        // Silently ignore BroadcastChannel failures in restricted contexts
      }
    }),
  );
});

// 9. Layer 6 Cross-OS Declarative Web Push (8030) Event Handler
// Always calls `showNotification(..., { silent: false })` so WebKit/Chromium never penalize silent pushes.
self.addEventListener("push", (rawEvent: PushEvent) => {
  const event = rawEvent as PushEventWithDeclarativeFallback;
  event.waitUntil(
    (async () => {
      const normalized = normalizeNotificationPayload(event);

      if (
        normalized.appBadge !== undefined &&
        typeof self.navigator.setAppBadge === "function"
      ) {
        try {
          await self.navigator.setAppBadge(normalized.appBadge);
        } catch {
          // Ignore Badging API restrictions
        }
      }

      const showOptions: NotificationOptions = {
        body: normalized.body,
        lang: normalized.lang,
        dir: normalized.dir,
        icon: normalized.icon,
        badge: normalized.badge,
        silent: false,
        ...(normalized.tag ? { tag: normalized.tag } : {}),
        data: {
          targetPath: normalized.targetPath,
          kind: normalized.kind,
          ...(normalized.entityId ? { entityId: normalized.entityId } : {}),
          eventId: normalized.eventId,
        },
      };

      await self.registration.showNotification(normalized.title, showOptions);
    })(),
  );
});

// 10. Layer 6 Notification Click Handler (Focus existing PWA window + post TANAGE_PUSH_NAVIGATE, or openWindow)
self.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();

  const rawData = (event.notification.data ?? {}) as {
    readonly targetPath?: unknown;
    readonly eventId?: unknown;
  };
  const targetPath = extractRelativeTargetPath(rawData.targetPath);
  const targetUrl = new URL(targetPath, self.location.origin).toString();
  const eventId =
    typeof rawData.eventId === "string" ? rawData.eventId : undefined;

  event.waitUntil(
    (async () => {
      if (typeof self.navigator.clearAppBadge === "function") {
        try {
          await self.navigator.clearAppBadge();
        } catch {
          // Non-critical
        }
      }

      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const sameOriginClient = windowClients.find((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });

      if (sameOriginClient) {
        sameOriginClient.postMessage({
          type: "TANAGE_PUSH_NAVIGATE",
          targetPath,
          targetUrl,
          eventId,
        });
        if (typeof sameOriginClient.focus === "function") {
          await sameOriginClient.focus().catch(() => undefined);
        }
        return;
      }

      await self.clients.openWindow(targetUrl);
    })(),
  );
});

// 11. Layer 6 Push Subscription Renewal (`pushsubscriptionchange`)
// Reads `activePushRegistrationMeta` from IndexedDB (`TanageVaultDB.appMeta`) and re-syncs
// cleanly with `/api/v1/push/subscribe` using `credentials: "include"`.
self.addEventListener("pushsubscriptionchange", (rawEvent: Event) => {
  const event = rawEvent as PushSubscriptionChangeEventLike;

  event.waitUntil(
    (async () => {
      const meta = await readActivePushMetaFromIdb();
      if (!meta || !meta.preferences.enabled) {
        // User signed out or disabled push — do NOT silently resubscribe
        return;
      }

      let nextSub = event.newSubscription ?? null;
      if (!nextSub) {
        try {
          const applicationServerKey = decodeBase64UrlToUint8Array(
            meta.vapidPublicKeyUsed,
          );
          nextSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey,
          });
        } catch {
          return;
        }
      }

      const json = nextSub.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!json.endpoint || !p256dh || !auth) {
        return;
      }

      try {
        await fetch("/api/v1/push/subscribe", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "x-tanage-device-id": meta.deviceId,
          },
          body: JSON.stringify({
            deviceId: meta.deviceId,
            deviceLabel: meta.deviceLabel,
            appOrigin: meta.appOrigin || self.location.origin,
            vapidPublicKeyUsed: meta.vapidPublicKeyUsed,
            subscription: {
              endpoint: json.endpoint,
              expirationTime: json.expirationTime ?? null,
              keys: { p256dh, auth },
            },
            preferences: meta.preferences,
          }),
        });
      } catch {
        // Transient offline renewal will be reconciled on next foreground open
      }
    })(),
  );
});
