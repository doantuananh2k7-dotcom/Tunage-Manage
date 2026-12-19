import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import {
  InMemoryAuthRateLimitStore,
  OWNER_COOKIE_NAME,
  OwnerAuthAdapter,
  createOwnerSessionToken,
  hashOwnerPasswordScrypt,
} from "../server/adapters/owner-auth-adapter";
import { InMemoryChatRateLimiter } from "../server/adapters/pg-chat-rate-limiter";
import { MultiProviderAiRouter } from "../server/domain/aiRouter";
import type { TanageAppEnv } from "../server/ports";
import {
  CHAT_RATE_LIMIT_MAX_REQUESTS,
  createChatRoutes,
} from "../server/routes/chat";
import {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  createEdgeApiApp,
} from "../functions/api/[[route]]";

const TEST_SECRET =
  "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
const OWNER_HASH = hashOwnerPasswordScrypt("TestOwnerPass#2026");

function buildValidCookie(nowSec = Math.floor(Date.now() / 1000)): string {
  const token = createOwnerSessionToken(
    {
      sub: "owner",
      iat: nowSec,
      exp: nowSec + 25 * 24 * 60 * 60,
      v: 1,
    },
    TEST_SECRET,
  );
  return `${OWNER_COOKIE_NAME}=${token}`;
}

function createSampleChatBody() {
  return {
    message: "Tổng kết chi tiêu hôm nay giúp mình",
    history: [],
    context: {
      nowIso: "2026-12-19T14:00:00+07:00",
      timezone: "Asia/Ho_Chi_Minh",
      todayDateKey: "2026-12-19",
      currentMonthKey: "2026-12",
      activeTab: "routine",
      tutoringClassesAllowlist: [],
      coursesAllowlist: [],
      timeBlockCategoriesAllowlist: ["study", "code", "tutoring", "life"],
      expenseCategoriesAllowlist: [
        "food",
        "coffee",
        "transport",
        "study",
        "living",
      ],
      snippetTechTagsAllowlist: [
        "TypeScript",
        "React/PWA",
        "SQL/Backend",
        "Rust",
        "DSA",
      ],
      freeSlots14d: [],
      scheduleConflicts: [],
    },
  };
}

describe("3. Backend `/api/chat`: Static GET, CSRF 403, Auth 401, Zod 400, Isolated chat_ratelimit 429 & Sanitized Parallel Ping", () => {
  it("GET /api/chat returns static status WITHOUT calling LLM or touching DB rate-limiter", async () => {
    let llmCalls = 0;
    const authStore = new InMemoryAuthRateLimitStore();
    const chatLimiter = new InMemoryChatRateLimiter();

    const ownerAuth = new OwnerAuthAdapter({
      rateLimitStore: authStore,
      env: {
        OWNER_PASSWORD_HASH: OWNER_HASH,
        SESSION_SECRET: TEST_SECRET,
        SESSION_VERSION: "1",
      },
    });

    const aiRouter = new MultiProviderAiRouter({
      env: { GEMINI_API_KEYS: "SECRET_GEMINI_KEY_XYZ" },
      fetchImpl: (async () => {
        llmCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const app = new Hono<TanageAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-get-1");
      await next();
    });
    app.route(
      "/api/chat",
      createChatRoutes({
        ownerAuth,
        chatRateLimiter: chatLimiter,
        aiChatRouter: aiRouter,
      }),
    );

    const resUnauth = await app.request("https://tanage.app/api/chat");
    assert.equal(resUnauth.status, 200);
    const bodyUnauth = (await resUnauth.json()) as Record<string, unknown>;
    assert.equal(bodyUnauth.aiConfigured, true);
    assert.equal(bodyUnauth.authenticated, false);
    assert.equal(bodyUnauth.providerCount, 1);
    assert.equal(bodyUnauth.primaryProvider, "gemini");
    assert.equal(llmCalls, 0);

    const resAuth = await app.request("https://tanage.app/api/chat", {
      headers: { Cookie: buildValidCookie() },
    });
    assert.equal(resAuth.status, 200);
    const bodyAuth = (await resAuth.json()) as Record<string, unknown>;
    assert.equal(bodyAuth.authenticated, true);
    assert.equal(llmCalls, 0);
    assert.equal(chatLimiter.getBucketCount("chat:owner:owner"), 0);
  });

  it("enforces CSRF 403, Auth 401, Zod 400, and isolated chat_ratelimit 429 (40 req / 10 min) WITHOUT touching auth_ratelimit", async () => {
    const authStore = new InMemoryAuthRateLimitStore();
    const chatLimiter = new InMemoryChatRateLimiter();

    const ownerAuth = new OwnerAuthAdapter({
      rateLimitStore: authStore,
      env: {
        OWNER_PASSWORD_HASH: OWNER_HASH,
        SESSION_SECRET: TEST_SECRET,
        SESSION_VERSION: "1",
      },
    });

    const aiRouter = new MultiProviderAiRouter({
      env: { OPENAI_API_KEYS: "sk-test-secret-123" },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Đã nhận!",
                    mood: "idle",
                    proposedActions: [],
                    followUpChips: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch,
    });

    const app = new Hono<TanageAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-post-1");
      await next();
    });
    app.route(
      "/api/chat",
      createChatRoutes({
        ownerAuth,
        chatRateLimiter: chatLimiter,
        aiChatRouter: aiRouter,
      }),
    );

    const validCookie = buildValidCookie();

    // 1. CSRF Failure (wrong origin) -> 403
    const csrfRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://attacker.example",
        Host: "tanage.app",
        Cookie: validCookie,
      },
      body: JSON.stringify(createSampleChatBody()),
    });
    assert.equal(csrfRes.status, 403);

    // 2. Auth Failure (missing cookie) -> 401
    const unauthRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
      },
      body: JSON.stringify(createSampleChatBody()),
    });
    assert.equal(unauthRes.status, 401);

    // 3. Zod Failure (history > 12 messages or disallowed image mimeType) -> 400
    const badMimeRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        Cookie: validCookie,
      },
      body: JSON.stringify({
        ...createSampleChatBody(),
        image: {
          mimeType: "image/gif",
          base64Data: "AAAA1111BBBB2222CCCC",
        },
      }),
    });
    assert.equal(badMimeRes.status, 400);

    // 4. Dedicated chat_ratelimit: 40 allowed, 41st returns 429 + Retry-After
    for (let i = 0; i < CHAT_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const okRes = await app.request("https://tanage.app/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tanage.app",
          Host: "tanage.app",
          Cookie: validCookie,
        },
        body: JSON.stringify(createSampleChatBody()),
      });
      assert.equal(okRes.status, 200, `Request #${i + 1} should succeed`);
    }

    const limitedRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        Cookie: validCookie,
      },
      body: JSON.stringify(createSampleChatBody()),
    });
    assert.equal(limitedRes.status, 429);
    const retryAfter = Number.parseInt(
      limitedRes.headers.get("Retry-After") ?? "0",
      10,
    );
    assert.ok(retryAfter > 0, "Expected positive Retry-After header on 429");

    // STRICT ISOLATION: auth_ratelimit MUST remain completely untouched!
    assert.equal(await authStore.getBucket("__global__"), null);
  });

  it("runs `{ action: 'ping' }` in parallel and sanitizes every error with ZERO leakage of API keys or upstream raw bodies", async () => {
    const authStore = new InMemoryAuthRateLimitStore();
    const chatLimiter = new InMemoryChatRateLimiter();

    const ownerAuth = new OwnerAuthAdapter({
      rateLimitStore: authStore,
      env: {
        OWNER_PASSWORD_HASH: OWNER_HASH,
        SESSION_SECRET: TEST_SECRET,
        SESSION_VERSION: "1",
      },
    });

    const SECRET_GEM = "AIzaSy-SUPER-SECRET-GEMINI-KEY-99999";
    const SECRET_OAI = "sk-proj-SUPER-SECRET-OPENAI-KEY-88888";
    const RAW_UPSTREAM_BODY =
      "INTERNAL_STACK_TRACE: invalid token AIzaSy-SUPER-SECRET-GEMINI-KEY-99999 on shard-7";

    let inFlight = 0;
    let maxConcurrency = 0;

    const mockFetch = (async (input: RequestInfo | URL) => {
      inFlight += 1;
      maxConcurrency = Math.max(maxConcurrency, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;

      const url = String(input);
      if (url.includes("generativelanguage")) {
        return new Response(RAW_UPSTREAM_BODY, { status: 401 });
      }
      return new Response("upstream rate limit secret payload", { status: 429 });
    }) as typeof fetch;

    const aiRouter = new MultiProviderAiRouter({
      env: {
        GEMINI_API_KEYS: SECRET_GEM,
        OPENAI_API_KEYS: SECRET_OAI,
      },
      fetchImpl: mockFetch,
    });

    const app = new Hono<TanageAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-ping-1");
      await next();
    });
    app.route(
      "/api/chat",
      createChatRoutes({
        ownerAuth,
        chatRateLimiter: chatLimiter,
        aiChatRouter: aiRouter,
      }),
    );

    const res = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        Cookie: buildValidCookie(),
      },
      body: JSON.stringify({ action: "ping" }),
    });

    assert.equal(res.status, 200);
    const rawText = await res.text();

    // Parallel execution verified
    assert.equal(maxConcurrency, 2, "Ping must probe providers in parallel");

    // ZERO secret or raw upstream body leakage
    assert.ok(!rawText.includes(SECRET_GEM));
    assert.ok(!rawText.includes(SECRET_OAI));
    assert.ok(!rawText.includes("INTERNAL_STACK_TRACE"));
    assert.ok(!rawText.includes("shard-7"));
    assert.ok(!rawText.includes("upstream rate limit secret payload"));

    const parsed = JSON.parse(rawText) as {
      readonly ok: boolean;
      readonly providers: ReadonlyArray<{
        readonly name: string;
        readonly status: string;
      }>;
      readonly healthyCount: number;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.healthyCount, 0);
    assert.equal(parsed.providers.length, 2);
    assert.equal(
      parsed.providers.find((p) => p.name === "gemini")?.status,
      "INVALID_KEY_401",
    );
    assert.equal(
      parsed.providers.find((p) => p.name === "openai")?.status,
      "RATE_LIMITED_429",
    );
  });

  it("Cloudflare Pages Edge API (`functions/api/[[route]].ts`) runs auth + chat routes with isolated D1 tables", async () => {
    const tables = {
      auth_ratelimit: new Map<string, Record<string, unknown>>(),
      chat_ratelimit: new Map<string, Record<string, unknown>>(),
    };

    const mockD1: D1DatabaseLike = {
      prepare(query: string): D1PreparedStatementLike {
        let params: unknown[] = [];
        const stmt: D1PreparedStatementLike = {
          bind(...values: unknown[]) {
            params = values;
            return stmt;
          },
          async first<T = Record<string, unknown>>() {
            if (query.includes("FROM chat_ratelimit")) {
              return (
                (tables.chat_ratelimit.get(String(params[0])) as T) ?? null
              );
            }
            if (query.includes("FROM auth_ratelimit")) {
              return (
                (tables.auth_ratelimit.get(String(params[0])) as T) ?? null
              );
            }
            return null;
          },
          async run() {
            if (query.includes("INSERT INTO chat_ratelimit")) {
              tables.chat_ratelimit.set(String(params[0]), {
                bucket_key: String(params[0]),
                request_count: 1,
                window_started_at_ms: Number(params[1]),
                reset_at_ms: Number(params[2]),
                updated_at_ms: Number(params[3]),
              });
            } else if (query.includes("UPDATE chat_ratelimit")) {
              const row = tables.chat_ratelimit.get(String(params[2]));
              if (row) {
                row.request_count = Number(params[0]);
                row.updated_at_ms = Number(params[1]);
              }
            } else if (query.includes("INSERT INTO auth_ratelimit")) {
              tables.auth_ratelimit.set(String(params[0]), {
                bucket_key: String(params[0]),
                failed_attempts: Number(params[1]),
                window_started_at_ms: Number(params[2]),
                locked_until_ms: Number(params[3]),
                updated_at_ms: Number(params[4]),
              });
            } else if (query.includes("DELETE FROM auth_ratelimit")) {
              tables.auth_ratelimit.delete(String(params[0]));
            }
            return { success: true };
          },
        };
        return stmt;
      },
    };

    const edgeApp = createEdgeApiApp({
      DB: mockD1,
      OWNER_PASSWORD_HASH: OWNER_HASH,
      SESSION_SECRET: TEST_SECRET,
      SESSION_VERSION: "1",
    });

    // 1. Static GET /api/chat (no AI keys configured yet -> aiConfigured: false, 0 DB writes)
    const statusRes = await edgeApp.request(
      "https://tanage.doantunanghy.dpdns.org/api/chat",
    );
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.aiConfigured, false);
    assert.equal(statusJson.authenticated, false);
    assert.equal(tables.chat_ratelimit.size, 0);
    assert.equal(tables.auth_ratelimit.size, 0);

    // 2. Cloud Owner Login -> sets HttpOnly session cookie
    const loginRes = await edgeApp.request(
      "https://tanage.doantunanghy.dpdns.org/api/auth/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tanage.doantunanghy.dpdns.org",
          Host: "tanage.doantunanghy.dpdns.org",
        },
        body: JSON.stringify({ password: "TestOwnerPass#2026" }),
      },
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes(`${OWNER_COOKIE_NAME}=`));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("Secure"));

    const cookiePair = setCookie.split(";")[0]!;

    // 3. Authenticated GET /api/auth/session & GET /api/chat
    const sessionRes = await edgeApp.request(
      "https://tanage.doantunanghy.dpdns.org/api/auth/session",
      {
        headers: { Cookie: cookiePair },
      },
    );
    assert.equal(sessionRes.status, 200);
    const sessionJson = (await sessionRes.json()) as Record<string, unknown>;
    assert.equal(sessionJson.authenticated, true);

    const authChatStatus = await edgeApp.request(
      "https://tanage.doantunanghy.dpdns.org/api/chat",
      {
        headers: { Cookie: cookiePair },
      },
    );
    assert.equal(authChatStatus.status, 200);
    assert.equal(
      ((await authChatStatus.json()) as Record<string, unknown>).authenticated,
      true,
    );

    // 4. Authenticated POST /api/chat { action: 'ping' } touches ONLY chat_ratelimit
    const pingRes = await edgeApp.request(
      "https://tanage.doantunanghy.dpdns.org/api/chat",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tanage.doantunanghy.dpdns.org",
          Host: "tanage.doantunanghy.dpdns.org",
          Cookie: cookiePair,
        },
        body: JSON.stringify({ action: "ping" }),
      },
    );
    assert.equal(pingRes.status, 200);
    assert.equal(tables.chat_ratelimit.size, 1);
    assert.equal(tables.auth_ratelimit.size, 0);
  });
});
