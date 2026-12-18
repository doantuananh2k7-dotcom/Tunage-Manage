import type { MiddlewareHandler, TypedResponse } from "hono";
import type { BlankInput } from "hono/types";
import type { ApiErrorEnvelope, AuthUserSummary } from "../../shared/contracts";
import type { ApiDeps, TanageAuthedEnv } from "../ports";

export type TanageUnauthorizedResponse = Response &
  TypedResponse<ApiErrorEnvelope, 401, "json">;

export type TanageForbiddenResponse = Response &
  TypedResponse<ApiErrorEnvelope, 403, "json">;

function resolveRequestId(raw: unknown): string {
  return typeof raw === "string" && raw.length > 0
    ? raw
    : globalThis.crypto.randomUUID();
}

/**
 * Mandatory authenticated session middleware with 0ms Instant Revocation:
 * 1. Validates HttpOnly Better Auth session cookie via `authGateway.getSessionFromHeaders`.
 * 2. Cross-checks O(1) RAM `allowlistStore.verifyActiveMember(email, userId)` on EVERY request
 *    so revoking a seat takes effect in 0ms regardless of Better Auth's 5-min `cookieCache`.
 * 3. Immediately severs any open SSE streams for revoked users before returning 401.
 */
export function createRequireSessionMiddleware(
  deps: Pick<ApiDeps, "authGateway" | "allowlistStore" | "realtimeBroker">,
): MiddlewareHandler<
  TanageAuthedEnv,
  string,
  BlankInput,
  TanageUnauthorizedResponse
> {
  return async (c, next) => {
    const requestId = resolveRequestId(c.get("requestId"));

    const session = await deps.authGateway.getSessionFromHeaders(
      c.req.raw.headers,
    );
    if (!session) {
      const err: ApiErrorEnvelope = {
        ok: false,
        error: {
          code: "UNAUTHORIZED",
          message:
            "Phiên đăng nhập không tồn tại hoặc đã hết hạn. Vui lòng mở khóa lại bằng Face ID / Vân tay hoặc Mã OTP.",
          requestId,
        },
      };
      return c.json(err, 401);
    }

    const memberCheck = deps.allowlistStore.verifyActiveMember(
      session.user.email,
      session.user.id,
    );
    if (!memberCheck.ok) {
      deps.realtimeBroker.disconnectUser(session.user.id, memberCheck.message);
      const err: ApiErrorEnvelope = {
        ok: false,
        error: {
          code: "UNAUTHORIZED",
          message: memberCheck.message,
          requestId,
        },
      };
      return c.json(err, 401);
    }

    const verifiedUser: AuthUserSummary = {
      id: session.user.id,
      email: memberCheck.seat.email,
      name: session.user.name || memberCheck.seat.displayName,
      role: memberCheck.seat.role,
      createdAt: session.user.createdAt,
    };

    c.set("authUser", verifiedUser);
    await next();
    return undefined;
  };
}

/**
 * RBAC Owner-only guard for Allowlist management routes (`/api/v1/admin/allowlist`).
 * Must be placed after `createRequireSessionMiddleware`.
 */
export function createRequireOwnerMiddleware(): MiddlewareHandler<
  TanageAuthedEnv,
  string,
  BlankInput,
  TanageForbiddenResponse
> {
  return async (c, next) => {
    const requestId = resolveRequestId(c.get("requestId"));
    const authUser = c.get("authUser");

    if (!authUser || authUser.role !== "owner") {
      const err: ApiErrorEnvelope = {
        ok: false,
        error: {
          code: "FORBIDDEN_INSUFFICIENT_ROLE",
          message:
            "Chỉ Chủ máy chủ (Owner) mới có quyền quản trị cổng cấp quyền 10 ghế tài khoản.",
          requestId,
        },
      };
      return c.json(err, 403);
    }

    await next();
    return undefined;
  };
}
