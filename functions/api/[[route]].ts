import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import { Hono } from "hono";
import { MultiProviderAiRouter } from "../../server/domain/aiRouter";
import type {
  ApiDeps,
  ChatRateLimitDecision,
  ChatRateLimiterPort,
  OwnerAuthPort,
  OwnerLoginOutcome,
  OwnerSessionCheckResult,
  OwnerSessionPayload,
  TanageAppEnv,
} from "../../server/ports";
import { createChatRoutes } from "../../server/routes/chat";
import { createOwnerAuthRoutes } from "../../server/routes/owner-auth";

/* ============================================================================
 * Tanage Cloudflare Pages Edge Function (`functions/api/[[route]].ts`)
 *
 * Serves production API routes natively on Cloudflare Pages alongside `dist/`:
 *  - `GET  /api/auth/session`  (HMAC-SHA256 HttpOnly cookie + Sliding Refresh)
 *  - `POST /api/auth/login`    (Strict CSRF + Scrypt + D1 `auth_ratelimit`)
 *  - `POST /api/auth/logout`   (Strict CSRF + clear cookie)
 *  - `GET  /api/chat`          (Static status ONLY — 0 LLM calls, 0 DB writes)
 *  - `POST /api/chat`          (CSRF 403 -> Auth 401 -> Zod 400 -> D1
 *                               `chat_ratelimit` 40/10m -> Ping or AI Router)
 * ========================================================================== */

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface TanagePagesEnv {
  readonly DB?: D1DatabaseLike;
  readonly OWNER_PASSWORD_HASH?: string;
  readonly SESSION_SECRET?: string;
  readonly BETTER_AUTH_SECRET?: string;
  readonly SESSION_VERSION?: string;
  readonly AI_PRIMARY_PROVIDER?: string;
  readonly AI_PROVIDERS_JSON?: string;
  readonly GEMINI_API_KEYS?: string;
  readonly GEMINI_API_KEY?: string;
  readonly GEMINI_MODEL?: string;
  readonly GEMINI_BASE_URL?: string;
  readonly OPENAI_API_KEYS?: string;
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_BASE_URL?: string;
  readonly OPENAI_MODEL?: string;
  readonly [key: string]: unknown;
}

interface PagesEventContext {
  readonly request: Request;
  readonly env: TanagePagesEnv;
}

/* ============================================================================
 * 1. D1 Dedicated Chat Rate Limiter (`chat_ratelimit` table ONLY)
 * ========================================================================== */

class D1ChatRateLimiter implements ChatRateLimiterPort {
  private readonly db?: D1DatabaseLike;
  private initialized = false;

  constructor(db?: D1DatabaseLike) {
    this.db = db;
  }

  async init(): Promise<void> {
    if (!this.db || this.initialized) return;
    await this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS chat_ratelimit (
          bucket_key TEXT PRIMARY KEY NOT NULL,
          request_count INTEGER NOT NULL DEFAULT 0,
          window_started_at_ms INTEGER NOT NULL,
          reset_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )`,
      )
      .run();
    this.initialized = true;
  }

  async close(): Promise<void> {
    // Managed by Cloudflare D1 binding
  }

  async consume(
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<ChatRateLimitDecision> {
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindow = Math.max(1_000, Math.floor(windowMs));

    if (!this.db) {
      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, safeMax - 1),
        retryAfterSec: 0,
        resetAtMs: nowMs + safeWindow,
      };
    }

    await this.init();

    const existing = await this.db
      .prepare(
        `SELECT request_count, window_started_at_ms, reset_at_ms
         FROM chat_ratelimit
         WHERE bucket_key = ?1
         LIMIT 1`,
      )
      .bind(bucketKey)
      .first<{
        readonly request_count: number;
        readonly window_started_at_ms: number;
        readonly reset_at_ms: number;
      }>();

    if (!existing || existing.reset_at_ms <= nowMs) {
      const resetAtMs = nowMs + safeWindow;
      await this.db
        .prepare(
          `INSERT INTO chat_ratelimit (bucket_key, request_count, window_started_at_ms, reset_at_ms, updated_at_ms)
           VALUES (?1, 1, ?2, ?3, ?4)
           ON CONFLICT(bucket_key) DO UPDATE SET
             request_count = 1,
             window_started_at_ms = excluded.window_started_at_ms,
             reset_at_ms = excluded.reset_at_ms,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .bind(bucketKey, nowMs, resetAtMs, nowMs)
        .run();

      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, safeMax - 1),
        retryAfterSec: 0,
        resetAtMs,
      };
    }

    if (existing.request_count >= safeMax) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.reset_at_ms - nowMs) / 1000),
      );
      return {
        allowed: false,
        count: existing.request_count,
        remaining: 0,
        retryAfterSec,
        resetAtMs: existing.reset_at_ms,
      };
    }

    const nextCount = existing.request_count + 1;
    await this.db
      .prepare(
        `UPDATE chat_ratelimit
         SET request_count = ?1, updated_at_ms = ?2
         WHERE bucket_key = ?3`,
      )
      .bind(nextCount, nowMs, bucketKey)
      .run();

    return {
      allowed: true,
      count: nextCount,
      remaining: Math.max(0, safeMax - nextCount),
      retryAfterSec: 0,
      resetAtMs: existing.reset_at_ms,
    };
  }
}

/* ============================================================================
 * 2. D1 Cloud Owner Auth Adapter (`auth_ratelimit` table ONLY)
 * ========================================================================== */

const OWNER_COOKIE_NAME = "tanage_session";
const OWNER_SESSION_MAX_AGE_SEC = 2_592_000; // 30 days
const OWNER_SLIDING_REFRESH_THRESHOLD_SEC = 15 * 24 * 60 * 60; // 15 days
const OWNER_GLOBAL_KEY = "__global__";
const OWNER_WINDOW_MS = 15 * 60 * 1000;
const OWNER_IP_FAIL_THRESHOLD = 5;
const OWNER_IP_LOCKOUT_BASE_MS = 30_000;
const OWNER_IP_LOCKOUT_MAX_MS = 15 * 60 * 1000;
const OWNER_GLOBAL_FAIL_THRESHOLD = 15;
const OWNER_GLOBAL_LOCKOUT_MS = 15 * 60 * 1000;

interface D1AuthRateLimitRow {
  readonly bucket_key: string;
  readonly failed_attempts: number;
  readonly window_started_at_ms: number;
  readonly locked_until_ms: number;
  readonly updated_at_ms: number;
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function signPayloadB64(payloadB64: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest("base64url");
}

function createOwnerToken(
  payload: OwnerSessionPayload,
  secret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  return `${payloadB64}.${signPayloadB64(payloadB64, secret)}`;
}

function verifyOwnerToken(
  token: string,
  secret: string,
  expectedVersion: number,
  nowSec: number,
): OwnerSessionPayload | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || token.indexOf(".", dotIdx + 1) !== -1) return null;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = signPayloadB64(payloadB64, secret);
  const sigBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Partial<OwnerSessionPayload>;
    if (
      parsed.sub !== "owner" ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      typeof parsed.v !== "number" ||
      parsed.v !== expectedVersion ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return {
      sub: "owner",
      iat: parsed.iat,
      exp: parsed.exp,
      v: parsed.v,
    };
  } catch {
    return null;
  }
}

function verifyScryptPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const N = Number.parseInt(parts[1] ?? "", 10);
  const r = Number.parseInt(parts[2] ?? "", 10);
  const p = Number.parseInt(parts[3] ?? "", 10);
  const saltHex = parts[4] ?? "";
  const hashHex = parts[5] ?? "";

  if (
    !Number.isFinite(N) ||
    N < 1024 ||
    !Number.isFinite(r) ||
    r < 1 ||
    !Number.isFinite(p) ||
    p < 1 ||
    !/^[0-9a-f]+$/i.test(saltHex) ||
    saltHex.length < 16 ||
    saltHex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(hashHex) ||
    hashHex.length < 32 ||
    hashHex.length % 2 !== 0
  ) {
    return false;
  }

  try {
    const saltBuf = Buffer.from(saltHex, "hex");
    const expectedBuf = Buffer.from(hashHex, "hex");
    const derivedBuf = crypto.scryptSync(password, saltBuf, expectedBuf.length, {
      N,
      r,
      p,
      maxmem: Math.max(64 * 1024 * 1024, 128 * N * r * 2),
    });
    if (derivedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function shouldUseSecureCookie(request: Request): boolean {
  const cfVisitor = request.headers.get("cf-visitor")?.trim();
  if (cfVisitor && cfVisitor.toLowerCase().includes('"https"')) return true;
  const proto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (proto === "https") return true;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}

function extractTrustedIp(headers: Headers): string {
  const cf = headers.get("cf-connecting-ip")?.split(",")[0]?.trim();
  if (cf) return cf;
  const vercel = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercel) return vercel;
  const real = headers.get("x-real-ip")?.split(",")[0]?.trim();
  if (real) return real;
  return "unknown";
}

function hashIp(ip: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(ip).digest("hex");
}

function computeIpBackoffMs(failedAttempts: number): number {
  if (failedAttempts < OWNER_IP_FAIL_THRESHOLD) return 0;
  return Math.min(
    OWNER_IP_LOCKOUT_MAX_MS,
    Math.round(
      OWNER_IP_LOCKOUT_BASE_MS *
        Math.pow(2, failedAttempts - OWNER_IP_FAIL_THRESHOLD),
    ),
  );
}

class D1OwnerAuthAdapter implements OwnerAuthPort {
  private readonly env: TanagePagesEnv;
  private initialized = false;

  constructor(env: TanagePagesEnv) {
    this.env = env;
  }

  private getPasswordHash(): string {
    return typeof this.env.OWNER_PASSWORD_HASH === "string"
      ? this.env.OWNER_PASSWORD_HASH.trim()
      : "";
  }

  private getSessionSecret(): string {
    const s =
      typeof this.env.SESSION_SECRET === "string"
        ? this.env.SESSION_SECRET.trim()
        : "";
    if (s) return s;
    return typeof this.env.BETTER_AUTH_SECRET === "string"
      ? this.env.BETTER_AUTH_SECRET.trim()
      : "";
  }

  private getSessionVersion(): number {
    const raw =
      typeof this.env.SESSION_VERSION === "string"
        ? this.env.SESSION_VERSION.trim()
        : "";
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  }

  private async ensureAuthTable(): Promise<void> {
    if (!this.env.DB || this.initialized) return;
    await this.env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS auth_ratelimit (
        bucket_key TEXT PRIMARY KEY NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        window_started_at_ms INTEGER NOT NULL,
        locked_until_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      )`,
    ).run();
    this.initialized = true;
  }

  private async getBucket(key: string): Promise<D1AuthRateLimitRow | null> {
    if (!this.env.DB) return null;
    await this.ensureAuthTable();
    return this.env.DB.prepare(
      `SELECT bucket_key, failed_attempts, window_started_at_ms, locked_until_ms, updated_at_ms
       FROM auth_ratelimit
       WHERE bucket_key = ?1
       LIMIT 1`,
    )
      .bind(key)
      .first<D1AuthRateLimitRow>();
  }

  private async upsertBucket(row: D1AuthRateLimitRow): Promise<void> {
    if (!this.env.DB) return;
    await this.ensureAuthTable();
    await this.env.DB.prepare(
      `INSERT INTO auth_ratelimit (bucket_key, failed_attempts, window_started_at_ms, locked_until_ms, updated_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(bucket_key) DO UPDATE SET
         failed_attempts = excluded.failed_attempts,
         window_started_at_ms = excluded.window_started_at_ms,
         locked_until_ms = excluded.locked_until_ms,
         updated_at_ms = excluded.updated_at_ms`,
    )
      .bind(
        row.bucket_key,
        row.failed_attempts,
        row.window_started_at_ms,
        row.locked_until_ms,
        row.updated_at_ms,
      )
      .run();
  }

  private async deleteBucket(key: string): Promise<void> {
    if (!this.env.DB) return;
    await this.ensureAuthTable();
    await this.env.DB.prepare(
      `DELETE FROM auth_ratelimit WHERE bucket_key = ?1`,
    )
      .bind(key)
      .run();
  }

  isConfigured(): boolean {
    return (
      this.getPasswordHash().startsWith("scrypt$") &&
      this.getSessionSecret().length >= 32
    );
  }

  checkSession(
    request: Request,
    nowMs = Date.now(),
  ): OwnerSessionCheckResult {
    const secret = this.getSessionSecret();
    if (secret.length < 32) {
      return { authenticated: false, payload: null, refreshed: false };
    }
    const token = parseCookie(request.headers.get("cookie"), OWNER_COOKIE_NAME);
    if (!token) {
      return { authenticated: false, payload: null, refreshed: false };
    }

    const nowSec = Math.floor(nowMs / 1000);
    const version = this.getSessionVersion();
    const payload = verifyOwnerToken(token, secret, version, nowSec);
    if (!payload) {
      return { authenticated: false, payload: null, refreshed: false };
    }

    if (payload.exp - nowSec < OWNER_SLIDING_REFRESH_THRESHOLD_SEC) {
      const refreshedPayload: OwnerSessionPayload = {
        sub: "owner",
        iat: nowSec,
        exp: nowSec + OWNER_SESSION_MAX_AGE_SEC,
        v: version,
      };
      const refreshedToken = createOwnerToken(refreshedPayload, secret);
      const secure = shouldUseSecureCookie(request) ? "; Secure" : "";
      return {
        authenticated: true,
        payload: refreshedPayload,
        refreshed: true,
        setCookieHeader: `${OWNER_COOKIE_NAME}=${refreshedToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${OWNER_SESSION_MAX_AGE_SEC}${secure}`,
      };
    }

    return { authenticated: true, payload, refreshed: false };
  }

  async loginWithPassword(
    request: Request,
    password: string,
    _remoteAddr?: string | null,
    nowMs = Date.now(),
  ): Promise<OwnerLoginOutcome> {
    const hash = this.getPasswordHash();
    const secret = this.getSessionSecret();
    if (!hash.startsWith("scrypt$") || secret.length < 32) {
      return {
        ok: false,
        status: 503,
        message:
          "OWNER_PASSWORD_HASH hoặc SESSION_SECRET chưa được cấu hình trên Cloudflare Pages.",
      };
    }

    const ipKey = hashIp(extractTrustedIp(request.headers), secret);
    const [globalBucket, ipBucket] = await Promise.all([
      this.getBucket(OWNER_GLOBAL_KEY),
      this.getBucket(ipKey),
    ]);

    if (globalBucket && globalBucket.locked_until_ms > nowMs) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((globalBucket.locked_until_ms - nowMs) / 1000),
      );
      return {
        ok: false,
        status: 429,
        retryAfterSec,
        rateLimitScope: "global",
        message: `Hệ thống đang tạm khóa đăng nhập. Vui lòng thử lại sau ${retryAfterSec} giây.`,
      };
    }

    if (ipBucket && ipBucket.locked_until_ms > nowMs) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((ipBucket.locked_until_ms - nowMs) / 1000),
      );
      return {
        ok: false,
        status: 429,
        retryAfterSec,
        rateLimitScope: "ip",
        message: `Thiết bị này nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau ${retryAfterSec} giây.`,
      };
    }

    // STRICT: NEVER trim password
    const valid = verifyScryptPassword(password, hash);
    if (!valid) {
      const ipExpired =
        !ipBucket ||
        (nowMs - ipBucket.window_started_at_ms >= OWNER_WINDOW_MS &&
          ipBucket.locked_until_ms <= nowMs &&
          ipBucket.failed_attempts < OWNER_IP_FAIL_THRESHOLD);
      const nextIpAttempts = ipExpired ? 1 : ipBucket.failed_attempts + 1;
      const ipBackoff = computeIpBackoffMs(nextIpAttempts);
      const nextIpLock = ipBackoff > 0 ? nowMs + ipBackoff : 0;

      const globalExpired =
        !globalBucket ||
        nowMs - globalBucket.window_started_at_ms >= OWNER_WINDOW_MS;
      const nextGlobalAttempts = globalExpired
        ? 1
        : globalBucket.failed_attempts + 1;
      const nextGlobalLock =
        nextGlobalAttempts >= OWNER_GLOBAL_FAIL_THRESHOLD
          ? nowMs + OWNER_GLOBAL_LOCKOUT_MS
          : 0;

      await Promise.all([
        this.upsertBucket({
          bucket_key: ipKey,
          failed_attempts: nextIpAttempts,
          window_started_at_ms: ipExpired
            ? nowMs
            : ipBucket.window_started_at_ms,
          locked_until_ms: nextIpLock,
          updated_at_ms: nowMs,
        }),
        this.upsertBucket({
          bucket_key: OWNER_GLOBAL_KEY,
          failed_attempts: nextGlobalAttempts,
          window_started_at_ms: globalExpired
            ? nowMs
            : globalBucket.window_started_at_ms,
          locked_until_ms: nextGlobalLock,
          updated_at_ms: nowMs,
        }),
      ]);

      if (nextGlobalLock > nowMs) {
        const retryAfterSec = Math.ceil((nextGlobalLock - nowMs) / 1000);
        return {
          ok: false,
          status: 429,
          retryAfterSec,
          rateLimitScope: "global",
          message: "Hệ thống tạm khóa 15 phút do có quá nhiều lần đăng nhập sai.",
        };
      }
      if (nextIpLock > nowMs) {
        const retryAfterSec = Math.ceil((nextIpLock - nowMs) / 1000);
        return {
          ok: false,
          status: 429,
          retryAfterSec,
          rateLimitScope: "ip",
          message: `Nhập sai mật khẩu quá giới hạn. Tạm khóa ${retryAfterSec} giây.`,
        };
      }

      return {
        ok: false,
        status: 401,
        message: "Mật khẩu không chính xác.",
      };
    }

    await this.deleteBucket(ipKey);
    const nowSec = Math.floor(nowMs / 1000);
    const session: OwnerSessionPayload = {
      sub: "owner",
      iat: nowSec,
      exp: nowSec + OWNER_SESSION_MAX_AGE_SEC,
      v: this.getSessionVersion(),
    };
    const token = createOwnerToken(session, secret);
    const secure = shouldUseSecureCookie(request) ? "; Secure" : "";

    return {
      ok: true,
      status: 200,
      session,
      setCookieHeader: `${OWNER_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${OWNER_SESSION_MAX_AGE_SEC}${secure}`,
    };
  }

  buildLogoutCookie(request: Request): string {
    const secure = shouldUseSecureCookie(request) ? "; Secure" : "";
    return `${OWNER_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
  }
}

/* ============================================================================
 * 3. Isolate-Scoped AI Router Cache (Preserves Round-Robin Key Rotation)
 * ========================================================================== */

let cachedRouterFingerprint = "";
let cachedRouter: MultiProviderAiRouter | null = null;

function toStringEnvMap(env: TanagePagesEnv): Record<string, string | undefined> {
  const keys = [
    "AI_PRIMARY_PROVIDER",
    "AI_PROVIDERS_JSON",
    "GEMINI_API_KEYS",
    "GEMINI_API_KEY",
    "GEMINI_MODEL",
    "GEMINI_BASE_URL",
    "OPENAI_API_KEYS",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_MODEL",
  ] as const;

  const out: Record<string, string | undefined> = {};
  for (const key of keys) {
    const val = env[key];
    if (typeof val === "string") {
      out[key] = val;
    }
  }
  return out;
}

function getOrCreateEdgeAiRouter(env: TanagePagesEnv): MultiProviderAiRouter {
  const stringEnv = toStringEnvMap(env);
  const fingerprint = toBase64Url(
    crypto
      .createHash("sha256")
      .update(JSON.stringify(stringEnv))
      .digest(),
  );
  if (cachedRouter && cachedRouterFingerprint === fingerprint) {
    return cachedRouter;
  }
  cachedRouter = new MultiProviderAiRouter({ env: stringEnv });
  cachedRouterFingerprint = fingerprint;
  return cachedRouter;
}

/* ============================================================================
 * 4. Cloudflare Pages `onRequest` Entrypoint
 * ========================================================================== */

export function createEdgeApiApp(env: TanagePagesEnv) {
  const ownerAuth = new D1OwnerAuthAdapter(env);
  const chatRateLimiter = new D1ChatRateLimiter(env.DB);
  const aiChatRouter = getOrCreateEdgeAiRouter(env);

  const edgeDeps = {
    ownerAuth,
    chatRateLimiter,
    aiChatRouter,
  } as unknown as ApiDeps;

  const app = new Hono<TanageAppEnv>();
  app.use("*", async (c, next) => {
    const requestId = globalThis.crypto.randomUUID();
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    await next();
  });

  app.route("/api/auth", createOwnerAuthRoutes(edgeDeps));
  app.route(
    "/api/chat",
    createChatRoutes(edgeDeps, {
      requireAuth: env.CHAT_REQUIRE_AUTH === "true",
    }),
  );

  app.notFound((c) =>
    c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: `Không tìm thấy đường dẫn API: ${c.req.path}`,
          requestId: c.get("requestId"),
        },
      },
      404,
    ),
  );

  return app;
}

export async function onRequest(
  context: PagesEventContext,
): Promise<Response> {
  const app = createEdgeApiApp(context.env);
  return app.fetch(context.request);
}
