import type { MiddlewareHandler } from "hono";
import { scrubUrlPath } from "../domain/sensitive-scrubber";
import { createNoopLogger } from "../ports";
import type { ApiDeps, TanageAppEnv } from "../ports";

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{4,128}$/;

function resolveSafeRequestId(incoming: string | undefined): string {
  const trimmed = incoming?.trim();
  if (trimmed && SAFE_REQUEST_ID_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return globalThis.crypto.randomUUID();
}

/**
 * Layer 8 Pure Hexagonal Request Observability Middleware:
 * - Stamps/validates `requestId` and echoes `X-Request-Id`
 * - Binds a per-request child logger (`c.set("logger", ...)`)
 * - Logs structured HTTP completions with scrubbed path & anonymous `userId` ONLY
 * - Suppresses noisy `info` access logs for `/api/v1/health/live` probes (< 400)
 */
export function createRequestObservabilityMiddleware(
  deps: Pick<ApiDeps, "logger">,
): MiddlewareHandler<TanageAppEnv> {
  const baseLogger = deps.logger ?? createNoopLogger();

  return async (c, next) => {
    const requestId = resolveSafeRequestId(c.req.header("x-request-id"));
    const reqLogger = baseLogger.child({ requestId });

    c.set("requestId", requestId);
    c.set("logger", reqLogger);
    c.header("X-Request-Id", requestId);

    const startMs = Date.now();
    await next();

    const status = c.res.status;
    const durationMs = Math.max(0, Date.now() - startMs);
    const safePath = scrubUrlPath(c.req.path);

    // Avoid flooding production logs with 15s/30s container liveness probes
    if (safePath === "/api/v1/health/live" && status < 400) {
      return;
    }

    const authUser = c.get("authUser");
    const logFields: Record<string, unknown> = {
      method: c.req.method,
      path: safePath,
      status,
      durationMs,
      ...(authUser ? { userId: authUser.id } : {}),
    };

    if (status >= 500) {
      reqLogger.error(logFields, "HTTP request failed with 5xx");
    } else if (status >= 400) {
      reqLogger.warn(logFields, "HTTP request completed with 4xx");
    } else {
      reqLogger.info(logFields, "HTTP request completed");
    }
  };
}
