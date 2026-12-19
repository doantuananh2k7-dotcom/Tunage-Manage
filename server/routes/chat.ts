import { Hono } from "hono";
import {
  ChatPingRequestSchema,
  ChatTurnRequestSchema,
} from "../../shared/contracts";
import type {
  ChatPingResponse,
  ChatStatusResponse,
  ChatTurnResponse,
} from "../../shared/contracts";
import { AiRouterError } from "../domain/aiRouter";
import {
  buildGroundedSystemPrompt,
  parseAndValidateChatOutput,
} from "../domain/chatProtocol";
import { assertSameOriginRequest } from "../middleware/csrf-guard";
import type { ApiDeps, TanageAppEnv } from "../ports";

/* ============================================================================
 * Tanage TA-Bot Backend API (`/api/chat`) — Pure Hexagonal Route Module
 *
 * - `GET /api/chat`:
 *     Static health & auth status ONLY (`{ aiConfigured, authenticated,
 *     providerCount, primaryProvider }`) — ZERO LLM calls, ZERO DB writes.
 *
 * - `POST /api/chat`:
 *     Enforces 4 sequential mandatory defense layers:
 *     1. Strict CSRF Same-Origin Guard (`Content-Type: application/json` +
 *        `Origin` host match or `Sec-Fetch-Site: same-origin`) -> HTTP 403
 *     2. HttpOnly Session Cookie authentication (Cloud Owner Auth cookie OR
 *        Better Auth session + active allowlist) -> HTTP 401
 *     3. Strict Zod payload validation (`ChatPingRequestSchema` or
 *        `ChatTurnRequestSchema`) -> HTTP 400
 *     4. Dedicated DB rate-limit (`chat_ratelimit`: 40 requests / 10 min,
 *        completely isolated from `auth_ratelimit`) -> HTTP 429 + Retry-After
 * ========================================================================== */

export const CHAT_RATE_LIMIT_MAX_REQUESTS = 40 as const;
export const CHAT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

interface ChatAuthResolution {
  readonly authenticated: boolean;
  readonly subjectKey: string | null;
  readonly setCookieHeader?: string;
}

async function resolveChatSession(
  request: Request,
  deps: Pick<ApiDeps, "ownerAuth" | "authGateway" | "allowlistStore">,
): Promise<ChatAuthResolution> {
  // 1. Cloud Owner Auth HttpOnly cookie (`tanage_session`)
  if (deps.ownerAuth) {
    const ownerCheck = deps.ownerAuth.checkSession(request);
    if (ownerCheck.authenticated && ownerCheck.payload) {
      return {
        authenticated: true,
        subjectKey: `owner:${ownerCheck.payload.sub}`,
        setCookieHeader: ownerCheck.setCookieHeader,
      };
    }
  }

  // 2. Better Auth HttpOnly session cookie + 0ms active allowlist verification
  if (deps.authGateway && deps.allowlistStore) {
    try {
      const session = await deps.authGateway.getSessionFromHeaders(
        request.headers,
      );
      if (session) {
        const member = deps.allowlistStore.verifyActiveMember(
          session.user.email,
          session.user.id,
        );
        if (member.ok) {
          return {
            authenticated: true,
            subjectKey: `user:${session.user.id}`,
          };
        }
      }
    } catch {
      // Fall through to unauthenticated
    }
  }

  return {
    authenticated: false,
    subjectKey: null,
  };
}

export interface CreateChatRoutesOptions {
  /**
   * When `false` (default), same-origin Tanage users & friends can use TA-Bot
   * directly without Cloud Owner Login, still protected by CSRF Same-Origin,
   * Zod validation, and per-IP `chat_ratelimit` (40 req / 10 min).
   * Set `true` to strictly require an HttpOnly session cookie (HTTP 401).
   */
  readonly requireAuth?: boolean;
}

function extractPublicRateLimitClientKey(headers: Headers): string {
  const cf = headers.get("cf-connecting-ip")?.split(",")[0]?.trim();
  if (cf) return `ip:${cf.slice(0, 64)}`;
  const vercel = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercel) return `ip:${vercel.slice(0, 64)}`;
  const real = headers.get("x-real-ip")?.split(",")[0]?.trim();
  if (real) return `ip:${real.slice(0, 64)}`;
  return "ip:anon";
}

export function createChatRoutes(
  deps: Pick<
    ApiDeps,
    | "ownerAuth"
    | "authGateway"
    | "allowlistStore"
    | "chatRateLimiter"
    | "aiChatRouter"
    | "logger"
  >,
  options?: CreateChatRoutesOptions,
) {
  const requireAuth = options?.requireAuth ?? false;

  return new Hono<TanageAppEnv>()
    .get("/", async (c) => {
      c.header("Cache-Control", "no-store");

      // STRICT: Static status check ONLY — NO LLM call, NO DB write
      const routerStatus = deps.aiChatRouter?.getStatus() ?? {
        aiConfigured: false,
        providerCount: 0,
        primaryProvider: null,
      };
      const auth = await resolveChatSession(c.req.raw, deps);
      if (auth.setCookieHeader) {
        c.header("Set-Cookie", auth.setCookieHeader);
      }

      const payload: ChatStatusResponse = {
        ok: true,
        aiConfigured: routerStatus.aiConfigured,
        authenticated: requireAuth ? auth.authenticated : true,
        providerCount: routerStatus.providerCount,
        primaryProvider: routerStatus.primaryProvider,
      };
      return c.json(payload, 200);
    })
    .post("/", async (c) => {
      c.header("Cache-Control", "no-store");
      const requestId =
        c.get("requestId") || globalThis.crypto.randomUUID();

      // Layer 1: Strict CSRF Same-Origin Guard (HTTP 403)
      const csrf = assertSameOriginRequest(c.req.raw);
      if (!csrf.ok) {
        return c.json(
          {
            ok: false,
            error: {
              code: csrf.code,
              message: csrf.message,
              requestId,
            },
          },
          403,
        );
      }

      // Layer 2: Optional HttpOnly Session Cookie Authentication (HTTP 401 when `requireAuth: true`)
      const auth = await resolveChatSession(c.req.raw, deps);
      if (auth.setCookieHeader) {
        c.header("Set-Cookie", auth.setCookieHeader);
      }
      if (requireAuth && (!auth.authenticated || !auth.subjectKey)) {
        return c.json(
          {
            ok: false,
            error: {
              code: "UNAUTHORIZED",
              message:
                "Cần đăng nhập phiên Cloud để sử dụng TA-Bot AI. Bạn vẫn có thể dùng chế độ tách nhanh 0ms offline.",
              requestId,
            },
          },
          401,
        );
      }
      const rateLimitSubject =
        auth.authenticated && auth.subjectKey
          ? auth.subjectKey
          : extractPublicRateLimitClientKey(c.req.raw.headers);

      // Layer 3: Strict Zod Request Body Validation (HTTP 400)
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json(
          {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message: "Nội dung JSON gửi lên không hợp lệ.",
              requestId,
            },
          },
          400,
        );
      }

      const pingParsed = ChatPingRequestSchema.safeParse(rawBody);
      const chatParsed = pingParsed.success
        ? null
        : ChatTurnRequestSchema.safeParse(rawBody);

      if (!pingParsed.success && (!chatParsed || !chatParsed.success)) {
        const firstIssue =
          chatParsed && !chatParsed.success
            ? chatParsed.error.issues[0]
            : undefined;
        const issueMessage = firstIssue
          ? `${firstIssue.path.join(".") || "body"}: ${firstIssue.message}`
          : "Dữ liệu yêu cầu chat không hợp lệ.";
        return c.json(
          {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message: issueMessage,
              requestId,
            },
          },
          400,
        );
      }

      // Layer 4: Dedicated `chat_ratelimit` Table (40 req / 10 min -> HTTP 429 + Retry-After)
      if (deps.chatRateLimiter) {
        const rl = await deps.chatRateLimiter.consume(
          `chat:${rateLimitSubject}`,
          CHAT_RATE_LIMIT_MAX_REQUESTS,
          CHAT_RATE_LIMIT_WINDOW_MS,
        );
        if (!rl.allowed) {
          c.header("Retry-After", String(rl.retryAfterSec));
          return c.json(
            {
              ok: false,
              error: {
                code: "TOO_MANY_REQUESTS",
                message: `Bạn đã gửi quá 40 lượt chat trong 10 phút. Vui lòng thử lại sau ${rl.retryAfterSec} giây.`,
                retryAfterSec: rl.retryAfterSec,
                requestId,
              },
            },
            429,
          );
        }
      }

      // Safe Parallel Provider Ping Diagnostic Mode (`{ action: 'ping' }`)
      if (pingParsed.success) {
        const providers = deps.aiChatRouter
          ? await deps.aiChatRouter.pingProviders()
          : [];
        const healthyCount = providers.filter((p) => p.status === "OK").length;
        const response: ChatPingResponse = {
          ok: true,
          action: "ping",
          providers,
          healthyCount,
        };
        return c.json(response, 200);
      }

      if (!chatParsed || !chatParsed.success) {
        return c.json(
          {
            ok: false,
            error: {
              code: "BAD_REQUEST",
              message: "Dữ liệu yêu cầu chat không hợp lệ.",
              requestId,
            },
          },
          400,
        );
      }

      const turn = chatParsed.data;
      if (!deps.aiChatRouter || !deps.aiChatRouter.getStatus().aiConfigured) {
        return c.json(
          {
            ok: false,
            error: {
              code: "AI_NOT_CONFIGURED",
              message:
                "Máy chủ chưa cấu hình API Key cho TA-Bot AI. Bạn vẫn có thể dùng chế độ tách nhanh 0ms offline.",
              requestId,
            },
          },
          503,
        );
      }

      const minimalMode = Boolean(turn.minimalMode || turn.context.minimalMode);
      const systemPrompt = buildGroundedSystemPrompt(turn.context, {
        minimalMode,
      });
      const effectiveHistory =
        minimalMode && turn.image ? [] : turn.history;

      try {
        const completion = await deps.aiChatRouter.generateCompletion({
          systemPrompt,
          history: effectiveHistory,
          userMessage: turn.message,
          image: turn.image ?? null,
          signal: c.req.raw.signal,
        });

        const validated = parseAndValidateChatOutput(
          completion.text,
          turn.context,
        );

        const response: ChatTurnResponse = {
          ok: true,
          reply: validated.reply,
          mood: validated.mood,
          proposedActions: validated.proposedActions,
          followUpChips: validated.followUpChips,
          providerUsed: completion.providerUsed,
          modelUsed: completion.modelUsed,
          latencyMs: completion.latencyMs,
          attemptsUsed: completion.attemptsUsed,
        };
        return c.json(response, 200);
      } catch (error) {
        if (error instanceof AiRouterError) {
          return c.json(
            {
              ok: false,
              error: {
                code: error.code,
                message: error.message,
                sanitizedStatus: error.lastSanitizedStatus,
                requestId,
              },
            },
            error.status,
          );
        }

        deps.logger?.error(
          { requestId },
          "Unexpected TA-Bot chat route error (upstream body suppressed)",
        );

        return c.json(
          {
            ok: false,
            error: {
              code: "UPSTREAM_FAILED",
              message:
                "Không thể xử lý phản hồi AI lúc này. Bạn có thể thử lại hoặc dùng tách nhanh 0ms.",
              requestId,
            },
          },
          502,
        );
      }
    });
}
