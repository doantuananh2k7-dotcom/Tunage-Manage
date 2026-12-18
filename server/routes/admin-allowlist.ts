import { Hono } from "hono";
import {
  CreateAllowlistInviteRequestSchema,
  RevokeAllowlistParamSchema,
} from "../../shared/contracts";
import type {
  AllowlistListResponse,
  ApiErrorEnvelope,
  CreateAllowlistInviteResponse,
  RevokeAllowlistSeatResponse,
} from "../../shared/contracts";
import {
  createRequireOwnerMiddleware,
  createRequireSessionMiddleware,
} from "../middleware/require-auth";
import { tanageValidator } from "../middleware/tanage-validator";
import type { ApiDeps, TanageAuthedEnv } from "../ports";

/**
 * Owner-only 10-Seat Allowlist Administration Routes (`/api/v1/admin/allowlist`).
 * Strictly manages seat invitations & revocations ONLY — provides ZERO access
 * to any member's personal business vault data.
 */
export function createAdminAllowlistRoutes(deps: ApiDeps) {
  const requireSession = createRequireSessionMiddleware(deps);
  const requireOwner = createRequireOwnerMiddleware();

  return new Hono<TanageAuthedEnv>()
    .get("/", requireSession, requireOwner, async (c) => {
      const payload: AllowlistListResponse = {
        ok: true,
        seatsUsed: deps.allowlistStore.countActiveSeats(),
        maxSeats: deps.allowlistStore.getMaxSeats(),
        seats: [...deps.allowlistStore.listSeats()],
      };
      return c.json(payload, 200);
    })
    .post(
      "/",
      requireSession,
      requireOwner,
      tanageValidator("json", CreateAllowlistInviteRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const requestId = c.get("requestId");

        const result = await deps.allowlistStore.addOrReinviteSeat(body);
        if (!result.ok) {
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: result.code,
              message: result.message,
              requestId,
            },
          };
          return result.code === "FORBIDDEN_SEATS_FULL"
            ? c.json(err, 403)
            : c.json(err, 400);
        }

        const payload: CreateAllowlistInviteResponse = {
          ok: true,
          seat: result.seat,
          seatsUsed: result.seatsUsed,
          maxSeats: result.maxSeats,
        };
        return c.json(payload, 200);
      },
    )
    .delete(
      "/:email",
      requireSession,
      requireOwner,
      tanageValidator("param", RevokeAllowlistParamSchema),
      async (c) => {
        const param = c.req.valid("param");
        const authUser = c.get("authUser");
        const requestId = c.get("requestId");

        const result = await deps.allowlistStore.revokeSeat(
          param.email,
          authUser.email,
        );
        if (!result.ok) {
          const err: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: result.code,
              message: result.message,
              requestId,
            },
          };
          return c.json(err, 400);
        }

        let revokedSessionsCount = 0;
        let revokedPasskeysCount = 0;
        let disconnectedRealtimeCount = 0;

        if (result.previousClaimedUserId) {
          const revoked = await deps.authGateway.revokeAllUserSessions(
            result.previousClaimedUserId,
          );
          revokedSessionsCount = revoked.revokedSessionsCount;
          revokedPasskeysCount = revoked.revokedPasskeysCount;

          disconnectedRealtimeCount = deps.realtimeBroker.disconnectUser(
            result.previousClaimedUserId,
            "Ghế tài khoản của bạn đã bị Chủ máy chủ thu hồi quyền truy cập.",
          );

          // Layer 6: Immediately purge all push endpoints and queued jobs for the revoked seat
          await Promise.all([
            deps.pushStore.deleteAllForUser(result.previousClaimedUserId),
            deps.jobQueue.cancelUserJobs(result.previousClaimedUserId),
          ]);
        }

        const payload: RevokeAllowlistSeatResponse = {
          ok: true,
          seat: result.seat,
          seatsUsed: result.seatsUsed,
          maxSeats: result.maxSeats,
          revokedSessionsCount,
          revokedPasskeysCount,
          disconnectedRealtimeCount,
        };
        return c.json(payload, 200);
      },
    );
}
