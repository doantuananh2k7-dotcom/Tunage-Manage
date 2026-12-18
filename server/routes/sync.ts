import { Hono } from "hono";
import {
  SyncDeviceHeaderSchema,
  SyncPullQuerySchema,
  SyncPushBatchRequestSchema,
} from "../../shared/contracts";
import type { ApiErrorEnvelope, EntityTableName } from "../../shared/contracts";
import { syncUserRemindersForUser } from "../domain/reminder-scheduler";
import { createRequireSessionMiddleware } from "../middleware/require-auth";
import { tanageValidator } from "../middleware/tanage-validator";
import type { ApiDeps, TanageAuthedEnv } from "../ports";

const REMINDER_RELEVANT_TABLES = new Set<EntityTableName>([
  "courses",
  "deadlines",
  "tutoringClasses",
  "tutoringSessions",
]);

export function createSyncRoutes(deps: ApiDeps) {
  const requireSession = createRequireSessionMiddleware(deps);

  return new Hono<TanageAuthedEnv>()
    .post(
      "/push",
      requireSession,
      tanageValidator("header", SyncDeviceHeaderSchema),
      tanageValidator("json", SyncPushBatchRequestSchema),
      async (c) => {
        const headers = c.req.valid("header");
        const body = c.req.valid("json");
        const authUser = c.get("authUser");
        const requestId = c.get("requestId");

        if (headers["x-tanage-device-id"] !== body.deviceId) {
          const mismatchErr: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message:
                "Header x-tanage-device-id không khớp với deviceId trong nội dung lô đồng bộ.",
              requestId,
            },
          };
          return c.json(mismatchErr, 400);
        }

        // Strict server-side tenant lock: ALWAYS derive userId from verified session (anti-IDOR)
        const outcome = await deps.journalStore.applyPushBatch(
          authUser.id,
          body,
          authUser.role,
        );

        if (outcome.cursorAdvanced && outcome.affectedTables.length > 0) {
          deps.realtimeBroker.publishCursorAdvanced(authUser.id, {
            cursor: outcome.response.serverCursor,
            affectedTables: outcome.affectedTables,
            originDeviceId: body.deviceId,
            serverTime: outcome.response.serverTime,
          });

          const touchesReminders = outcome.affectedTables.some((tbl) =>
            REMINDER_RELEVANT_TABLES.has(tbl),
          );
          if (touchesReminders) {
            try {
              await syncUserRemindersForUser(deps, authUser.id);
            } catch {
              // Non-fatal: 5-minute cron scanner will also reconcile pending reminders
            }
          }
        }

        return c.json(outcome.response, 200);
      },
    )
    .get(
      "/pull",
      requireSession,
      tanageValidator("header", SyncDeviceHeaderSchema),
      tanageValidator("query", SyncPullQuerySchema),
      async (c) => {
        const query = c.req.valid("query");
        const authUser = c.get("authUser");

        // Strict server-side tenant lock: ALWAYS derive userId from verified session (anti-IDOR)
        const pullResponse = await deps.journalStore.pullChangesSince(
          authUser.id,
          query.sinceCursor,
          query.limit,
          authUser.role,
        );

        return c.json(pullResponse, 200);
      },
    );
}
