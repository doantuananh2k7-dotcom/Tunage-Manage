import { Hono } from "hono";
import { VerifyAllowlistPrecheckRequestSchema } from "../../shared/contracts";
import type {
  ApiErrorEnvelope,
  AuthMeResponse,
  AuthUserSummary,
  VerifyAllowlistPrecheckResponse,
} from "../../shared/contracts";
import { tanageValidator } from "../middleware/tanage-validator";
import type { ApiDeps, TanageAppEnv } from "../ports";

function parseFirstForwardedToken(value: string | undefined): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

export function createAuthRoutes(deps: ApiDeps) {
  return new Hono<TanageAppEnv>()
    .get("/me", async (c) => {
      const webauthn = deps.authGateway.getWebAuthnClientInfo(c.req.raw);
      const session = await deps.authGateway.getSessionFromHeaders(
        c.req.raw.headers,
      );

      if (!session) {
        const unauthPayload: AuthMeResponse = {
          ok: true,
          authenticated: false,
          user: null,
          webauthn,
        };
        return c.json(unauthPayload, 200);
      }

      const memberCheck = deps.allowlistStore.verifyActiveMember(
        session.user.email,
        session.user.id,
      );
      if (!memberCheck.ok) {
        deps.realtimeBroker.disconnectUser(
          session.user.id,
          memberCheck.message,
        );
        const revokedPayload: AuthMeResponse = {
          ok: true,
          authenticated: false,
          user: null,
          webauthn,
        };
        return c.json(revokedPayload, 200);
      }

      const verifiedUser: AuthUserSummary = {
        id: session.user.id,
        email: memberCheck.seat.email,
        name: session.user.name || memberCheck.seat.displayName,
        role: memberCheck.seat.role,
        createdAt: session.user.createdAt,
      };

      const payload: AuthMeResponse =
        verifiedUser.role === "owner"
          ? {
              ok: true,
              authenticated: true,
              user: verifiedUser,
              webauthn,
              seatsUsed: deps.allowlistStore.countActiveSeats(),
              maxSeats: deps.allowlistStore.getMaxSeats(),
            }
          : {
              ok: true,
              authenticated: true,
              user: verifiedUser,
              webauthn,
            };

      return c.json(payload, 200);
    })
    .post(
      "/precheck-invite",
      tanageValidator("json", VerifyAllowlistPrecheckRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const requestId = c.get("requestId");

        const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
        const fromLoopback = deps.authGateway.isLoopbackAddress(remoteAddr);

        const forwardedFor = fromLoopback
          ? parseFirstForwardedToken(c.req.header("x-forwarded-for"))
          : null;
        const clientIp = forwardedFor ?? remoteAddr ?? "127.0.0.1";

        const rateLimit = deps.authGateway.consumeOtpRateLimit(
          clientIp,
          body.email,
        );
        if (!rateLimit.allowed) {
          c.header("Retry-After", String(rateLimit.retryAfterSec));
          const limitErr: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "TOO_MANY_REQUESTS",
              message: `Bạn đã thử xác minh quá nhiều lần. Vui lòng thử lại sau ${rateLimit.retryAfterSec} giây.`,
              requestId,
            },
          };
          return c.json(limitErr, 429);
        }

        const precheck = deps.allowlistStore.verifyInvitePrecheck(
          body.email,
          body.inviteCode,
        );
        if (!precheck.ok) {
          const forbiddenErr: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: precheck.code,
              message: precheck.message,
              requestId,
            },
          };
          return c.json(forbiddenErr, 403);
        }

        let inviteGrantIssued = false;
        if (precheck.requiresInviteCode) {
          const xfwdProto = fromLoopback
            ? parseFirstForwardedToken(
                c.req.header("x-forwarded-proto"),
              )?.toLowerCase()
            : null;
          let isSecureRequest = xfwdProto === "https";
          if (!isSecureRequest) {
            try {
              isSecureRequest = new URL(c.req.url).protocol === "https:";
            } catch {
              isSecureRequest = false;
            }
          }

          const grantCookie = deps.authGateway.createInviteGrantCookie(
            precheck.seat.email,
            isSecureRequest,
          );
          c.header("Set-Cookie", grantCookie);
          inviteGrantIssued = true;
        }

        const response: VerifyAllowlistPrecheckResponse = {
          ok: true,
          email: precheck.seat.email,
          displayName: precheck.seat.displayName,
          status: precheck.status,
          requireInviteCodeOnFirstClaim:
            precheck.seat.requireInviteCodeOnFirstClaim,
          inviteGrantIssued,
        };
        return c.json(response, 200);
      },
    );
}
