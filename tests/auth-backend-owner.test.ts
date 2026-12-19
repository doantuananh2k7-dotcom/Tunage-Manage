import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import {
  InMemoryAuthRateLimitStore,
  OWNER_COOKIE_NAME,
  OWNER_SESSION_MAX_AGE_SEC,
  OwnerAuthAdapter,
  extractTrustedClientIp,
  hashOwnerPasswordScrypt,
  hashTrustedClientIp,
  shouldUseSecureCookie,
  verifyOwnerPasswordScrypt,
} from "../server/adapters/owner-auth-adapter";
import { assertSameOriginRequest } from "../server/middleware/csrf-guard";
import type { ApiDeps, TanageAppEnv } from "../server/ports";
import { createOwnerAuthRoutes } from "../server/routes/owner-auth";

function createTestOwnerAuthApp(options: {
  readonly env: Record<string, string | undefined>;
  readonly store: InMemoryAuthRateLimitStore;
  readonly getNow: () => number;
}) {
  const ownerAuth = new OwnerAuthAdapter({
    rateLimitStore: options.store,
    getEnv: () => options.env,
    now: options.getNow,
  });

  const minimalDeps = {
    ownerAuth,
    resolveRemoteAddr: () => "127.0.0.1",
  } as unknown as ApiDeps;

  const app = new Hono<TanageAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-test-1");
    await next();
  });
  app.route("/api/auth", createOwnerAuthRoutes(minimalDeps));
  return { app, ownerAuth };
}

function extractCookieToken(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, "Expected Set-Cookie header");
  const match = setCookieHeader.match(
    new RegExp(`${OWNER_COOKIE_NAME}=([^;]+)`),
  );
  assert.ok(match && match[1], "Expected tanage_session cookie token");
  return match[1];
}

describe("5. Backend Cloud Owner Auth: Scrypt, CSRF 403, Dual Rate-Limit, Sliding Refresh & SESSION_VERSION", () => {
  const TEST_SECRET = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const OWNER_PASSWORD = "  Owner#Cloud!2026  "; // Deliberately includes spaces (no .trim())
  const OWNER_HASH = hashOwnerPasswordScrypt(OWNER_PASSWORD);

  it("hashes & verifies OWNER_PASSWORD_HASH in scrypt$16384$8$1$<saltHex>$<hashHex> format without .trim()", () => {
    assert.match(
      OWNER_HASH,
      /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/,
    );
    assert.equal(verifyOwnerPasswordScrypt(OWNER_PASSWORD, OWNER_HASH), true);
    assert.equal(
      verifyOwnerPasswordScrypt(OWNER_PASSWORD.trim(), OWNER_HASH),
      false,
    );
    assert.equal(verifyOwnerPasswordScrypt("wrong-password", OWNER_HASH), false);
    assert.equal(verifyOwnerPasswordScrypt(OWNER_PASSWORD, "bad$format"), false);
  });

  it("enforces Strict CSRF Same-Origin Guard (403) on POST /api/auth/login and POST /api/auth/logout", async () => {
    const store = new InMemoryAuthRateLimitStore();
    const env: Record<string, string | undefined> = {
      OWNER_PASSWORD_HASH: OWNER_HASH,
      SESSION_SECRET: TEST_SECRET,
      SESSION_VERSION: "1",
    };
    const { app } = createTestOwnerAuthApp({
      env,
      store,
      getNow: () => 1_700_000_000_000,
    });

    // 1. Wrong Content-Type (`text/plain`) -> 403
    const badCt = await app.request("https://tanage.app/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        Origin: "https://tanage.app",
        Host: "tanage.app",
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    assert.equal(badCt.status, 403);

    // 2. Mismatched Origin vs Host -> 403 (even if Sec-Fetch-Site is spoofed)
    const badOrigin = await app.request("https://tanage.app/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil-csrf.example",
        Host: "tanage.app",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Missing BOTH Origin and Sec-Fetch-Site -> 403
    const missingHeaders = await app.request(
      "https://tanage.app/api/auth/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "tanage.app",
        },
        body: JSON.stringify({ password: OWNER_PASSWORD }),
      },
    );
    assert.equal(missingHeaders.status, 403);

    // 4. Logout without CSRF headers -> 403
    const badLogout = await app.request("https://tanage.app/api/auth/logout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.com",
        Host: "tanage.app",
      },
      body: "{}",
    });
    assert.equal(badLogout.status, 403);

    // 5. Valid Origin matching X-Forwarded-Host -> passes CSRF
    const xfwdCheck = assertSameOriginRequest(
      new Request("http://127.0.0.1:8787/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Origin: "https://tanage.app",
          "X-Forwarded-Host": "tanage.app",
          Host: "127.0.0.1:8787",
        },
        body: "{}",
      }),
    );
    assert.equal(xfwdCheck.ok, true);

    // 6. Valid Sec-Fetch-Site: same-origin without Origin -> passes CSRF
    const fetchSiteOk = await app.request("https://tanage.app/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
        Host: "tanage.app",
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    assert.equal(fetchSiteOk.status, 200);
  });

  it("extracts trusted IP in strict priority (cf-connecting-ip > x-vercel-forwarded-for > x-real-ip) and NEVER trusts x-forwarded-for", () => {
    const h1 = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      "x-vercel-forwarded-for": "198.51.100.20",
      "x-real-ip": "192.0.2.30",
      "x-forwarded-for": "1.2.3.4",
    });
    assert.equal(extractTrustedClientIp(h1, "127.0.0.1"), "203.0.113.10");

    const h2 = new Headers({
      "x-vercel-forwarded-for": "198.51.100.20, 10.0.0.1",
      "x-real-ip": "192.0.2.30",
      "x-forwarded-for": "1.2.3.4",
    });
    assert.equal(extractTrustedClientIp(h2, "127.0.0.1"), "198.51.100.20");

    const h3 = new Headers({
      "x-real-ip": "192.0.2.30",
      "x-forwarded-for": "1.2.3.4",
    });
    assert.equal(extractTrustedClientIp(h3, "127.0.0.1"), "192.0.2.30");

    // Spoofed x-forwarded-for MUST be completely ignored!
    const hSpoofed = new Headers({
      "x-forwarded-for": "9.9.9.9",
    });
    assert.equal(extractTrustedClientIp(hSpoofed, "10.20.30.40"), "10.20.30.40");

    // IP hash is deterministic HMAC-SHA256 (64 hex chars, never raw IP)
    const hashed = hashTrustedClientIp("203.0.113.10", TEST_SECRET);
    assert.match(hashed, /^[0-9a-f]{64}$/);
    assert.ok(!hashed.includes("203.0.113.10"));
  });

  it("enforces Dual Rate-Limit: Per-IP exponential backoff (from 5th fail) AND Global __global__ 15m lock at >= 15 fails", async () => {
    const store = new InMemoryAuthRateLimitStore();
    let now = 1_700_000_000_000;
    const env: Record<string, string | undefined> = {
      OWNER_PASSWORD_HASH: OWNER_HASH,
      SESSION_SECRET: TEST_SECRET,
      SESSION_VERSION: "1",
    };
    const { app } = createTestOwnerAuthApp({
      env,
      store,
      getNow: () => now,
    });

    const postBadLogin = (ip: string) =>
      app.request("https://tanage.app/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tanage.app",
          Host: "tanage.app",
          "cf-connecting-ip": ip,
        },
        body: JSON.stringify({ password: "wrong-password" }),
      });

    // IP #1: 4 wrong attempts -> 401
    for (let i = 1; i <= 4; i += 1) {
      const res = await postBadLogin("203.0.113.1");
      assert.equal(res.status, 401);
    }

    // IP #1: 5th wrong attempt -> 429 with 30s backoff!
    const fail5 = await postBadLogin("203.0.113.1");
    assert.equal(fail5.status, 429);
    assert.equal(fail5.headers.get("retry-after"), "30");

    // Wait 31s -> 6th wrong attempt from IP #1 -> 429 with 60s backoff!
    now += 31_000;
    const fail6 = await postBadLogin("203.0.113.1");
    assert.equal(fail6.status, 429);
    assert.equal(fail6.headers.get("retry-after"), "60");

    // Now simulate distributed brute force across distinct IPs (total global failures so far = 6)
    // Add 8 more failures across different IPs (total = 14) -> still 401 per fresh IP
    for (let i = 0; i < 8; i += 1) {
      const res = await postBadLogin(`198.51.100.${i + 10}`);
      assert.equal(res.status, 401);
    }

    // 15th system-wide failure triggers `__global__` 15-minute (900s) lockout!
    const globalTrigger = await postBadLogin("198.51.100.99");
    assert.equal(globalTrigger.status, 429);
    assert.equal(globalTrigger.headers.get("retry-after"), "900");

    // Even a brand-new unseen IP with the CORRECT password is now blocked by `__global__`!
    const blockedFreshIp = await app.request(
      "https://tanage.app/api/auth/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tanage.app",
          Host: "tanage.app",
          "cf-connecting-ip": "192.0.2.250",
        },
        body: JSON.stringify({ password: OWNER_PASSWORD }),
      },
    );
    assert.equal(blockedFreshIp.status, 429);
    const blockedBody = (await blockedFreshIp.json()) as {
      readonly error?: { readonly scope?: string };
    };
    assert.equal(blockedBody.error?.scope, "global");

    // After 15 minutes expire, fresh IP can log in cleanly
    now += 15 * 60_000 + 1_000;
    const recovered = await app.request("https://tanage.app/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        "cf-connecting-ip": "192.0.2.250",
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    assert.equal(recovered.status, 200);
  });

  it("sets Secure cookie conditionally, performs Sliding Refresh (< 15 days left), and revokes immediately via SESSION_VERSION", async () => {
    const store = new InMemoryAuthRateLimitStore();
    let now = 1_700_000_000_000;
    const env: Record<string, string | undefined> = {
      OWNER_PASSWORD_HASH: OWNER_HASH,
      SESSION_SECRET: TEST_SECRET,
      SESSION_VERSION: "1",
    };
    const { app } = createTestOwnerAuthApp({
      env,
      store,
      getNow: () => now,
    });

    // Verify Secure flag detection rules
    assert.equal(
      shouldUseSecureCookie(new Request("http://localhost:5173/api/auth/login")),
      false,
    );
    assert.equal(
      shouldUseSecureCookie(new Request("https://tanage.app/api/auth/login")),
      true,
    );
    assert.equal(
      shouldUseSecureCookie(
        new Request("http://127.0.0.1:8787/api/auth/login", {
          headers: { "x-forwarded-proto": "https" },
        }),
      ),
      true,
    );
    assert.equal(
      shouldUseSecureCookie(
        new Request("http://127.0.0.1:8787/api/auth/login", {
          headers: { "cf-visitor": '{"scheme":"https"}' },
        }),
      ),
      true,
    );

    // 1. Login on http://localhost -> HttpOnly, SameSite=Lax, Max-Age=2592000, NO Secure
    const localLogin = await app.request(
      "http://localhost:5173/api/auth/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
          Host: "localhost:5173",
        },
        body: JSON.stringify({ password: OWNER_PASSWORD }),
      },
    );
    assert.equal(localLogin.status, 200);
    const localCookie = localLogin.headers.get("set-cookie");
    assert.ok(localCookie);
    assert.match(localCookie, /HttpOnly/);
    assert.match(localCookie, /SameSite=Lax/);
    assert.match(localCookie, /Path=\//);
    assert.match(localCookie, new RegExp(`Max-Age=${OWNER_SESSION_MAX_AGE_SEC}`));
    assert.equal(localCookie.includes("Secure"), false);

    // 2. Login on HTTPS -> includes `; Secure`
    const httpsLogin = await app.request("https://tanage.app/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    assert.equal(httpsLogin.status, 200);
    const httpsCookie = httpsLogin.headers.get("set-cookie");
    assert.ok(httpsCookie?.includes("Secure"));
    const token = extractCookieToken(httpsCookie);

    // 3. Check session 5 days later (25 days remaining >= 15 days) -> valid, NO sliding refresh
    now += 5 * 24 * 60 * 60 * 1000;
    const sessionDay5 = await app.request(
      "https://tanage.app/api/auth/session",
      {
        method: "GET",
        headers: { Cookie: `${OWNER_COOKIE_NAME}=${token}` },
      },
    );
    assert.equal(sessionDay5.status, 200);
    const day5Body = (await sessionDay5.json()) as {
      readonly authenticated: boolean;
      readonly refreshed: boolean;
      readonly sub: string;
    };
    assert.equal(day5Body.authenticated, true);
    assert.equal(day5Body.sub, "owner");
    assert.equal(day5Body.refreshed, false);
    assert.equal(sessionDay5.headers.get("set-cookie"), null);

    // 4. Advance to Day 16 (14 days remaining < 15 days) -> Sliding Refresh re-issues fresh 30d cookie!
    now += 11 * 24 * 60 * 60 * 1000;
    const sessionDay16 = await app.request(
      "https://tanage.app/api/auth/session",
      {
        method: "GET",
        headers: { Cookie: `${OWNER_COOKIE_NAME}=${token}` },
      },
    );
    assert.equal(sessionDay16.status, 200);
    const day16Body = (await sessionDay16.json()) as {
      readonly authenticated: boolean;
      readonly refreshed: boolean;
    };
    assert.equal(day16Body.authenticated, true);
    assert.equal(day16Body.refreshed, true);
    const refreshedCookie = sessionDay16.headers.get("set-cookie");
    assert.ok(refreshedCookie?.includes("Secure"));
    const refreshedToken = extractCookieToken(refreshedCookie);
    assert.notEqual(refreshedToken, token);

    // 5. Instant Revocation via SESSION_VERSION bump ("1" -> "2")
    env.SESSION_VERSION = "2";
    const revokedCheck = await app.request(
      "https://tanage.app/api/auth/session",
      {
        method: "GET",
        headers: { Cookie: `${OWNER_COOKIE_NAME}=${refreshedToken}` },
      },
    );
    assert.equal(revokedCheck.status, 200);
    const revokedBody = (await revokedCheck.json()) as {
      readonly authenticated: boolean;
    };
    assert.equal(revokedBody.authenticated, false);

    // 6. POST /api/auth/logout clears cookie with Max-Age=0
    const logoutRes = await app.request("https://tanage.app/api/auth/logout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
      },
      body: "{}",
    });
    assert.equal(logoutRes.status, 200);
    const logoutCookie = logoutRes.headers.get("set-cookie");
    assert.ok(logoutCookie);
    assert.match(logoutCookie, /tanage_session=;/);
    assert.match(logoutCookie, /Max-Age=0/);
    assert.match(logoutCookie, /HttpOnly/);
    assert.match(logoutCookie, /Secure/);
  });
});
