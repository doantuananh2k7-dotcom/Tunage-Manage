import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { authRatelimit } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  OwnerAuthPort,
  OwnerLoginOutcome,
  OwnerSessionCheckResult,
  OwnerSessionPayload,
} from "../ports";

/* ============================================================================
 * Cloud Owner Auth Adapter (Node.js / PostgreSQL / PGlite)
 *
 * SECURITY INVARIANTS:
 * 1. `OWNER_PASSWORD_HASH`: `scrypt$16384$8$1$<saltHex>$<hashHex>` verified via
 *    `crypto.scryptSync` + `crypto.timingSafeEqual` (NEVER calls `.trim()`).
 * 2. HMAC-SHA256 HttpOnly cookie: `base64url(payload).sig` with `{ sub:'owner', iat, exp, v }`,
 *    `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000[; Secure]`.
 *    Auto-enables `Secure` on HTTPS / `cf-visitor` / `x-forwarded-proto: https`,
 *    disables on `http://localhost`.
 *    Sliding Refresh (< 15 days left) + Instant Revocation via `SESSION_VERSION`.
 * 3. Trusted IP extraction priority:
 *      `cf-connecting-ip` -> `x-vercel-forwarded-for` -> `x-real-ip` -> socket remoteAddr
 *    STRICTLY NEVER trusts `x-forwarded-for`!
 *    IP is hashed via `HMAC-SHA256(ip, SESSION_SECRET)` before DB storage.
 * 4. Dual Rate-Limit in `auth_ratelimit`:
 *    - Per-IP exponential backoff starting at attempt #5: 30s -> 60s -> 120s -> ... max 15m
 *    - Global `__global__` 15-minute lockout when total failures >= 15 in 15-min window.
 * ========================================================================== */

export const OWNER_COOKIE_NAME = "tanage_session" as const;
export const OWNER_SESSION_MAX_AGE_SEC = 2_592_000 as const; // 30 days
export const OWNER_SLIDING_REFRESH_THRESHOLD_SEC = 15 * 24 * 60 * 60; // 15 days

export const OWNER_GLOBAL_RATE_LIMIT_KEY = "__global__" as const;
export const OWNER_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const OWNER_IP_FAIL_THRESHOLD = 5 as const;
export const OWNER_IP_LOCKOUT_BASE_MS = 30_000 as const; // 30s
export const OWNER_IP_LOCKOUT_MAX_MS = 15 * 60 * 1000; // 15 minutes
export const OWNER_GLOBAL_FAIL_THRESHOLD = 15 as const;
export const OWNER_GLOBAL_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

export const SCRYPT_N = 16384 as const;
export const SCRYPT_R = 8 as const;
export const SCRYPT_P = 1 as const;
export const SCRYPT_KEY_LEN = 64 as const;

export interface AuthRateLimitRow {
  readonly bucketKey: string;
  readonly failedAttempts: number;
  readonly windowStartedAtMs: number;
  readonly lockedUntilMs: number;
  readonly updatedAtMs: number;
}

export interface AuthRateLimitStore {
  init(): Promise<void>;
  getBucket(bucketKey: string): Promise<AuthRateLimitRow | null>;
  upsertBucket(row: AuthRateLimitRow): Promise<void>;
  deleteBucket(bucketKey: string): Promise<void>;
}

/* ============================================================================
 * 1. Scrypt Password Hash & Verification (`scrypt$16384$8$1$<saltHex>$<hashHex>`)
 * ========================================================================== */

export function hashOwnerPasswordScrypt(password: string): string {
  // NEVER call `.trim()` on password
  const saltBuf = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, saltBuf, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltBuf.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyOwnerPasswordScrypt(
  password: string,
  storedHash: string,
): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }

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
    // NEVER call `.trim()` on password
    const derivedBuf = crypto.scryptSync(password, saltBuf, expectedBuf.length, {
      N,
      r,
      p,
      maxmem: Math.max(64 * 1024 * 1024, 128 * N * r * 2),
    });

    if (derivedBuf.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

/* ============================================================================
 * 2. HMAC-SHA256 Session Cookie (`base64url(payload).sig`) & Secure Flag
 * ========================================================================== */

function signPayloadB64(payloadB64: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest("base64url");
}

export function createOwnerSessionToken(
  payload: OwnerSessionPayload,
  sessionSecret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = signPayloadB64(payloadB64, sessionSecret);
  return `${payloadB64}.${sig}`;
}

export function verifyOwnerSessionToken(
  token: string,
  sessionSecret: string,
  expectedVersion: number,
  nowSec = Math.floor(Date.now() / 1000),
): OwnerSessionPayload | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || token.indexOf(".", dotIdx + 1) !== -1) {
    return null;
  }

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = signPayloadB64(payloadB64, sessionSecret);
  const sigBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const rawJson = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed = JSON.parse(rawJson) as Partial<OwnerSessionPayload>;
    if (
      parsed.sub !== "owner" ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      typeof parsed.v !== "number"
    ) {
      return null;
    }

    if (parsed.v !== expectedVersion) {
      return null;
    }

    if (parsed.exp <= nowSec) {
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

export function parseCookieValue(
  cookieHeader: string | null,
  cookieName: string,
): string | null {
  if (!cookieHeader) return null;
  for (const segment of cookieHeader.split(";")) {
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = segment.slice(0, eqIdx).trim();
    if (name === cookieName) {
      return segment.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

/**
 * Auto-enables `; Secure` on HTTPS requests, Cloudflare (`cf-visitor`),
 * or reverse-proxy HTTPS (`x-forwarded-proto: https`); disables on `http://localhost`.
 */
export function shouldUseSecureCookie(request: Request): boolean {
  const cfVisitor = request.headers.get("cf-visitor")?.trim();
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor) as { readonly scheme?: unknown };
      if (
        typeof parsed.scheme === "string" &&
        parsed.scheme.toLowerCase() === "https"
      ) {
        return true;
      }
    } catch {
      if (cfVisitor.toLowerCase().includes('"https"')) {
        return true;
      }
    }
  }

  const xForwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (xForwardedProto === "https") {
    return true;
  }

  try {
    const parsedUrl = new URL(request.url);
    if (parsedUrl.protocol === "https:") {
      return true;
    }
    if (
      parsedUrl.protocol === "http:" &&
      (parsedUrl.hostname === "localhost" ||
        parsedUrl.hostname === "127.0.0.1" ||
        parsedUrl.hostname === "::1")
    ) {
      return false;
    }
  } catch {
    // Ignore malformed URL
  }

  return false;
}

export function buildOwnerSessionCookieHeader(
  token: string,
  isSecure: boolean,
  cookieName: string = OWNER_COOKIE_NAME,
  maxAgeSec: number = OWNER_SESSION_MAX_AGE_SEC,
): string {
  return `${cookieName}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isSecure ? "; Secure" : ""}`;
}

export function buildOwnerLogoutCookieHeader(
  isSecure: boolean,
  cookieName: string = OWNER_COOKIE_NAME,
): string {
  return `${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isSecure ? "; Secure" : ""}`;
}

/* ============================================================================
 * 3. Trusted Client IP Extraction & HMAC-SHA256 Hashing
 *    Priority: `cf-connecting-ip` -> `x-vercel-forwarded-for` -> `x-real-ip`
 *    STRICTLY NEVER trusts `x-forwarded-for`!
 * ========================================================================== */

function firstNonEmptyIp(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim() ?? "";
  return first.length > 0 ? first : null;
}

export function extractTrustedClientIp(
  headers: Headers,
  remoteAddr?: string | null,
): string {
  const cfIp = firstNonEmptyIp(headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;

  const vercelIp = firstNonEmptyIp(headers.get("x-vercel-forwarded-for"));
  if (vercelIp) return vercelIp;

  const realIp = firstNonEmptyIp(headers.get("x-real-ip"));
  if (realIp) return realIp;

  const socketIp = firstNonEmptyIp(remoteAddr ?? null);
  if (socketIp) return socketIp;

  return "unknown";
}

export function hashTrustedClientIp(ip: string, sessionSecret: string): string {
  return crypto.createHmac("sha256", sessionSecret).update(ip).digest("hex");
}

export function computeOwnerIpBackoffMs(failedAttempts: number): number {
  if (failedAttempts < OWNER_IP_FAIL_THRESHOLD) return 0;
  const exponent = failedAttempts - OWNER_IP_FAIL_THRESHOLD;
  return Math.min(
    OWNER_IP_LOCKOUT_MAX_MS,
    Math.round(OWNER_IP_LOCKOUT_BASE_MS * Math.pow(2, exponent)),
  );
}

/* ============================================================================
 * 4. Dual Rate-Limit Persistence Stores (`PgAuthRateLimitStore` & `InMemory`)
 * ========================================================================== */

export class PgAuthRateLimitStore implements AuthRateLimitStore {
  private readonly db: TanagePgDatabase;

  constructor(options: { readonly db: TanagePgDatabase }) {
    this.db = options.db;
  }

  async init(): Promise<void> {
    await this.db.execute(sql`
      CREATE TABLE IF NOT EXISTS "auth_ratelimit" (
        "bucket_key" text PRIMARY KEY NOT NULL,
        "failed_attempts" integer DEFAULT 0 NOT NULL,
        "window_started_at_ms" bigint NOT NULL,
        "locked_until_ms" bigint DEFAULT 0 NOT NULL,
        "updated_at_ms" bigint NOT NULL
      )
    `);
  }

  async getBucket(bucketKey: string): Promise<AuthRateLimitRow | null> {
    const rows = await this.db
      .select()
      .from(authRatelimit)
      .where(eq(authRatelimit.bucketKey, bucketKey))
      .limit(1);

    const row = rows[0];
    if (!row) return null;
    return {
      bucketKey: row.bucketKey,
      failedAttempts: row.failedAttempts,
      windowStartedAtMs: row.windowStartedAtMs,
      lockedUntilMs: row.lockedUntilMs,
      updatedAtMs: row.updatedAtMs,
    };
  }

  async upsertBucket(row: AuthRateLimitRow): Promise<void> {
    await this.db
      .insert(authRatelimit)
      .values({
        bucketKey: row.bucketKey,
        failedAttempts: row.failedAttempts,
        windowStartedAtMs: row.windowStartedAtMs,
        lockedUntilMs: row.lockedUntilMs,
        updatedAtMs: row.updatedAtMs,
      })
      .onConflictDoUpdate({
        target: authRatelimit.bucketKey,
        set: {
          failedAttempts: row.failedAttempts,
          windowStartedAtMs: row.windowStartedAtMs,
          lockedUntilMs: row.lockedUntilMs,
          updatedAtMs: row.updatedAtMs,
        },
      });
  }

  async deleteBucket(bucketKey: string): Promise<void> {
    await this.db
      .delete(authRatelimit)
      .where(eq(authRatelimit.bucketKey, bucketKey));
  }
}

export class InMemoryAuthRateLimitStore implements AuthRateLimitStore {
  private readonly buckets = new Map<string, AuthRateLimitRow>();

  async init(): Promise<void> {
    // No-op
  }

  async getBucket(bucketKey: string): Promise<AuthRateLimitRow | null> {
    return this.buckets.get(bucketKey) ?? null;
  }

  async upsertBucket(row: AuthRateLimitRow): Promise<void> {
    this.buckets.set(row.bucketKey, row);
  }

  async deleteBucket(bucketKey: string): Promise<void> {
    this.buckets.delete(bucketKey);
  }

  clear(): void {
    this.buckets.clear();
  }
}

/* ============================================================================
 * 5. OwnerAuthAdapter Implementation (`OwnerAuthPort`)
 * ========================================================================== */

export interface OwnerAuthAdapterOptions {
  readonly rateLimitStore: AuthRateLimitStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly getEnv?: () => Readonly<Record<string, string | undefined>>;
  readonly cookieName?: string;
  readonly now?: () => number;
}

export class OwnerAuthAdapter implements OwnerAuthPort {
  private readonly store: AuthRateLimitStore;
  private readonly getEnvFn: () => Readonly<Record<string, string | undefined>>;
  private readonly cookieName: string;
  private readonly nowFn: () => number;

  constructor(options: OwnerAuthAdapterOptions) {
    this.store = options.rateLimitStore;
    this.getEnvFn =
      options.getEnv ?? (() => options.env ?? process.env);
    this.cookieName = options.cookieName ?? OWNER_COOKIE_NAME;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private getOwnerPasswordHash(): string {
    return this.getEnvFn().OWNER_PASSWORD_HASH?.trim() ?? "";
  }

  private getSessionSecret(): string {
    const env = this.getEnvFn();
    return (
      env.SESSION_SECRET?.trim() ||
      env.BETTER_AUTH_SECRET?.trim() ||
      ""
    );
  }

  private getSessionVersion(): number {
    const raw = this.getEnvFn().SESSION_VERSION?.trim();
    if (!raw) return 1;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  }

  isConfigured(): boolean {
    return (
      this.getOwnerPasswordHash().startsWith("scrypt$") &&
      this.getSessionSecret().length >= 32
    );
  }

  checkSession(
    request: Request,
    nowMs = this.nowFn(),
  ): OwnerSessionCheckResult {
    const secret = this.getSessionSecret();
    if (secret.length < 32) {
      return { authenticated: false, payload: null, refreshed: false };
    }

    const token = parseCookieValue(
      request.headers.get("cookie"),
      this.cookieName,
    );
    if (!token) {
      return { authenticated: false, payload: null, refreshed: false };
    }

    const nowSec = Math.floor(nowMs / 1000);
    const currentVersion = this.getSessionVersion();
    const payload = verifyOwnerSessionToken(
      token,
      secret,
      currentVersion,
      nowSec,
    );
    if (!payload) {
      return { authenticated: false, payload: null, refreshed: false };
    }

    const remainingSec = payload.exp - nowSec;
    if (remainingSec < OWNER_SLIDING_REFRESH_THRESHOLD_SEC) {
      const refreshedPayload: OwnerSessionPayload = {
        sub: "owner",
        iat: nowSec,
        exp: nowSec + OWNER_SESSION_MAX_AGE_SEC,
        v: currentVersion,
      };
      const refreshedToken = createOwnerSessionToken(refreshedPayload, secret);
      const isSecure = shouldUseSecureCookie(request);
      return {
        authenticated: true,
        payload: refreshedPayload,
        refreshed: true,
        setCookieHeader: buildOwnerSessionCookieHeader(
          refreshedToken,
          isSecure,
          this.cookieName,
        ),
      };
    }

    return {
      authenticated: true,
      payload,
      refreshed: false,
    };
  }

  async loginWithPassword(
    request: Request,
    password: string,
    remoteAddr?: string | null,
    nowMs = this.nowFn(),
  ): Promise<OwnerLoginOutcome> {
    const ownerHash = this.getOwnerPasswordHash();
    const secret = this.getSessionSecret();

    if (!ownerHash.startsWith("scrypt$") || secret.length < 32) {
      return {
        ok: false,
        status: 503,
        message:
          "OWNER_PASSWORD_HASH hoặc SESSION_SECRET chưa được cấu hình trên máy chủ.",
      };
    }

    const trustedIp = extractTrustedClientIp(request.headers, remoteAddr);
    const ipBucketKey = hashTrustedClientIp(trustedIp, secret);

    // 1. Check Global `__global__` lock FIRST, then Per-IP lock
    const [globalBucket, ipBucket] = await Promise.all([
      this.store.getBucket(OWNER_GLOBAL_RATE_LIMIT_KEY),
      this.store.getBucket(ipBucketKey),
    ]);

    if (globalBucket && globalBucket.lockedUntilMs > nowMs) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((globalBucket.lockedUntilMs - nowMs) / 1000),
      );
      return {
        ok: false,
        status: 429,
        retryAfterSec,
        rateLimitScope: "global",
        message: `Hệ thống đang tạm khóa đăng nhập do quá nhiều lần thử sai. Thử lại sau ${retryAfterSec} giây.`,
      };
    }

    if (ipBucket && ipBucket.lockedUntilMs > nowMs) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((ipBucket.lockedUntilMs - nowMs) / 1000),
      );
      return {
        ok: false,
        status: 429,
        retryAfterSec,
        rateLimitScope: "ip",
        message: `Thiết bị này đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau ${retryAfterSec} giây.`,
      };
    }

    // 2. Verify Scrypt password with timingSafeEqual (NO `.trim()`)
    const passwordOk = verifyOwnerPasswordScrypt(password, ownerHash);
    if (!passwordOk) {
      const { retryAfterSec, scope } = await this.recordFailedAttempt(
        ipBucketKey,
        ipBucket,
        globalBucket,
        nowMs,
      );

      if (retryAfterSec > 0) {
        return {
          ok: false,
          status: 429,
          retryAfterSec,
          rateLimitScope: scope,
          message:
            scope === "global"
              ? `Hệ thống tạm khóa 15 phút do có quá nhiều lần đăng nhập sai.`
              : `Nhập sai mật khẩu quá giới hạn. Tạm khóa ${retryAfterSec} giây.`,
        };
      }

      return {
        ok: false,
        status: 401,
        message: "Mật khẩu không chính xác.",
      };
    }

    // 3. Successful login -> reset per-IP failure bucket & issue HttpOnly HMAC cookie
    await this.store.deleteBucket(ipBucketKey);

    const nowSec = Math.floor(nowMs / 1000);
    const session: OwnerSessionPayload = {
      sub: "owner",
      iat: nowSec,
      exp: nowSec + OWNER_SESSION_MAX_AGE_SEC,
      v: this.getSessionVersion(),
    };

    const token = createOwnerSessionToken(session, secret);
    const isSecure = shouldUseSecureCookie(request);

    return {
      ok: true,
      status: 200,
      session,
      setCookieHeader: buildOwnerSessionCookieHeader(
        token,
        isSecure,
        this.cookieName,
      ),
    };
  }

  buildLogoutCookie(request: Request): string {
    const isSecure = shouldUseSecureCookie(request);
    return buildOwnerLogoutCookieHeader(isSecure, this.cookieName);
  }

  private async recordFailedAttempt(
    ipBucketKey: string,
    existingIp: AuthRateLimitRow | null,
    existingGlobal: AuthRateLimitRow | null,
    nowMs: number,
  ): Promise<{ readonly retryAfterSec: number; readonly scope?: "ip" | "global" }> {
    // Update Per-IP bucket (reset window if previous window expired > 15m ago AND not locked)
    const ipWindowExpired =
      !existingIp ||
      (nowMs - existingIp.windowStartedAtMs >= OWNER_RATE_LIMIT_WINDOW_MS &&
        existingIp.lockedUntilMs <= nowMs &&
        existingIp.failedAttempts < OWNER_IP_FAIL_THRESHOLD);

    const nextIpAttempts = ipWindowExpired ? 1 : existingIp.failedAttempts + 1;
    const ipWindowStart = ipWindowExpired
      ? nowMs
      : existingIp.windowStartedAtMs;
    const ipBackoffMs = computeOwnerIpBackoffMs(nextIpAttempts);
    const nextIpLockedUntil = ipBackoffMs > 0 ? nowMs + ipBackoffMs : 0;

    // Update Global `__global__` bucket (15-minute window, locks 15m at >= 15 failures)
    const globalWindowExpired =
      !existingGlobal ||
      nowMs - existingGlobal.windowStartedAtMs >= OWNER_RATE_LIMIT_WINDOW_MS;

    const nextGlobalAttempts = globalWindowExpired
      ? 1
      : existingGlobal.failedAttempts + 1;
    const globalWindowStart = globalWindowExpired
      ? nowMs
      : existingGlobal.windowStartedAtMs;
    const nextGlobalLockedUntil =
      nextGlobalAttempts >= OWNER_GLOBAL_FAIL_THRESHOLD
        ? nowMs + OWNER_GLOBAL_LOCKOUT_MS
        : 0;

    await Promise.all([
      this.store.upsertBucket({
        bucketKey: ipBucketKey,
        failedAttempts: nextIpAttempts,
        windowStartedAtMs: ipWindowStart,
        lockedUntilMs: nextIpLockedUntil,
        updatedAtMs: nowMs,
      }),
      this.store.upsertBucket({
        bucketKey: OWNER_GLOBAL_RATE_LIMIT_KEY,
        failedAttempts: nextGlobalAttempts,
        windowStartedAtMs: globalWindowStart,
        lockedUntilMs: nextGlobalLockedUntil,
        updatedAtMs: nowMs,
      }),
    ]);

    if (nextGlobalLockedUntil > nowMs) {
      return {
        retryAfterSec: Math.ceil((nextGlobalLockedUntil - nowMs) / 1000),
        scope: "global",
      };
    }
    if (nextIpLockedUntil > nowMs) {
      return {
        retryAfterSec: Math.ceil((nextIpLockedUntil - nowMs) / 1000),
        scope: "ip",
      };
    }

    return { retryAfterSec: 0 };
  }
}
