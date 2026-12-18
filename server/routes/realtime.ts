import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  RealtimeFocusUpdateRequestSchema,
  RealtimeStreamQuerySchema,
  SyncDeviceHeaderSchema,
} from "../../shared/contracts";
import type {
  ApiErrorEnvelope,
  RealtimeEvent,
  RealtimeFocusUpdateResponse,
} from "../../shared/contracts";
import { buildPomodoroAlarmDedupeKey } from "../domain/executive-brain";
import { createRequireSessionMiddleware } from "../middleware/require-auth";
import { tanageValidator } from "../middleware/tanage-validator";
import type { ApiDeps, TanageAuthedEnv } from "../ports";

const SSE_HEARTBEAT_INTERVAL_MS = 20_000;

export function createRealtimeRoutes(deps: ApiDeps) {
  const requireSession = createRequireSessionMiddleware(deps);

  return new Hono<TanageAuthedEnv>()
    .get(
      "/stream",
      requireSession,
      tanageValidator("query", RealtimeStreamQuerySchema),
      async (c) => {
        const query = c.req.valid("query");
        const authUser = c.get("authUser");

        c.header("Cache-Control", "no-cache, no-transform");
        c.header("X-Accel-Buffering", "no");
        c.header("Connection", "keep-alive");

        return streamSSE(c, async (stream) => {
          let closed = false;
          let forceClosing = false;
          let eventCounter = 0;
          let writeChain: Promise<void> = Promise.resolve();
          let heartbeatTimer: ReturnType<typeof globalThis.setInterval> | null =
            null;
          let resolveAbort: (() => void) | null = null;

          const abortPromise = new Promise<void>((resolve) => {
            resolveAbort = resolve;
          });

          const enqueueEvent = (event: RealtimeEvent) => {
            if (closed) return;
            eventCounter += 1;
            const frameId = `${event.serverTime}-${eventCounter}`;
            writeChain = writeChain
              .then(async () => {
                if (closed) return;
                await stream.writeSSE({
                  id: frameId,
                  event: event.type,
                  data: JSON.stringify(event),
                });
              })
              .catch(() => {
                closed = true;
                resolveAbort?.();
              });
          };

          const forceClose = () => {
            if (forceClosing || closed) return;
            forceClosing = true;
            if (heartbeatTimer !== null) {
              globalThis.clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
            // Wait for queued `auth.revoked` SSE frame to flush before tearing down stream
            void writeChain.finally(() => {
              closed = true;
              resolveAbort?.();
            });
          };

          const registration = deps.realtimeBroker.registerClient(
            authUser.id,
            query.deviceId,
            enqueueEvent,
            forceClose,
          );

          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (heartbeatTimer !== null) {
              globalThis.clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
            registration.unregister();
            resolveAbort?.();
          };

          stream.onAbort(() => {
            cleanup();
          });

          try {
            const serverCursor = await deps.journalStore.getServerCursor(
              authUser.id,
              authUser.role,
            );

            enqueueEvent({
              type: "connected",
              clientId: registration.clientId,
              serverCursor,
              connectedDevices: registration.connectedDevices,
              activeFocus: registration.activeFocus,
              serverTime: Date.now(),
            });

            heartbeatTimer = globalThis.setInterval(() => {
              if (closed || forceClosing) return;
              // Re-verify active allowlist seat in O(1) RAM on heartbeat as defense-in-depth
              const activeCheck = deps.allowlistStore.verifyActiveMember(
                authUser.email,
                authUser.id,
              );
              if (!activeCheck.ok) {
                enqueueEvent({
                  type: "auth.revoked",
                  reason: activeCheck.message,
                  serverTime: Date.now(),
                });
                forceClose();
                return;
              }

              void deps.journalStore
                .getServerCursor(authUser.id, authUser.role)
                .then((latestCursor) => {
                  if (closed || forceClosing) return;
                  const snapshot = deps.realtimeBroker.getPresenceSnapshot(
                    authUser.id,
                  );
                  enqueueEvent({
                    type: "heartbeat",
                    serverCursor: latestCursor,
                    connectedDevices: snapshot.connectedDevices,
                    serverTime: Date.now(),
                  });
                })
                .catch(() => {
                  // Transient read issue should not tear down active stream
                });
            }, SSE_HEARTBEAT_INTERVAL_MS);

            await abortPromise;
            await writeChain;
          } finally {
            cleanup();
          }
        });
      },
    )
    .post(
      "/focus",
      requireSession,
      tanageValidator("header", SyncDeviceHeaderSchema),
      tanageValidator("json", RealtimeFocusUpdateRequestSchema),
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
                "Header x-tanage-device-id không khớp với deviceId của phiên Pomodoro.",
              requestId,
            },
          };
          return c.json(mismatchErr, 400);
        }

        if (
          body.activeFocus !== null &&
          body.activeFocus.deviceId !== body.deviceId
        ) {
          const focusMismatchErr: ApiErrorEnvelope = {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message:
                "activeFocus.deviceId phải khớp với deviceId đang gửi tín hiệu.",
              requestId,
            },
          };
          return c.json(focusMismatchErr, 400);
        }

        // Strict server-side userId lock: Pomodoro presence ONLY syncs between devices of `authUser.id`
        const presence = deps.realtimeBroker.setActiveFocus(
          authUser.id,
          body.deviceId,
          body.activeFocus,
        );

        // Layer 6: True-Upsert Pomodoro push alarm strictly for `authUser.id`
        const nowMs = Date.now();
        const pomoDedupeKey = buildPomodoroAlarmDedupeKey(authUser.id);
        if (body.activeFocus !== null && body.activeFocus.status === "running") {
          const targetEndMs =
            body.activeFocus.endAtEpochMs !== null &&
            body.activeFocus.endAtEpochMs > nowMs
              ? body.activeFocus.endAtEpochMs
              : body.activeFocus.remainingSec > 0
                ? nowMs + body.activeFocus.remainingSec * 1000
                : 0;

          if (targetEndMs > nowMs) {
            await deps.jobQueue.enqueue(
              "orchestrate.pomodoro_alarm",
              {
                userId: authUser.id,
                focusLabel: body.activeFocus.focusLabel,
                expectedEndAtEpochMs: targetEndMs,
                originDeviceId: body.deviceId,
              },
              {
                dedupeKey: pomoDedupeKey,
                userId: authUser.id,
                delayMs: Math.max(0, targetEndMs - nowMs),
              },
            );
          } else {
            await deps.jobQueue.cancelByDedupeKey(pomoDedupeKey);
          }
        } else {
          await deps.jobQueue.cancelByDedupeKey(pomoDedupeKey);
        }

        const payload: RealtimeFocusUpdateResponse = {
          ok: true,
          connectedDevices: presence.connectedDevices,
          activeFocus: presence.activeFocus,
          serverTime: Date.now(),
        };

        return c.json(payload, 200);
      },
    );
}
