import { Hono } from "hono";
import type { Context, Env, Input } from "hono";
import {
  ConfirmUploadRequestSchema,
  DownloadUrlQuerySchema,
  PresignUploadRequestSchema,
} from "../../shared/contracts";
import type { ApiErrorCode, ApiErrorEnvelope } from "../../shared/contracts";
import { createRequireSessionMiddleware } from "../middleware/require-auth";
import { tanageValidator } from "../middleware/tanage-validator";
import type {
  ApiDeps,
  MediaVaultFailureStatus,
  TanageAppEnv,
} from "../ports";

function buildErrorEnvelope(
  code: ApiErrorCode,
  message: string,
  requestId: string,
): ApiErrorEnvelope {
  return {
    ok: false,
    error: {
      code,
      message,
      requestId,
    },
  };
}

function respondMediaError<
  E extends Env & { Variables: { requestId: string } },
  P extends string,
  I extends Input,
>(
  c: Context<E, P, I>,
  status: MediaVaultFailureStatus,
  code: ApiErrorCode,
  message: string,
) {
  const existingId = c.get("requestId");
  const requestId =
    typeof existingId === "string" && existingId.length > 0
      ? existingId
      : globalThis.crypto.randomUUID();
  const envelope = buildErrorEnvelope(code, message, requestId);

  switch (status) {
    case 400:
      return c.json(envelope, 400);
    case 401:
      return c.json(envelope, 401);
    case 403:
      return c.json(envelope, 403);
    case 404:
      return c.json(envelope, 404);
    case 410:
      return c.json(envelope, 410);
    case 413:
      return c.json(envelope, 413);
    case 422:
      return c.json(envelope, 422);
    case 429:
      return c.json(envelope, 429);
  }
}

/**
 * Layer 7 Strictly Personal Isolated Media Routes (`/api/v1/media/*`):
 * - Pure hexagonal TypeScript (ZERO node:*, drizzle-orm, aws4fetch, process, Buffer)
 * - 100% method-chaining for full end-to-end `hc<TanageApiApp>` type inference
 * - Every authenticated endpoint locks `userId` strictly to `c.get("authUser").id`
 *   (cross-user IDOR always returns `404 NOT_FOUND`)
 * - Local disk fallback streams through `/local-put/:token` & `/local-get/:token`
 *   using standard Web `ReadableStream<Uint8Array>`
 */
export function createMediaRoutes(deps: ApiDeps) {
  const requireSession = createRequireSessionMiddleware(deps);

  return new Hono<TanageAppEnv>()
    .get("/quota", requireSession, async (c) => {
      if (!deps.mediaVault) {
        return respondMediaError(
          c,
          404,
          "NOT_FOUND",
          "Kho lưu trữ tệp đính kèm chưa được kích hoạt.",
        );
      }
      const authUser = c.get("authUser");
      const summary = await deps.mediaVault.getQuotaSummary(authUser.id);
      return c.json(summary, 200);
    })
    .post(
      "/presign-upload",
      requireSession,
      tanageValidator("json", PresignUploadRequestSchema),
      async (c) => {
        if (!deps.mediaVault) {
          return respondMediaError(
            c,
            404,
            "NOT_FOUND",
            "Kho lưu trữ tệp đính kèm chưa được kích hoạt.",
          );
        }
        const authUser = c.get("authUser");
        const body = c.req.valid("json");
        const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
        const publicBaseOrigin = deps.authGateway.resolveTrustedPublicOrigin(
          c.req.raw,
          remoteAddr,
        );

        const result = await deps.mediaVault.presignUpload({
          userId: authUser.id,
          request: body,
          publicBaseOrigin,
        });

        if (!result.ok) {
          return respondMediaError(c, result.status, result.code, result.message);
        }

        return c.json(result.data, 200);
      },
    )
    .post(
      "/confirm",
      requireSession,
      tanageValidator("json", ConfirmUploadRequestSchema),
      async (c) => {
        if (!deps.mediaVault) {
          return respondMediaError(
            c,
            404,
            "NOT_FOUND",
            "Kho lưu trữ tệp đính kèm chưa được kích hoạt.",
          );
        }
        const authUser = c.get("authUser");
        const body = c.req.valid("json");
        const headerDeviceId =
          c.req.header("x-tanage-device-id")?.trim() || undefined;

        const result = await deps.mediaVault.confirmUpload({
          userId: authUser.id,
          request: body,
          originDeviceId: headerDeviceId ?? body.deviceId,
        });

        if (!result.ok) {
          return respondMediaError(c, result.status, result.code, result.message);
        }

        return c.json(result.data, 200);
      },
    )
    .get(
      "/:id/download-url",
      requireSession,
      tanageValidator("query", DownloadUrlQuerySchema),
      async (c) => {
        if (!deps.mediaVault) {
          return respondMediaError(
            c,
            404,
            "NOT_FOUND",
            "Kho lưu trữ tệp đính kèm chưa được kích hoạt.",
          );
        }
        const authUser = c.get("authUser");
        const attachmentId = c.req.param("id");
        const query = c.req.valid("query");
        const remoteAddr = deps.resolveRemoteAddr?.(c) ?? null;
        const publicBaseOrigin = deps.authGateway.resolveTrustedPublicOrigin(
          c.req.raw,
          remoteAddr,
        );

        const result = await deps.mediaVault.getDownloadUrl({
          userId: authUser.id,
          attachmentId,
          download: query.download === "1",
          publicBaseOrigin,
        });

        if (!result.ok) {
          return respondMediaError(c, result.status, result.code, result.message);
        }

        return c.json(result.data, 200);
      },
    )
    .delete("/:id", requireSession, async (c) => {
      if (!deps.mediaVault) {
        return respondMediaError(
          c,
          404,
          "NOT_FOUND",
          "Kho lưu trữ tệp đính kèm chưa được kích hoạt.",
        );
      }
      const authUser = c.get("authUser");
      const attachmentId = c.req.param("id");
      const headerDeviceId =
        c.req.header("x-tanage-device-id")?.trim() || undefined;

      const result = await deps.mediaVault.softDeleteAttachment({
        userId: authUser.id,
        attachmentId,
        originDeviceId: headerDeviceId,
      });

      if (!result.ok) {
        return respondMediaError(c, result.status, result.code, result.message);
      }

      return c.json(result.data, 200);
    })
    .put("/local-put/:token", async (c) => {
      if (!deps.mediaVault) {
        return respondMediaError(
          c,
          404,
          "NOT_FOUND",
          "Chế độ lưu trữ cục bộ chưa được kích hoạt.",
        );
      }

      const token = c.req.param("token");
      const rawLength = c.req.header("content-length");
      const parsedLength =
        rawLength !== undefined ? Number.parseInt(rawLength, 10) : Number.NaN;

      const result = await deps.mediaVault.handleLocalPut({
        token,
        contentType: c.req.header("content-type") ?? null,
        contentLength: Number.isFinite(parsedLength) ? parsedLength : null,
        body: c.req.raw.body,
      });

      if (!result.ok) {
        return respondMediaError(c, result.status, result.code, result.message);
      }

      c.header("ETag", result.etag);
      return c.json(
        {
          ok: true as const,
          byteSize: result.byteSize,
          etag: result.etag,
        },
        200,
      );
    })
    .get("/local-get/:token", async (c) => {
      if (!deps.mediaVault) {
        return respondMediaError(
          c,
          404,
          "NOT_FOUND",
          "Chế độ đọc tệp cục bộ chưa được kích hoạt.",
        );
      }

      const token = c.req.param("token");
      const download = c.req.query("download") === "1";

      const result = await deps.mediaVault.handleLocalGet({
        token,
        download,
      });

      if (!result.ok) {
        return respondMediaError(c, result.status, result.code, result.message);
      }

      const headers = new Headers();
      headers.set("Content-Type", result.contentType);
      headers.set("Content-Length", String(result.contentLength));
      headers.set("Content-Disposition", result.contentDisposition);
      headers.set("Cache-Control", result.cacheControl);
      headers.set("Content-Security-Policy", result.contentSecurityPolicy);
      headers.set("X-Content-Type-Options", "nosniff");

      return new Response(result.stream, {
        status: 200,
        headers,
      });
    });
}
