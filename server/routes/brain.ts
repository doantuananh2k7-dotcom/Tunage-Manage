import { Hono } from "hono";
import type {
  ApiErrorEnvelope,
  BrainDigestResponse,
  BrainSendDigestResponse,
} from "../../shared/contracts";
import {
  computeUserExecutiveDigest,
  getVietnamWeekKey,
} from "../domain/executive-brain";
import { createRequireSessionMiddleware } from "../middleware/require-auth";
import type { ApiDeps, TanageAuthedEnv } from "../ports";

const DIGEST_SEND_MAX_REQUESTS = 5;
const DIGEST_SEND_WINDOW_MS = 10 * 60_000;

/**
 * Authoritative Per-User Personal Brain Routes (`/api/v1/brain`):
 * - Computes `ServerExecutiveDigest` strictly from `authUser.id`'s personal vault.
 * - `POST /digest/send-now` is protected by cross-process `DurableRateLimiter`
 *   and sends exclusively to `authUser.id`'s registered devices.
 */
export function createBrainRoutes(deps: ApiDeps) {
  const requireSession = createRequireSessionMiddleware(deps);

  return new Hono<TanageAuthedEnv>()
    .get("/digest", requireSession, async (c) => {
      const authUser = c.get("authUser");

      const [vault, devices, queueHealth] = await Promise.all([
        deps.journalStore.getUserVaultSnapshot(authUser.id),
        deps.pushStore.listByUser(authUser.id),
        deps.jobQueue.getHealthSummary(),
      ]);

      const activePushDevicesCount = devices.filter(
        (sub) => sub.preferences.enabled,
      ).length;

      const digest = computeUserExecutiveDigest({
        vault,
        activePushDevicesCount,
        queueHealth,
      });

      const payload: BrainDigestResponse = {
        ok: true,
        digest,
      };
      return c.json(payload, 200);
    })
    .post("/digest/send-now", requireSession, async (c) => {
      const authUser = c.get("authUser");
      const requestId = c.get("requestId");

      const decision = await deps.rateLimiter.consume(
        `brain:digest-send:${authUser.id}`,
        DIGEST_SEND_MAX_REQUESTS,
        DIGEST_SEND_WINDOW_MS,
      );

      if (!decision.allowed) {
        c.header("Retry-After", String(decision.retryAfterSec));
        const err: ApiErrorEnvelope = {
          ok: false,
          error: {
            code: "TOO_MANY_REQUESTS",
            message: `Bạn đã gửi bản tổng kết tuần quá nhanh (tối đa 5 lần / 10 phút). Vui lòng thử lại sau ${decision.retryAfterSec} giây.`,
            requestId,
          },
        };
        return c.json(err, 429);
      }

      const [vault, devices, queueHealth] = await Promise.all([
        deps.journalStore.getUserVaultSnapshot(authUser.id),
        deps.pushStore.listByUser(authUser.id),
        deps.jobQueue.getHealthSummary(),
      ]);

      const activeDevices = devices.filter((sub) => sub.preferences.enabled);
      if (activeDevices.length === 0) {
        const err: ApiErrorEnvelope = {
          ok: false,
          error: {
            code: "BAD_REQUEST",
            message:
              "Tài khoản của bạn chưa bật chuông thông báo trên thiết bị nào để nhận bản tổng kết tuần.",
            requestId,
          },
        };
        return c.json(err, 400);
      }

      const nowMs = Date.now();
      const digest = computeUserExecutiveDigest({
        vault,
        activePushDevicesCount: activeDevices.length,
        queueHealth,
        nowMs,
      });

      const weekKey = getVietnamWeekKey(nowMs);
      const receipt = await deps.jobQueue.enqueue(
        "orchestrate.weekly_digest",
        {
          userId: authUser.id,
          weekKey,
          manual: true,
        },
        {
          dedupeKey: `weekly-digest-manual-${authUser.id}-${nowMs}`,
          userId: authUser.id,
          delayMs: 0,
        },
      );

      const payload: BrainSendDigestResponse = {
        ok: true,
        scheduledJobId: receipt.safeJobId,
        activeDevicesCount: activeDevices.length,
        digest,
      };
      return c.json(payload, 200);
    });
}
