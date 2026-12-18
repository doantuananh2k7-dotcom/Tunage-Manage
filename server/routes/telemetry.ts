import { Hono } from "hono";
import { ClientErrorReportSchema } from "../../shared/contracts";
import type {
  ApiErrorEnvelope,
  ClientErrorReportResponse,
} from "../../shared/contracts";
import {
  scrubSensitiveText,
  scrubUrlPath,
} from "../domain/sensitive-scrubber";
import { tanageValidator } from "../middleware/tanage-validator";
import { createNoopErrorTracker, createNoopLogger } from "../ports";
import type { ApiDeps, TanageAppEnv } from "../ports";

const CLIENT_ERROR_MAX_REQUESTS = 20;
const CLIENT_ERROR_WINDOW_MS = 5 * 60_000;

function parseFirstForwardedToken(value: string | undefined): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

/**
 * Layer 8 First-Party Zero-PII Client Crash Telemetry Route (`/api/v1/telemetry/*`):
 * - Accepts pre-login and authenticated PWA crash reports (especially iOS Safari chunk/SW issues)
 * - Rate-limited via durable `RateLimiterPort` (20 reports / 5 minutes per user or IP)
 * - Strictly scrubs tokens, presigned query params, and emails before logging or forwarding
 * - Attaches ONLY anonymous `userId` (`usr_...`), NEVER email, name, or personal content
 */
export function createTelemetryRoutes(deps: ApiDeps) {
  const fallbackLogger = deps.logger ?? createNoopLogger();
  const errorTracker = deps.errorTracker ?? createNoopErrorTracker();

  return new Hono<TanageAppEnv>().post(
    "/client-error",
    tanageValidator("json", ClientErrorReportSchema),
    async (c) => {
      const body = c.req.valid("json");
      const requestId = c.get("requestId");
      const reqLogger = c.get("logger") ?? fallbackLogger.child({ requestId });

      // Optional anonymous user attribution (do NOT block unauthenticated crash reports)
      let anonymousUserId: string | undefined;
      const session = await deps.authGateway.getSessionFromHeaders(
        c.req.raw.headers,
      );
      if (session) {
        const check = deps.allowlistStore.verifyActiveMember(
          session.user.email,
          session.user.id,
        );
        if (check.ok) {
          anonymousUserId = session.user.id;
        }
      }

      const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
      const fromLoopback = deps.authGateway.isLoopbackAddress(remoteAddr);
      const forwardedFor = fromLoopback
        ? parseFirstForwardedToken(c.req.header("x-forwarded-for"))
        : null;
      const clientIp = forwardedFor ?? remoteAddr ?? "unknown-client";

      const rateLimitKey = anonymousUserId
        ? `telemetry:client-error:u:${anonymousUserId}`
        : `telemetry:client-error:ip:${clientIp}`;

      const decision = await deps.rateLimiter.consume(
        rateLimitKey,
        CLIENT_ERROR_MAX_REQUESTS,
        CLIENT_ERROR_WINDOW_MS,
      );
      if (!decision.allowed) {
        c.header("Retry-After", String(decision.retryAfterSec));
        const limitErr: ApiErrorEnvelope = {
          ok: false,
          error: {
            code: "TOO_MANY_REQUESTS",
            message: `Đã gửi quá nhiều báo cáo lỗi trong thời gian ngắn. Thử lại sau ${decision.retryAfterSec} giây.`,
            requestId,
          },
        };
        return c.json(limitErr, 429);
      }

      const safeName = scrubSensitiveText(body.name).slice(0, 120);
      const safeMessage = scrubSensitiveText(body.message).slice(0, 1000);
      const safeStack = body.stack
        ? scrubSensitiveText(body.stack).slice(0, 4000)
        : undefined;
      const safeRoutePath = body.routePath
        ? scrubUrlPath(body.routePath).slice(0, 256)
        : "/";
      const safeBuildSha = body.buildSha
        ? scrubSensitiveText(body.buildSha).slice(0, 64)
        : undefined;
      const safeUaFamily = body.userAgentFamily
        ? scrubSensitiveText(body.userAgentFamily).slice(0, 120)
        : undefined;

      reqLogger.warn(
        {
          telemetry: {
            kind: body.kind,
            name: safeName,
            message: safeMessage,
            ...(safeStack ? { stack: safeStack } : {}),
            routePath: safeRoutePath,
            ...(safeBuildSha ? { clientBuildSha: safeBuildSha } : {}),
            ...(body.pwaDisplayMode
              ? { pwaDisplayMode: body.pwaDisplayMode }
              : {}),
            ...(safeUaFamily ? { userAgentFamily: safeUaFamily } : {}),
            ...(body.occurredAtMs !== undefined
              ? { occurredAtMs: body.occurredAtMs }
              : {}),
          },
          ...(anonymousUserId ? { userId: anonymousUserId } : {}),
        },
        "Client telemetry error report received",
      );

      if (errorTracker.enabled) {
        errorTracker.captureMessage(
          `[client:${body.kind}] ${safeName}: ${safeMessage}`,
          "error",
          {
            requestId,
            userId: anonymousUserId,
            routePath: safeRoutePath,
            tags: {
              source: "client-telemetry",
              kind: body.kind,
              ...(safeBuildSha ? { clientBuildSha: safeBuildSha } : {}),
              ...(body.pwaDisplayMode
                ? { pwaDisplayMode: body.pwaDisplayMode }
                : {}),
              ...(safeUaFamily ? { userAgentFamily: safeUaFamily } : {}),
            },
            extra: {
              ...(safeStack ? { stack: safeStack } : {}),
              ...(body.occurredAtMs !== undefined
                ? { occurredAtMs: body.occurredAtMs }
                : {}),
            },
          },
        );
      }

      const payload: ClientErrorReportResponse = {
        ok: true,
        accepted: true,
        requestId,
        serverTime: Date.now(),
      };

      c.header("Cache-Control", "no-store");
      return c.json(payload, 202);
    },
  );
}
