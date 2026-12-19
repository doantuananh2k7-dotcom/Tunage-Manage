import { Hono } from "hono";
import { assertSameOriginRequest } from "../middleware/csrf-guard";
import type { ApiDeps, TanageAppEnv } from "../ports";

/* ============================================================================
 * Cloud Owner Auth Routes (Pure Hexagonal Core — ZERO node:* / process / Buffer)
 *
 * Mounted at `/api/auth` BEFORE the wildcard Better Auth fallback:
 *  - `GET  /api/auth/session`  -> Verify HMAC cookie, Sliding Refresh (< 15d), SESSION_VERSION check
 *  - `POST /api/auth/login`    -> Strict CSRF Guard, Dual Rate-Limit, Scrypt verify, Set-Cookie
 *  - `POST /api/auth/logout`   -> Strict CSRF Guard, clear HttpOnly cookie (Max-Age=0)
 * ========================================================================== */

export function createOwnerAuthRoutes(deps: ApiDeps) {
  return new Hono<TanageAppEnv>()
    .get("/session", (c) => {
      c.header("Cache-Control", "no-store");

      if (!deps.ownerAuth) {
        return c.json(
          {
            ok: true,
            authenticated: false,
            configured: false,
            sub: null,
          },
          200,
        );
      }

      const check = deps.ownerAuth.checkSession(c.req.raw);
      if (check.setCookieHeader) {
        c.header("Set-Cookie", check.setCookieHeader);
      }

      if (!check.authenticated || !check.payload) {
        return c.json(
          {
            ok: true,
            authenticated: false,
            configured: deps.ownerAuth.isConfigured(),
            sub: null,
          },
          200,
        );
      }

      return c.json(
        {
          ok: true,
          authenticated: true,
          configured: true,
          sub: check.payload.sub,
          iat: check.payload.iat,
          exp: check.payload.exp,
          expiresAt: check.payload.exp * 1000,
          v: check.payload.v,
          refreshed: check.refreshed,
        },
        200,
      );
    })
    .post("/login", async (c) => {
      c.header("Cache-Control", "no-store");

      const csrf = assertSameOriginRequest(c.req.raw);
      if (!csrf.ok) {
        return c.json(
          {
            ok: false,
            error: {
              code: csrf.code,
              message: csrf.message,
              requestId: c.get("requestId"),
            },
          },
          403,
        );
      }

      if (!deps.ownerAuth) {
        return c.json(
          {
            ok: false,
            error: {
              code: "OWNER_AUTH_UNCONFIGURED",
              message: "Cloud Owner Auth chưa được kích hoạt trên máy chủ.",
              requestId: c.get("requestId"),
            },
          },
          503,
        );
      }

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json(
          {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message: "Nội dung JSON đăng nhập không hợp lệ.",
              requestId: c.get("requestId"),
            },
          },
          400,
        );
      }

      // STRICT: NEVER call `.trim()` on password
      const password =
        typeof body === "object" &&
        body !== null &&
        "password" in body &&
        typeof (body as { readonly password?: unknown }).password === "string"
          ? (body as { readonly password: string }).password
          : null;

      if (password === null || password.length === 0) {
        return c.json(
          {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message: "Vui lòng cung cấp mật khẩu.",
              requestId: c.get("requestId"),
            },
          },
          400,
        );
      }

      const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
      const outcome = await deps.ownerAuth.loginWithPassword(
        c.req.raw,
        password,
        remoteAddr,
      );

      if (outcome.setCookieHeader) {
        c.header("Set-Cookie", outcome.setCookieHeader);
      }
      if (outcome.retryAfterSec !== undefined && outcome.retryAfterSec > 0) {
        c.header("Retry-After", String(outcome.retryAfterSec));
      }

      if (!outcome.ok) {
        return c.json(
          {
            ok: false,
            error: {
              code:
                outcome.status === 429
                  ? "TOO_MANY_REQUESTS"
                  : outcome.status === 503
                    ? "OWNER_AUTH_UNCONFIGURED"
                    : "UNAUTHORIZED",
              message: outcome.message ?? "Đăng nhập thất bại.",
              retryAfterSec: outcome.retryAfterSec,
              scope: outcome.rateLimitScope,
              requestId: c.get("requestId"),
            },
          },
          outcome.status,
        );
      }

      return c.json(
        {
          ok: true,
          authenticated: true,
          sub: outcome.session?.sub ?? "owner",
          exp: outcome.session?.exp,
          expiresAt: outcome.session ? outcome.session.exp * 1000 : undefined,
          v: outcome.session?.v,
        },
        200,
      );
    })
    .post("/logout", (c) => {
      c.header("Cache-Control", "no-store");

      const csrf = assertSameOriginRequest(c.req.raw);
      if (!csrf.ok) {
        return c.json(
          {
            ok: false,
            error: {
              code: csrf.code,
              message: csrf.message,
              requestId: c.get("requestId"),
            },
          },
          403,
        );
      }

      if (deps.ownerAuth) {
        c.header("Set-Cookie", deps.ownerAuth.buildLogoutCookie(c.req.raw));
      } else {
        c.header(
          "Set-Cookie",
          "tanage_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
        );
      }

      return c.json({ ok: true, authenticated: false }, 200);
    });
}
