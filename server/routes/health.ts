import { Hono } from "hono";
import type { HealthResponse } from "../../shared/contracts";
import { createNoopSystemHealth } from "../ports";
import type { ApiDeps, TanageAppEnv } from "../ports";

export function createHealthRoutes(deps: ApiDeps) {
  const version = deps.apiVersion ?? "8.0.0";
  const systemHealth =
    deps.systemHealth ??
    createNoopSystemHealth({
      buildSha: deps.buildSha,
      storageBackend: deps.mediaVault?.storageBackend,
    });

  return new Hono<TanageAppEnv>()
    .get("/", async (c) => {
      let serverCursor = 0;
      let connectedDevices = 0;

      // Never expose another tenant's stats unauthenticated; only populate if caller has an active session
      const session = await deps.authGateway.getSessionFromHeaders(
        c.req.raw.headers,
      );
      if (session) {
        const check = deps.allowlistStore.verifyActiveMember(
          session.user.email,
          session.user.id,
        );
        if (check.ok) {
          const [cursor, presence] = await Promise.all([
            deps.journalStore.getServerCursor(session.user.id, check.seat.role),
            Promise.resolve(
              deps.realtimeBroker.getPresenceSnapshot(session.user.id),
            ),
          ]);
          serverCursor = cursor;
          connectedDevices = presence.connectedDevices;
        }
      }

      const payload: HealthResponse = {
        ok: true,
        service: "tanage-api",
        version,
        serverTime: Date.now(),
        serverCursor,
        connectedDevices,
      };

      c.header("Cache-Control", "no-store");
      return c.json(payload, 200);
    })
    .get("/live", (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(systemHealth.getLiveStatus(Date.now()), 200);
    })
    .get("/ready", async (c) => {
      const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
      const hasProxyForwardHeaders =
        Boolean(c.req.header("x-forwarded-for")?.trim()) ||
        Boolean(c.req.header("x-forwarded-host")?.trim());
      const isDirectLoopback =
        deps.authGateway.isLoopbackAddress(remoteAddr) &&
        !hasProxyForwardHeaders;

      let isAuthenticatedMember = false;
      if (!isDirectLoopback) {
        const session = await deps.authGateway.getSessionFromHeaders(
          c.req.raw.headers,
        );
        if (session) {
          const check = deps.allowlistStore.verifyActiveMember(
            session.user.email,
            session.user.id,
          );
          isAuthenticatedMember = check.ok;
        }
      }

      const outcome = await systemHealth.checkReadiness({
        includeDetails: isDirectLoopback || isAuthenticatedMember,
      });

      c.header("Cache-Control", "no-store");
      return c.json(outcome.payload, outcome.httpStatus);
    });
}
