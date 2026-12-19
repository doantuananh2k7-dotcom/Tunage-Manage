import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ApiErrorEnvelope } from "../shared/contracts";
import { scrubUrlPath } from "./domain/sensitive-scrubber";
import { createRequestObservabilityMiddleware } from "./middleware/request-observability";
import { createNoopErrorTracker, createNoopLogger } from "./ports";
import type { ApiDeps, TanageAppEnv } from "./ports";
import { createAdminAllowlistRoutes } from "./routes/admin-allowlist";
import { createAuthRoutes } from "./routes/auth";
import { createBrainRoutes } from "./routes/brain";
import { createChatRoutes } from "./routes/chat";
import { createHealthRoutes } from "./routes/health";
import { createMediaRoutes } from "./routes/media";
import { createOwnerAuthRoutes } from "./routes/owner-auth";
import { createPushRoutes } from "./routes/push";
import { createRealtimeRoutes } from "./routes/realtime";
import { createSyncRoutes } from "./routes/sync";
import { createTelemetryRoutes } from "./routes/telemetry";

/**
 * Hexagonal Hono API factory (strictly zero node:* / pino / @sentry/node / better-auth / process / Buffer).
 * Accepts pure TypeScript ports (`ApiDeps`) with zero-cost optional defaults for observability
 * so `tsconfig.app.json` can safely `import type { TanageApiApp }` and all Layer 4–7 tests remain 100% green.
 */
export function createApiApp(deps: ApiDeps) {
  const app = new Hono<TanageAppEnv>();
  const logger = deps.logger ?? createNoopLogger();
  const errorTracker = deps.errorTracker ?? createNoopErrorTracker();

  app.use("/api/*", createRequestObservabilityMiddleware({ logger }));

  app.onError((err, c) => {
    const existingId = c.get("requestId");
    const requestId =
      typeof existingId === "string" && existingId.length > 0
        ? existingId
        : globalThis.crypto.randomUUID();
    const reqLogger = c.get("logger") ?? logger.child({ requestId });
    const safePath = scrubUrlPath(c.req.path);
    const authUser = c.get("authUser");

    c.header("X-Request-Id", requestId);

    if (err instanceof HTTPException && err.status === 400) {
      const badReq: ApiErrorEnvelope = {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: err.message || "Nội dung yêu cầu JSON không hợp lệ.",
          requestId,
        },
      };
      return c.json(badReq, 400);
    }

    reqLogger.error(
      {
        err,
        method: c.req.method,
        path: safePath,
        ...(authUser ? { userId: authUser.id } : {}),
      },
      "Unhandled API error",
    );

    errorTracker.captureException(err, {
      requestId,
      userId: authUser?.id,
      routePath: safePath,
      method: c.req.method,
      statusCode: 500,
    });

    const internalErr: ApiErrorEnvelope = {
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Máy chủ Tanage gặp lỗi nội bộ khi xử lý yêu cầu.",
        requestId,
      },
    };
    return c.json(internalErr, 500);
  });

  app.notFound((c) => {
    const existingId = c.get("requestId");
    const requestId =
      typeof existingId === "string" && existingId.length > 0
        ? existingId
        : globalThis.crypto.randomUUID();

    c.header("X-Request-Id", requestId);

    const notFoundErr: ApiErrorEnvelope = {
      ok: false,
      error: {
        code: "BAD_REQUEST",
        message: `Không tìm thấy đường dẫn API: ${scrubUrlPath(c.req.path)}`,
        requestId,
      },
    };
    return c.json(notFoundErr, 404);
  });

  // Cloud Owner Auth endpoints (`GET /api/auth/session`, `POST /api/auth/login`, `POST /api/auth/logout`)
  // Mounted explicitly BEFORE the Better Auth wildcard fallback so both coexist cleanly.
  const ownerAuthRoutes = createOwnerAuthRoutes(deps);
  app.route("/api/auth", ownerAuthRoutes);

  // Forward remaining Better Auth endpoints (Passkey + Email OTP + HttpOnly session lifecycle)
  app.on(["GET", "POST"], "/api/auth/*", (c) => {
    const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
    return deps.authGateway.handleAuthRequest(c.req.raw, remoteAddr);
  });

  // TA-Bot Multimodal AI Chat endpoint (`GET /api/chat`, `POST /api/chat`)
  app.route("/api/chat", createChatRoutes(deps));

  return app
    .route("/api/v1/health", createHealthRoutes(deps))
    .route("/api/v1/telemetry", createTelemetryRoutes(deps))
    .route("/api/v1/auth", createAuthRoutes(deps))
    .route("/api/v1/sync", createSyncRoutes(deps))
    .route("/api/v1/realtime", createRealtimeRoutes(deps))
    .route("/api/v1/push", createPushRoutes(deps))
    .route("/api/v1/brain", createBrainRoutes(deps))
    .route("/api/v1/media", createMediaRoutes(deps))
    .route("/api/v1/admin/allowlist", createAdminAllowlistRoutes(deps));
}

export type TanageApiApp = ReturnType<typeof createApiApp>;
