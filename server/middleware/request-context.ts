import type { MiddlewareHandler } from "hono";
import type { TanageAppEnv } from "../ports";

/**
 * Pure Web-Crypto request context middleware (strictly no node:crypto).
 * Stamps `requestId` onto Hono Context variables and echoes `X-Request-Id`.
 */
export function createRequestContextMiddleware(): MiddlewareHandler<TanageAppEnv> {
  return async (c, next) => {
    const incomingId = c.req.header("x-request-id")?.trim();
    const requestId =
      incomingId && incomingId.length >= 4 && incomingId.length <= 128
        ? incomingId
        : globalThis.crypto.randomUUID();

    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);

    await next();
  };
}
