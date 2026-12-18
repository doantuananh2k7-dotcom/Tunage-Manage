import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { passkey as passkeyPlugin } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import { eq, lte } from "drizzle-orm";
import {
  AccountRoleSchema,
  NormalizedEmailSchema,
} from "../../shared/contracts";
import type {
  AccountRole,
  AuthUserSummary,
  WebAuthnClientInfo,
  WebAuthnHintMode,
} from "../../shared/contracts";
import { authSchema, passkey, session, user } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  AllowlistStorePort,
  AuthGatewayPort,
  AuthSessionSnapshot,
  OtpDeliveryHook,
  PushSubscriptionStorePort,
  RateLimitDecision,
  RevokeUserSessionsResult,
} from "../ports";

const DEV_FALLBACK_SECRET =
  "tanage-dev-only-better-auth-secret-please-override-in-env-32chars";
const INVITE_GRANT_COOKIE_NAME = "tanage_invite_grant";
const INVITE_GRANT_TTL_SEC = 600; // 10 minutes
const OTP_RATE_LIMIT_MAX = 5;
const OTP_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

const DEFAULT_DEV_TRUSTED_ORIGINS = [
  "http://localhost:5173",
  "https://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:8787",
] as const;

const BLOCKED_AUTH_PATHS = new Set<string>([
  "/sign-up/email",
  "/sign-in/email",
  "/email-otp/request-email-change",
  "/email-otp/change-email",
  "/change-email",
]);

const ALLOWLIST_GATED_OTP_PATHS = new Set<string>([
  "/email-otp/send-verification-otp",
  "/sign-in/email-otp",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
]);

export interface ResolvedWebAuthnConfig {
  readonly baseUrl: string;
  readonly appOrigin: string;
  readonly rpId: string;
  readonly origins: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly useSecureCookies: boolean;
  readonly trustPrivateProxy: boolean;
}

export interface BetterAuthAdapterOptions {
  readonly db: TanagePgDatabase;
  readonly allowlistStore: AllowlistStorePort;
  readonly pushStore?: PushSubscriptionStorePort;
  readonly secret?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly otpDeliveryHook?: OtpDeliveryHook;
}

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

interface PgUserRow {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: string;
}

interface InviteGrantPayload {
  readonly email: string;
  readonly exp: number;
}

function isIpv4Address(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  return parts.every((segment) => {
    if (!/^\d{1,3}$/.test(segment)) return false;
    const value = Number.parseInt(segment, 10);
    return value >= 0 && value <= 255;
  });
}

function isRawIpHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (clean.length === 0) return false;
  if (isIpv4Address(clean)) return true;
  return clean.includes(":");
}

function stripIpv4MappedPrefix(addr: string): string {
  const lower = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
}

function isLoopbackAddr(remoteAddr?: string | null): boolean {
  if (!remoteAddr) return false;
  const clean = stripIpv4MappedPrefix(remoteAddr);
  return (
    clean === "127.0.0.1" ||
    clean.startsWith("127.") ||
    clean === "::1" ||
    clean === "localhost"
  );
}

function isPrivateNetworkAddr(remoteAddr?: string | null): boolean {
  if (!remoteAddr) return false;
  const clean = stripIpv4MappedPrefix(remoteAddr);
  if (isLoopbackAddr(clean)) return true;

  if (isIpv4Address(clean)) {
    const parts = clean.split(".").map((p) => Number.parseInt(p, 10));
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (Docker bridge)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (LAN)
    return false;
  }

  // IPv6 Unique Local (fc00::/7) & Link-Local (fe80::/10)
  return (
    clean.startsWith("fc") ||
    clean.startsWith("fd") ||
    clean.startsWith("fe8") ||
    clean.startsWith("fe9") ||
    clean.startsWith("fea") ||
    clean.startsWith("feb")
  );
}

function normalizeOriginString(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveWebAuthnConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedWebAuthnConfig {
  const rawBaseUrl = env.BETTER_AUTH_URL?.trim() || "http://localhost:5173";
  const normalizedBaseUrl =
    normalizeOriginString(rawBaseUrl) ?? "http://localhost:5173";
  const normalizedAppOrigin =
    normalizeOriginString(env.APP_ORIGIN?.trim() || "") ?? normalizedBaseUrl;
  const baseUrlParsed = new URL(normalizedBaseUrl);

  const originSet = new Set<string>(DEFAULT_DEV_TRUSTED_ORIGINS);
  originSet.add(normalizedBaseUrl);
  originSet.add(normalizedAppOrigin);

  const rawTrusted = env.TANAGE_TRUSTED_ORIGINS ?? "";
  for (const token of rawTrusted.split(/[\s,;]+/)) {
    if (!token) continue;
    const normalized = normalizeOriginString(token);
    if (normalized) {
      originSet.add(normalized);
    }
  }

  const origins = [...originSet];
  const hostSet = new Set<string>();
  for (const origin of origins) {
    const parsed = new URL(origin);
    hostSet.add(parsed.host);
  }

  const explicitRpId = env.TANAGE_RP_ID?.trim().toLowerCase();
  const fallbackRpId = isRawIpHostname(baseUrlParsed.hostname)
    ? "localhost"
    : baseUrlParsed.hostname.toLowerCase();
  const rpId =
    explicitRpId && explicitRpId.length > 0 ? explicitRpId : fallbackRpId;

  const isProd = env.NODE_ENV === "production";
  const useSecureCookies = isProd && normalizedBaseUrl.startsWith("https://");
  const trustPrivateProxy =
    env.TRUST_PRIVATE_PROXY?.trim().toLowerCase() === "true";

  return {
    baseUrl: normalizedBaseUrl,
    appOrigin: normalizedAppOrigin,
    rpId,
    origins,
    allowedHosts: [...hostSet],
    useSecureCookies,
    trustPrivateProxy,
  };
}

function resolveAuthSecret(
  explicitSecret: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const candidate = explicitSecret?.trim() || env.BETTER_AUTH_SECRET?.trim();
  if (candidate && candidate.length >= 32) {
    return candidate;
  }

  if (env.NODE_ENV === "production") {
    throw new Error(
      "[tanage-auth] BETTER_AUTH_SECRET phải được cấu hình tối thiểu 32 ký tự ở môi trường production.",
    );
  }

  console.warn(
    "[tanage-auth] BETTER_AUTH_SECRET chưa được cấu hình (>= 32 ký tự). Đang dùng khóa DEV dự phòng — hãy đặt BETTER_AUTH_SECRET trong tệp .env trước khi triển khai thật.",
  );
  return DEV_FALLBACK_SECRET;
}

function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key.length > 0) {
      map.set(key, val);
    }
  }
  return map;
}

function parseFirstForwardedToken(value: string | null): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

function toEpochMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function printDevEmeraldOtpBanner(params: {
  email: string;
  otp: string;
  displayName: string;
  role: AccountRole;
  type: string;
}): void {
  const green = "\x1b[32m";
  const lime = "\x1b[92m";
  const bold = "\x1b[1m";
  const dim = "\x1b[2m";
  const reset = "\x1b[0m";

  const lines = [
    `${green}╔══════════════════════════════════════════════════════════╗${reset}`,
    `${green}║${reset}  ${bold}${lime}TANAGE PERSONAL OS — MÃ OTP XÁC THỰC ĐĂNG NHẬP${reset}         ${green}║${reset}`,
    `${green}╠══════════════════════════════════════════════════════════╣${reset}`,
    `${green}║${reset}  Tài khoản : ${bold}${params.displayName}${reset} (${params.role})`,
    `${green}║${reset}  Email     : ${params.email}`,
    `${green}║${reset}  Mục đích  : ${params.type}`,
    `${green}║${reset}  Mã OTP    : ${bold}${lime}${params.otp}${reset}  ${dim}(hết hạn sau 5 phút)${reset}`,
    `${green}╚══════════════════════════════════════════════════════════╝${reset}`,
  ];
  console.log(`\n${lines.join("\n")}\n`);
}

function appendSecureFlagToSetCookies(response: Response): Response {
  const headers = new Headers(response.headers);
  const getSetCookie = (
    headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;

  const setCookies =
    typeof getSetCookie === "function"
      ? getSetCookie.call(headers)
      : headers.has("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];

  if (setCookies.length === 0) return response;

  headers.delete("set-cookie");
  for (const cookie of setCookies) {
    const hasSecure = /(?:^|;\s*)secure(?:\s*;|$)/i.test(cookie);
    headers.append("set-cookie", hasSecure ? cookie : `${cookie}; Secure`);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

class InMemoryOtpRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();

  consume(scope: string, clientIp: string, email: string): RateLimitDecision {
    const nowMs = Date.now();
    this.pruneIfNeeded(nowMs);

    const key = `${scope}::${clientIp.trim().toLowerCase() || "unknown"}::${email.trim().toLowerCase()}`;
    const existing = this.buckets.get(key);

    if (!existing || existing.resetAtMs <= nowMs) {
      const next: RateLimitBucket = {
        count: 1,
        resetAtMs: nowMs + OTP_RATE_LIMIT_WINDOW_MS,
      };
      this.buckets.set(key, next);
      return {
        allowed: true,
        remaining: Math.max(0, OTP_RATE_LIMIT_MAX - 1),
        retryAfterSec: 0,
      };
    }

    if (existing.count >= OTP_RATE_LIMIT_MAX) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.resetAtMs - nowMs) / 1000),
      );
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, OTP_RATE_LIMIT_MAX - existing.count),
      retryAfterSec: 0,
    };
  }

  private pruneIfNeeded(nowMs: number): void {
    if (this.buckets.size < 256) return;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAtMs <= nowMs) {
        this.buckets.delete(key);
      }
    }
  }
}

/**
 * Layer 7 PostgreSQL + Drizzle Better Auth Adapter (`AuthGatewayPort`):
 * - Uses `drizzleAdapter(db, { provider: "pg", schema: authSchema })` (ZERO `node:sqlite`, ZERO `getMigrations`)
 * - Passwordless Discoverable Passkeys (`@better-auth/passkey`, `credentialID` -> `credential_id`) + Email OTP
 * - Loopback + Docker private-bridge proxy (`TRUST_PRIVATE_PROXY=true`) origin normalization
 * - Defense-in-depth Allowlist & Invite Grant enforcement across `hooks.before` and `databaseHooks`
 * - Instant PostgreSQL session & passkey revocation via Drizzle Query Builder
 */
export class BetterAuthAdapter implements AuthGatewayPort {
  private readonly db: TanagePgDatabase;
  private readonly allowlistStore: AllowlistStorePort;
  private readonly pushStore?: PushSubscriptionStorePort;
  private readonly secret: string;
  private readonly webauthnConfig: ResolvedWebAuthnConfig;
  private readonly trustedOriginSet: ReadonlySet<string>;
  private readonly rateLimiter = new InMemoryOtpRateLimiter();
  private readonly requestIpStorage = new AsyncLocalStorage<string>();
  private readonly otpDeliveryHook?: OtpDeliveryHook;

  private readonly auth: ReturnType<typeof this.createBetterAuthInstance>;
  private initialized = false;

  constructor(options: BetterAuthAdapterOptions) {
    const env = options.env ?? process.env;
    this.db = options.db;
    this.allowlistStore = options.allowlistStore;
    this.pushStore = options.pushStore;
    this.otpDeliveryHook = options.otpDeliveryHook;
    this.webauthnConfig = resolveWebAuthnConfig(env);
    this.trustedOriginSet = new Set<string>(this.webauthnConfig.origins);
    this.secret = resolveAuthSecret(options.secret, env);

    this.auth = this.createBetterAuthInstance();
  }

  getSecret(): string {
    return this.secret;
  }

  getWebAuthnConfig(): ResolvedWebAuthnConfig {
    return this.webauthnConfig;
  }

  getTrustedOrigins(): readonly string[] {
    return [...this.webauthnConfig.origins];
  }

  isLoopbackAddress(remoteAddr?: string | null): boolean {
    if (this.webauthnConfig.trustPrivateProxy) {
      return isPrivateNetworkAddr(remoteAddr);
    }
    return isLoopbackAddr(remoteAddr);
  }

  resolveTrustedPublicOrigin(
    rawReq: Request,
    connRemoteAddr?: string | null,
  ): string {
    const originHeader = rawReq.headers.get("origin");
    if (originHeader) {
      const normalized = normalizeOriginString(originHeader);
      if (normalized && this.trustedOriginSet.has(normalized)) {
        return normalized;
      }
    }

    if (this.isLoopbackAddress(connRemoteAddr)) {
      const xfwdProto = parseFirstForwardedToken(
        rawReq.headers.get("x-forwarded-proto"),
      )?.toLowerCase();
      const xfwdHost = parseFirstForwardedToken(
        rawReq.headers.get("x-forwarded-host"),
      );
      if ((xfwdProto === "http" || xfwdProto === "https") && xfwdHost) {
        const candidate = normalizeOriginString(`${xfwdProto}://${xfwdHost}`);
        if (candidate && this.trustedOriginSet.has(candidate)) {
          return candidate;
        }
      }
    }

    const refererHeader = rawReq.headers.get("referer");
    if (refererHeader) {
      const normalized = normalizeOriginString(refererHeader);
      if (normalized && this.trustedOriginSet.has(normalized)) {
        return normalized;
      }
    }

    try {
      const reqUrl = new URL(rawReq.url);
      const reqOrigin = normalizeOriginString(reqUrl.origin);
      if (reqOrigin && this.trustedOriginSet.has(reqOrigin)) {
        return reqOrigin;
      }
      if (
        reqUrl.hostname === "localhost" ||
        reqUrl.hostname === "127.0.0.1"
      ) {
        return reqUrl.origin;
      }
    } catch {
      // Fall back to configured appOrigin
    }

    return this.webauthnConfig.appOrigin;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.allowlistStore.init();
  }

  async close(): Promise<void> {
    // Lifecycle managed centrally by `closeDatabase()`
  }

  consumeOtpRateLimit(clientIp: string, email: string): RateLimitDecision {
    return this.rateLimiter.consume("precheck", clientIp, email);
  }

  createInviteGrantCookie(email: string, isSecure: boolean): string {
    const normalizedEmail = this.allowlistStore.normalizeEmail(email);
    const payload: InviteGrantPayload = {
      email: normalizedEmail,
      exp: Date.now() + INVITE_GRANT_TTL_SEC * 1000,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const signature = this.signInviteGrantPayload(payloadB64);
    const token = `${payloadB64}.${signature}`;
    const securePart = isSecure ? "; Secure" : "";
    return `${INVITE_GRANT_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${INVITE_GRANT_TTL_SEC}${securePart}`;
  }

  verifyInviteGrantFromHeaders(headers: Headers, email: string): boolean {
    const normalizedEmail = this.allowlistStore.normalizeEmail(email);
    const cookies = parseCookieHeader(headers.get("cookie"));
    const token = cookies.get(INVITE_GRANT_COOKIE_NAME);
    if (!token) return false;

    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0 || dotIdx >= token.length - 1) return false;

    const payloadB64 = token.slice(0, dotIdx);
    const providedSig = token.slice(dotIdx + 1);
    const expectedSig = this.signInviteGrantPayload(payloadB64);

    const providedBuf = crypto
      .createHash("sha256")
      .update(providedSig, "utf8")
      .digest();
    const expectedBuf = crypto
      .createHash("sha256")
      .update(expectedSig, "utf8")
      .digest();

    if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return false;
    }

    try {
      const decoded = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      ) as Partial<InviteGrantPayload>;

      if (
        typeof decoded.email !== "string" ||
        typeof decoded.exp !== "number"
      ) {
        return false;
      }

      if (decoded.exp <= Date.now()) return false;
      return decoded.email === normalizedEmail;
    } catch {
      return false;
    }
  }

  getWebAuthnClientInfo(request?: Request): WebAuthnClientInfo {
    const hintMode = this.resolveWebAuthnHintMode(request);
    return {
      rpId: this.webauthnConfig.rpId,
      expectedOrigins: [...this.webauthnConfig.origins],
      hintMode,
    };
  }

  async handleAuthRequest(
    rawReq: Request,
    connRemoteAddr?: string | null,
  ): Promise<Response> {
    await this.init();

    const fromTrustedProxy = this.isLoopbackAddress(connRemoteAddr);
    const effectiveClientIp = this.resolveClientIp(rawReq, connRemoteAddr);

    let targetReq = rawReq;
    let needsHttpsCookieUpgrade = false;

    if (fromTrustedProxy) {
      const normalizedOrigin = this.resolveTrustedProxyFrontOrigin(rawReq);
      if (normalizedOrigin) {
        const rawUrl = new URL(rawReq.url);
        const frontUrl = new URL(normalizedOrigin);
        const rewrittenUrl = `${frontUrl.origin}${rawUrl.pathname}${rawUrl.search}`;

        const nextHeaders = new Headers(rawReq.headers);
        nextHeaders.set("host", frontUrl.host);

        const method = rawReq.method.toUpperCase();
        const hasBody = method !== "GET" && method !== "HEAD";
        const bodyBytes = hasBody ? await rawReq.arrayBuffer() : undefined;

        targetReq = new Request(rewrittenUrl, {
          method: rawReq.method,
          headers: nextHeaders,
          body: bodyBytes && bodyBytes.byteLength > 0 ? bodyBytes : undefined,
        });

        if (
          frontUrl.protocol === "https:" &&
          !this.webauthnConfig.useSecureCookies
        ) {
          needsHttpsCookieUpgrade = true;
        }
      }
    }

    // Server-Side Double-Lock Sign-Out Guard: remove device push subscription before cookie revocation
    if (this.pushStore && targetReq.method.toUpperCase() === "POST") {
      try {
        const pathname = new URL(targetReq.url).pathname.replace(/\/+$/, "");
        if (pathname.endsWith("/sign-out")) {
          const deviceId =
            targetReq.headers.get("x-tanage-device-id")?.trim() ?? "";
          if (deviceId.length >= 4) {
            const activeSession = await this.getSessionFromHeaders(
              targetReq.headers,
            );
            if (activeSession?.user.id) {
              await this.pushStore.deleteByUserAndDevice(
                activeSession.user.id,
                deviceId,
              );
            }
          }
        }
      } catch {
        // Never block sign-out on expired session cleanup
      }
    }

    const response = await this.requestIpStorage.run(effectiveClientIp, () =>
      this.auth.handler(targetReq),
    );

    if (needsHttpsCookieUpgrade) {
      return appendSecureFlagToSetCookies(response);
    }

    return response;
  }

  async getSessionFromHeaders(
    headers: Headers,
  ): Promise<AuthSessionSnapshot | null> {
    await this.init();

    const sessionResult = await this.auth.api.getSession({ headers });
    if (!sessionResult?.session || !sessionResult?.user) {
      return null;
    }

    const normalizedEmail = this.allowlistStore.normalizeEmail(
      sessionResult.user.email,
    );
    const seat = this.allowlistStore.getSeatByEmail(normalizedEmail);
    const rawRole = (sessionResult.user as { role?: unknown }).role;
    const roleParsed = AccountRoleSchema.safeParse(seat?.role ?? rawRole);
    const role: AccountRole = roleParsed.success ? roleParsed.data : "member";

    const userSummary: AuthUserSummary = {
      id: sessionResult.user.id,
      email: normalizedEmail,
      name:
        sessionResult.user.name?.trim() ||
        seat?.displayName ||
        normalizedEmail,
      role,
      createdAt: toEpochMs(sessionResult.user.createdAt),
    };

    return {
      sessionId: sessionResult.session.id,
      expiresAt: toEpochMs(sessionResult.session.expiresAt),
      user: userSummary,
    };
  }

  async revokeAllUserSessions(
    userId: string,
  ): Promise<RevokeUserSessionsResult> {
    await this.init();

    return this.db.transaction(async (tx) => {
      const deletedSessions = await tx
        .delete(session)
        .where(eq(session.userId, userId))
        .returning({ id: session.id });
      const deletedPasskeys = await tx
        .delete(passkey)
        .where(eq(passkey.userId, userId))
        .returning({ id: passkey.id });

      return {
        revokedSessionsCount: deletedSessions.length,
        revokedPasskeysCount: deletedPasskeys.length,
      };
    });
  }

  async purgeExpiredSessions(nowMs = Date.now()): Promise<number> {
    await this.init();

    const cutoffDate = new Date(Math.floor(nowMs));
    const deleted = await this.db
      .delete(session)
      .where(lte(session.expiresAt, cutoffDate))
      .returning({ id: session.id });

    return deleted.length;
  }

  private signInviteGrantPayload(payloadB64: string): string {
    return crypto
      .createHmac("sha256", `${this.secret}::tanage-invite-grant-v1`)
      .update(payloadB64, "utf8")
      .digest("base64url");
  }

  private resolveClientIp(
    rawReq: Request,
    connRemoteAddr?: string | null,
  ): string {
    if (this.isLoopbackAddress(connRemoteAddr)) {
      const forwardedFor = parseFirstForwardedToken(
        rawReq.headers.get("x-forwarded-for"),
      );
      if (forwardedFor) return forwardedFor;
    }
    return connRemoteAddr?.trim() || "127.0.0.1";
  }

  private resolveTrustedProxyFrontOrigin(rawReq: Request): string | null {
    const xfwdProtoRaw = parseFirstForwardedToken(
      rawReq.headers.get("x-forwarded-proto"),
    )?.toLowerCase();
    const xfwdHostRaw = parseFirstForwardedToken(
      rawReq.headers.get("x-forwarded-host"),
    );

    if (
      (xfwdProtoRaw === "http" || xfwdProtoRaw === "https") &&
      xfwdHostRaw
    ) {
      const candidate = normalizeOriginString(
        `${xfwdProtoRaw}://${xfwdHostRaw}`,
      );
      if (candidate && this.trustedOriginSet.has(candidate)) {
        return candidate;
      }
    }

    const originHeader = rawReq.headers.get("origin");
    if (originHeader) {
      const candidate = normalizeOriginString(originHeader);
      if (candidate && this.trustedOriginSet.has(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  private resolveWebAuthnHintMode(request?: Request): WebAuthnHintMode {
    if (!request) return "ready";

    const originHeader = request.headers.get("origin");
    const refererHeader = request.headers.get("referer");
    const xfwdProto = parseFirstForwardedToken(
      request.headers.get("x-forwarded-proto"),
    )?.toLowerCase();
    const xfwdHost = parseFirstForwardedToken(
      request.headers.get("x-forwarded-host"),
    );

    let inspectedUrl: URL | null = null;
    if (originHeader) {
      try {
        inspectedUrl = new URL(originHeader);
      } catch {
        inspectedUrl = null;
      }
    }
    if (
      !inspectedUrl &&
      (xfwdProto === "http" || xfwdProto === "https") &&
      xfwdHost
    ) {
      try {
        inspectedUrl = new URL(`${xfwdProto}://${xfwdHost}`);
      } catch {
        inspectedUrl = null;
      }
    }
    if (!inspectedUrl && refererHeader) {
      try {
        inspectedUrl = new URL(refererHeader);
      } catch {
        inspectedUrl = null;
      }
    }
    if (!inspectedUrl) {
      try {
        inspectedUrl = new URL(request.url);
      } catch {
        return "ready";
      }
    }

    const hostname = inspectedUrl.hostname.toLowerCase();
    if (isRawIpHostname(hostname)) {
      return "raw_ip_unsupported";
    }

    const isLocalhost =
      hostname === "localhost" || hostname.endsWith(".localhost");
    if (inspectedUrl.protocol !== "https:" && !isLocalhost) {
      return "insecure_context";
    }

    return "ready";
  }

  private async findPgUserById(userId: string): Promise<PgUserRow | null> {
    const [row] = await this.db
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);

    return row ?? null;
  }

  private createBetterAuthInstance() {
    const allowlistStore = this.allowlistStore;
    const webauthnCfg = this.webauthnConfig;

    return betterAuth({
      appName: "Tanage Personal OS",
      basePath: "/api/auth",
      baseURL: {
        allowedHosts: [...webauthnCfg.allowedHosts],
        fallback: webauthnCfg.baseUrl,
        protocol: webauthnCfg.baseUrl.startsWith("https://") ? "https" : "auto",
      },
      secret: this.secret,
      database: drizzleAdapter(this.db, {
        provider: "pg",
        schema: authSchema,
      }),
      trustedOrigins: [...webauthnCfg.origins],
      emailAndPassword: {
        enabled: false,
      },
      user: {
        additionalFields: {
          role: {
            type: "string",
            required: true,
            defaultValue: "member",
            input: false,
          },
        },
      },
      session: {
        expiresIn: 60 * 60 * 24 * 30,
        updateAge: 60 * 60 * 24,
        cookieCache: {
          enabled: true,
          maxAge: 60 * 5,
        },
      },
      advanced: {
        useSecureCookies: webauthnCfg.useSecureCookies,
        defaultCookieAttributes: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
        },
      },
      plugins: [
        emailOTP({
          otpLength: 6,
          expiresIn: 300,
          allowedAttempts: 5,
          sendVerificationOTP: async ({ email, otp, type }) => {
            const normalizedEmail = allowlistStore.normalizeEmail(email);
            const verification =
              allowlistStore.verifyActiveMember(normalizedEmail);
            if (!verification.ok) {
              throw new APIError("FORBIDDEN", {
                code: verification.code,
                message: verification.message,
              });
            }

            if (this.otpDeliveryHook) {
              await this.otpDeliveryHook({
                email: normalizedEmail,
                otp,
                type,
                displayName: verification.seat.displayName,
                role: verification.seat.role,
              });
              return;
            }

            printDevEmeraldOtpBanner({
              email: normalizedEmail,
              otp,
              displayName: verification.seat.displayName,
              role: verification.seat.role,
              type,
            });
          },
        }),
        passkeyPlugin({
          rpName: "Tanage Personal OS",
          rpID: webauthnCfg.rpId,
          origin: [...webauthnCfg.origins],
          authenticatorSelection: {
            authenticatorAttachment: "platform",
            residentKey: "required",
            userVerification: "required",
          },
        }),
      ],
      hooks: {
        before: createAuthMiddleware(async (ctx) => {
          if (BLOCKED_AUTH_PATHS.has(ctx.path)) {
            throw new APIError("FORBIDDEN", {
              code: "FORBIDDEN_NOT_INVITED",
              message:
                "Tanage chỉ hỗ trợ đăng nhập không mật khẩu (Passkey / OTP Email) theo danh sách 10 ghế cấp quyền.",
            });
          }

          let normalizedEmail: string | null = null;
          if (
            ctx.body &&
            typeof ctx.body === "object" &&
            "email" in ctx.body &&
            typeof (ctx.body as Record<string, unknown>).email === "string"
          ) {
            const rawEmail = (ctx.body as Record<string, unknown>)
              .email as string;
            const parsed = NormalizedEmailSchema.safeParse(rawEmail);
            if (!parsed.success) {
              throw new APIError("BAD_REQUEST", {
                code: "BAD_REQUEST",
                message: "Địa chỉ email không hợp lệ.",
              });
            }
            normalizedEmail = parsed.data;
            (ctx.body as Record<string, unknown>).email = normalizedEmail;
          }

          if (ALLOWLIST_GATED_OTP_PATHS.has(ctx.path)) {
            if (!normalizedEmail) {
              throw new APIError("BAD_REQUEST", {
                code: "BAD_REQUEST",
                message: "Vui lòng cung cấp địa chỉ email hợp lệ.",
              });
            }

            const verification =
              allowlistStore.verifyActiveMember(normalizedEmail);
            if (!verification.ok) {
              throw new APIError("FORBIDDEN", {
                code: verification.code,
                message: verification.message,
              });
            }

            if (ctx.path === "/email-otp/send-verification-otp") {
              const clientIp = this.requestIpStorage.getStore() ?? "127.0.0.1";
              const rateCheck = this.rateLimiter.consume(
                "otp",
                clientIp,
                normalizedEmail,
              );
              if (!rateCheck.allowed) {
                throw new APIError("TOO_MANY_REQUESTS", {
                  code: "TOO_MANY_REQUESTS",
                  message: `Bạn đã yêu cầu gửi mã OTP quá nhanh. Vui lòng thử lại sau ${rateCheck.retryAfterSec} giây.`,
                });
              }

              const seat = verification.seat;
              if (
                seat.status === "invited" &&
                seat.requireInviteCodeOnFirstClaim
              ) {
                const reqHeaders = ctx.headers ?? ctx.request?.headers;
                const hasValidGrantCookie = reqHeaders
                  ? this.verifyInviteGrantFromHeaders(
                      reqHeaders,
                      normalizedEmail,
                    )
                  : false;

                if (!hasValidGrantCookie) {
                  const headerInviteCode =
                    reqHeaders?.get("x-tanage-invite-code")?.trim() ??
                    undefined;
                  const inviteCheck = allowlistStore.verifyInvitePrecheck(
                    normalizedEmail,
                    headerInviteCode,
                  );
                  if (!inviteCheck.ok) {
                    throw new APIError("FORBIDDEN", {
                      code: inviteCheck.code,
                      message: inviteCheck.message,
                    });
                  }
                }
              }
            }
          }
        }),
      },
      databaseHooks: {
        user: {
          create: {
            before: async (incomingUser) => {
              const normalizedEmail = allowlistStore.normalizeEmail(
                incomingUser.email,
              );
              const verification =
                allowlistStore.verifyActiveMember(normalizedEmail);
              if (!verification.ok) {
                throw new APIError("FORBIDDEN", {
                  code: verification.code,
                  message: verification.message,
                });
              }

              return {
                data: {
                  ...incomingUser,
                  email: normalizedEmail,
                  name: verification.seat.displayName,
                  role: verification.seat.role,
                },
              };
            },
            after: async (createdUser) => {
              await allowlistStore.markSeatClaimed(
                createdUser.email,
                createdUser.id,
                createdUser.name,
              );
            },
          },
        },
        session: {
          create: {
            before: async (incomingSession) => {
              const userRow = await this.findPgUserById(incomingSession.userId);
              if (!userRow) {
                throw new APIError("FORBIDDEN", {
                  code: "FORBIDDEN_NOT_INVITED",
                  message:
                    "Tài khoản không tồn tại trong hệ thống định danh Tanage.",
                });
              }

              const verification = allowlistStore.verifyActiveMember(
                userRow.email,
                userRow.id,
              );
              if (!verification.ok) {
                throw new APIError("FORBIDDEN", {
                  code: verification.code,
                  message: verification.message,
                });
              }

              if (userRow.role !== verification.seat.role) {
                await this.db
                  .update(user)
                  .set({ role: verification.seat.role })
                  .where(eq(user.id, userRow.id));
              }
            },
            after: async (createdSession) => {
              const userRow = await this.findPgUserById(createdSession.userId);
              if (!userRow) return;

              const seat = allowlistStore.getSeatByEmail(userRow.email);
              if (
                seat &&
                seat.status !== "revoked" &&
                (seat.status === "invited" ||
                  seat.claimedByUserId !== userRow.id)
              ) {
                await allowlistStore.markSeatClaimed(
                  userRow.email,
                  userRow.id,
                  userRow.name,
                );
              }
            },
          },
        },
      },
    });
  }
}
