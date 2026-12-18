import { Hono } from "hono";
import {
  TestPushBellRequestSchema,
  UnsubscribePushDeviceRequestSchema,
  UpdatePushPreferencesRequestSchema,
  UpsertPushDeviceRequestSchema,
} from "../../shared/contracts";
import type {
  ApiErrorEnvelope,
  PushPreferencesResponse,
  PushStatusResponse,
  PushSubscribeResponse,
  PushUnsubscribeResponse,
  TestPushBellResponse,
  VapidPublicKeyResponse,
} from "../../shared/contracts";
import {
  buildPomodoroAlarmDedupeKey,
  buildTestBellDedupeKey,
} from "../domain/executive-brain";
import {
  cancelScheduledRemindersForUser,
  resolveEffectiveUserPreferences,
  syncUserRemindersForUser,
  toPushDeviceSummary,
} from "../domain/reminder-scheduler";
import { createRequireSessionMiddleware } from "../middleware/require-auth";
import { tanageValidator } from "../middleware/tanage-validator";
import type { ApiDeps, TanageAppEnv } from "../ports";

const TEST_BELL_MAX_REQUESTS = 5;
const TEST_BELL_WINDOW_MS = 10 * 60_000;

function normalizeHttpOrigin(rawOrigin: string): string | null {
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Strictly Per-User Personal Web Push Routes (`/api/v1/push`):
 * - Every authenticated route derives `userId` strictly from the verified session (`authUser.id`).
 * - `POST /subscribe` enforces `appOrigin` allowlist against `trustedOrigins` (anti-Open-Redirect).
 * - `POST /test-bell` is protected by cross-process `DurableRateLimiter` (5 / 10m per account).
 */
export function createPushRoutes(deps: ApiDeps) {
  const requireSession = createRequireSessionMiddleware(deps);

  return new Hono<TanageAppEnv>()
    .get("/vapid-public-key", (c) => {
      const payload: VapidPublicKeyResponse = {
        ok: true,
        vapidPublicKey: deps.pushGateway.getVapidPublicKey(),
        declarativeWebPush: 8030,
      };
      return c.json(payload, 200);
    })
    .get("/status", requireSession, async (c) => {
      const authUser = c.get("authUser");
      const devices = await deps.pushStore.listByUser(authUser.id);
      const effectivePreferences = resolveEffectiveUserPreferences(devices);

      const payload: PushStatusResponse = {
        ok: true,
        vapidPublicKey: deps.pushGateway.getVapidPublicKey(),
        devices: devices.map(toPushDeviceSummary),
        effectivePreferences,
      };
      return c.json(payload, 200);
    })
    .post(
      "/subscribe",
      requireSession,
      tanageValidator("json", UpsertPushDeviceRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const authUser = c.get("authUser");
        const requestId = c.get("requestId");

        const normalizedOrigin = normalizeHttpOrigin(body.appOrigin);
        const trustedOrigins = new Set<string>(
          deps.authGateway.getTrustedOrigins(),
        );

        if (!normalizedOrigin || !trustedOrigins.has(normalizedOrigin)) {
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message:
                "Nguồn ứng dụng (appOrigin) không nằm trong danh sách trustedOrigins được máy chủ cho phép.",
              requestId,
            },
          };
          return c.json(err, 400);
        }

        const serverVapidKey = deps.pushGateway.getVapidPublicKey();
        if (body.vapidPublicKeyUsed !== serverVapidKey) {
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message:
                "Khóa VAPID của trình duyệt đã cũ so với máy chủ. Vui lòng tải lại khóa và đăng ký chuông lại.",
              requestId,
            },
          };
          return c.json(err, 400);
        }

        const saved = await deps.pushStore.upsertSubscription({
          endpoint: body.subscription.endpoint,
          userId: authUser.id,
          deviceId: body.deviceId,
          deviceLabel: body.deviceLabel,
          appOrigin: normalizedOrigin,
          p256dh: body.subscription.keys.p256dh,
          auth: body.subscription.keys.auth,
          vapidPublicKey: body.vapidPublicKeyUsed,
          preferences: body.preferences,
        });

        const scheduledRemindersCount = await syncUserRemindersForUser(
          deps,
          authUser.id,
        );

        const payload: PushSubscribeResponse = {
          ok: true,
          device: toPushDeviceSummary(saved),
          scheduledRemindersCount,
        };
        return c.json(payload, 200);
      },
    )
    .patch(
      "/preferences",
      requireSession,
      tanageValidator("json", UpdatePushPreferencesRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const authUser = c.get("authUser");

        const updatedDevicesCount = await deps.pushStore.updatePreferences(
          authUser.id,
          body.preferences,
          body.deviceId,
        );

        // Immediately clear stale reminder timings before rescheduling under new leadTime / quietHours / enabled
        await cancelScheduledRemindersForUser(deps.jobQueue, authUser.id);
        if (
          !body.preferences.enabled ||
          !body.preferences.pomodoroPushEnabled
        ) {
          await deps.jobQueue.cancelByDedupeKey(
            buildPomodoroAlarmDedupeKey(authUser.id),
          );
        }

        const rescheduledRemindersCount = body.preferences.enabled
          ? await syncUserRemindersForUser(deps, authUser.id)
          : 0;

        const payload: PushPreferencesResponse = {
          ok: true,
          updatedDevicesCount,
          preferences: body.preferences,
          rescheduledRemindersCount,
        };
        return c.json(payload, 200);
      },
    )
    .delete(
      "/unsubscribe",
      requireSession,
      tanageValidator("json", UnsubscribePushDeviceRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const authUser = c.get("authUser");
        const requestId = c.get("requestId");

        const fallbackHeaderDeviceId = c.req
          .header("x-tanage-device-id")
          ?.trim();
        const targetDeviceId =
          body.deviceId ??
          (fallbackHeaderDeviceId && fallbackHeaderDeviceId.length >= 4
            ? fallbackHeaderDeviceId
            : undefined);

        if (!body.endpoint && !targetDeviceId) {
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message:
                "Cần cung cấp endpoint hoặc deviceId để hủy đăng ký chuông thông báo.",
              requestId,
            },
          };
          return c.json(err, 400);
        }

        let removedCount = 0;
        if (body.endpoint) {
          removedCount += await deps.pushStore.deleteByEndpoint(
            body.endpoint,
            authUser.id,
          );
        }
        if (targetDeviceId) {
          removedCount += await deps.pushStore.deleteByUserAndDevice(
            authUser.id,
            targetDeviceId,
          );
        }

        const remaining = await deps.pushStore.listByUser(authUser.id);
        if (!remaining.some((sub) => sub.preferences.enabled)) {
          await cancelScheduledRemindersForUser(deps.jobQueue, authUser.id);
        }

        const payload: PushUnsubscribeResponse = {
          ok: true,
          removedCount,
        };
        return c.json(payload, 200);
      },
    )
    .post(
      "/test-bell",
      requireSession,
      tanageValidator("json", TestPushBellRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const authUser = c.get("authUser");
        const requestId = c.get("requestId");

        const decision = await deps.rateLimiter.consume(
          `push:test-bell:${authUser.id}`,
          TEST_BELL_MAX_REQUESTS,
          TEST_BELL_WINDOW_MS,
        );

        if (!decision.allowed) {
          c.header("Retry-After", String(decision.retryAfterSec));
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "TOO_MANY_REQUESTS",
              message: `Bạn đã bấm thử chuông quá giới hạn (5 lần / 10 phút). Vui lòng thử lại sau ${decision.retryAfterSec} giây.`,
              requestId,
            },
          };
          return c.json(err, 429);
        }

        const devices = await deps.pushStore.listByUser(authUser.id);
        const activeDevices = devices.filter((sub) => sub.preferences.enabled);
        if (activeDevices.length === 0) {
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message:
                "Tài khoản của bạn chưa bật chuông thông báo trên thiết bị nào.",
              requestId,
            },
          };
          return c.json(err, 400);
        }

        const nowMs = Date.now();
        const receipt = await deps.jobQueue.enqueue(
          "orchestrate.test_bell",
          {
            userId: authUser.id,
            targetTab: body.targetTab,
            requestedAtMs: nowMs,
            delaySeconds: body.delaySeconds,
          },
          {
            dedupeKey: buildTestBellDedupeKey(authUser.id, nowMs),
            userId: authUser.id,
            delayMs: body.delaySeconds * 1000,
          },
        );

        const payload: TestPushBellResponse = {
          ok: true,
          scheduledJobId: receipt.safeJobId,
          runAtMs: receipt.runAtMs,
          delaySeconds: body.delaySeconds,
          targetTab: body.targetTab,
          activeDevicesCount: activeDevices.length,
        };
        return c.json(payload, 200);
      },
    );
}
