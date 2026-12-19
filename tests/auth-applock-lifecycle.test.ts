import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTH_SESSION_STORAGE_KEY,
  FILE_PICKER_GRACE_MS,
  LIVE_SESSION_MARKER_KEY,
  MANUAL_LOCK_STORAGE_KEY,
  REMEMBERED_IDENTIFIER_KEY,
  REMEMBER_ME_TTL_MS,
  SESSION_ONLY_TTL_MS,
  createAppLockLifecycleController,
  evaluateInitialBootLock,
  getAuthSession,
  getRememberedIdentifier,
  hasLiveSessionMarker,
  isManualLockActive,
  lockScreenNow,
  markLiveSessionActive,
  persistAuthSession,
  recordAppHidden,
  setAppLockConfig,
  shouldLockScreenNow,
  signOutFull,
} from "../src/auth/appLock";
import { registerLocalOwnerAccount } from "../src/auth/cryptoVault";
import { MockEventTarget, createMemoryStorageEnv } from "./test-helpers";

describe("4. AppLock Separation (Screen Lock vs Logout), 4 Timeouts, No window.blur & File Picker Grace", () => {
  it("strictly separates Screen Lock (preserves session, rememberedIdentifier & cloud cookie) from Sign Out (wipes all & calls /api/auth/logout)", async () => {
    const { env, local, session } = createMemoryStorageEnv();
    const now = 1_700_000_000_000;

    await registerLocalOwnerAccount(
      {
        identifier: "tuananh@tanage.local",
        displayName: "Tuấn Anh",
        password: "StrongPassword!1",
      },
      { storage: local, now },
    );

    persistAuthSession(
      {
        accountId: "owner-1",
        displayName: "Tuấn Anh",
        identifier: "tuananh@tanage.local",
        rememberMe: true,
      },
      { now, env },
    );
    markLiveSessionActive(now, env);

    // 1. Screen Lock (`lockScreenNow`) -> sets MANUAL_LOCK = '1', preserves everything else
    lockScreenNow(env);
    assert.equal(local.getItem(MANUAL_LOCK_STORAGE_KEY), "1");
    assert.equal(isManualLockActive(env), true);
    assert.ok(getAuthSession(now, env) !== null);
    assert.equal(getRememberedIdentifier(env), "tuananh@tanage.local");

    // Synchronous boot evaluation locks immediately on boot while keeping session intact
    const bootWhileManualLocked = evaluateInitialBootLock(now + 1000, env);
    assert.equal(bootWhileManualLocked.shouldBeLocked, true);
    assert.equal(bootWhileManualLocked.reason, "manual_lock");
    assert.ok(bootWhileManualLocked.session !== null);

    // 2. Full Sign Out (`signOutFull`) -> wipes BOTH storages, rememberedIdentifier, LIVE_SESSION_MARKER, and calls POST /api/auth/logout
    const logoutCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      logoutCalls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    await signOutFull({ env, fetchImpl: mockFetch });

    assert.equal(local.getItem(AUTH_SESSION_STORAGE_KEY), null);
    assert.equal(session.getItem(AUTH_SESSION_STORAGE_KEY), null);
    assert.equal(local.getItem(REMEMBERED_IDENTIFIER_KEY), null);
    assert.equal(session.getItem(LIVE_SESSION_MARKER_KEY), null);
    assert.equal(local.getItem(MANUAL_LOCK_STORAGE_KEY), null);
    assert.equal(getAuthSession(now, env), null);
    assert.equal(logoutCalls.length, 1);
    assert.equal(logoutCalls[0]?.url, "/api/auth/logout");
    assert.equal(logoutCalls[0]?.init?.method, "POST");
    assert.equal(logoutCalls[0]?.init?.credentials, "include");
  });

  it("persists rememberMe=true in localStorage (7d) and rememberMe=false in sessionStorage (12h) exclusively", () => {
    const { env, local, session } = createMemoryStorageEnv();
    const now = 1_700_000_000_000;

    // rememberMe = true -> localStorage ONLY, 7-day TTL
    const remembered = persistAuthSession(
      {
        accountId: "owner-1",
        displayName: "Tuấn Anh",
        identifier: "owner@tanage.local",
        rememberMe: true,
      },
      { now, env },
    );
    assert.equal(remembered.expiresAt, now + REMEMBER_ME_TTL_MS);
    assert.ok(local.getItem(AUTH_SESSION_STORAGE_KEY) !== null);
    assert.equal(session.getItem(AUTH_SESSION_STORAGE_KEY), null);

    // Switching to rememberMe = false -> sessionStorage ONLY, 12-hour TTL, removes localStorage copy
    const ephemeral = persistAuthSession(
      {
        accountId: "owner-1",
        displayName: "Tuấn Anh",
        identifier: "owner@tanage.local",
        rememberMe: false,
      },
      { now, env },
    );
    assert.equal(ephemeral.expiresAt, now + SESSION_ONLY_TTL_MS);
    assert.equal(local.getItem(AUTH_SESSION_STORAGE_KEY), null);
    assert.ok(session.getItem(AUTH_SESSION_STORAGE_KEY) !== null);

    // Expired session is rejected and purged
    assert.equal(getAuthSession(now + SESSION_ONLY_TTL_MS + 1, env), null);
    assert.equal(session.getItem(AUTH_SESSION_STORAGE_KEY), null);
  });

  it("enforces all 4 auto-lock timeout modes: 0 (immediate), 1 (1 min), 5 (5 min), -1 (fresh launch via LIVE_SESSION_MARKER)", () => {
    const { env, session } = createMemoryStorageEnv();
    const t0 = 1_700_000_000_000;

    // Active live session
    markLiveSessionActive(t0, env);
    assert.equal(hasLiveSessionMarker(env), true);
    assert.equal(shouldLockScreenNow(0, t0, env), false);
    assert.equal(shouldLockScreenNow(1, t0, env), false);
    assert.equal(shouldLockScreenNow(5, t0, env), false);
    assert.equal(shouldLockScreenNow(-1, t0, env), false);

    // App goes to background at t0
    recordAppHidden(t0, env);
    // timeout = 0 -> locks immediately even after 1ms
    assert.equal(shouldLockScreenNow(0, t0 + 1, env), true);
    // timeout = 1 -> unlocked at 59s, locked at 60s
    assert.equal(shouldLockScreenNow(1, t0 + 59_000, env), false);
    assert.equal(shouldLockScreenNow(1, t0 + 60_000, env), true);
    // timeout = 5 -> unlocked at 4m59s, locked at 5m
    assert.equal(shouldLockScreenNow(5, t0 + 299_000, env), false);
    assert.equal(shouldLockScreenNow(5, t0 + 300_000, env), true);
    // timeout = -1 -> NEVER locks while same tab session still holds LIVE_SESSION_MARKER
    assert.equal(shouldLockScreenNow(-1, t0 + 3_600_000, env), false);

    // Fresh app relaunch (sessionStorage cleared -> LIVE_SESSION_MARKER gone)
    session.clear();
    assert.equal(shouldLockScreenNow(-1, t0 + 10_000, env), true);
  });

  it("NEVER locks or activates Privacy Veil on window.blur, and honors + immediately revokes 90s filePickerGraceUntil", () => {
    const { env } = createMemoryStorageEnv();
    let now = 1_700_000_000_000;
    let unlocked = true;
    let veilActive = false;
    let lockCalls = 0;

    setAppLockConfig({ enabled: true, timeoutMin: 0 }, env);
    markLiveSessionActive(now, env);

    const win = new MockEventTarget();
    const doc = new MockEventTarget();

    const controller = createAppLockLifecycleController({
      isUnlocked: () => unlocked,
      onVeilChange: (active) => {
        veilActive = active;
      },
      onLockRequired: () => {
        unlocked = false;
        lockCalls += 1;
      },
      env,
      now: () => now,
    });

    const detach = controller.attach(win, doc);

    // STRICT INVARIANT: `window.blur` MUST NEVER be registered!
    assert.equal(win.listenerCount("blur"), 0);
    assert.equal(doc.listenerCount("blur"), 0);
    assert.equal(doc.listenerCount("visibilitychange"), 1);
    assert.equal(win.listenerCount("pagehide"), 1);
    assert.equal(win.listenerCount("focus"), 1);
    assert.equal(win.listenerCount("pageshow"), 1);

    // Dispatching blur (e.g. iOS Keychain / Control Center / Notification shade) has ZERO effect
    win.dispatch("blur");
    assert.equal(veilActive, false);
    assert.equal(unlocked, true);
    assert.equal(lockCalls, 0);

    // File Picker Grace (90s): opening OS photo/file picker suppresses Privacy Veil & immediate auto-lock
    const graceUntil = controller.grantFilePickerGrace();
    assert.equal(graceUntil, now + FILE_PICKER_GRACE_MS);
    assert.equal(controller.isFilePickerGraceActive(), true);

    now += 5_000; // Still inside 90s grace window
    doc.visibilityState = "hidden";
    doc.dispatch("visibilitychange");
    win.dispatch("pagehide");

    assert.equal(veilActive, false);
    assert.equal(unlocked, true);
    assert.equal(lockCalls, 0);

    // Returning via `focus` (even if user tapped Cancel in OS file picker) MUST revoke grace immediately!
    now += 2_000;
    doc.visibilityState = "visible";
    win.dispatch("focus");
    assert.equal(controller.isFilePickerGraceActive(), false);
    assert.equal(controller.getFilePickerGraceUntil(), 0);
    assert.equal(unlocked, true);
    assert.equal(lockCalls, 0);

    // Now that grace was revoked, leaving app again triggers auto-lock (timeoutMin = 0)
    now += 1_000;
    doc.visibilityState = "hidden";
    doc.dispatch("visibilitychange");
    assert.equal(unlocked, false);
    assert.equal(lockCalls, 1);

    // Also verify Privacy Veil activates on hide when timeoutMin = 5 (doesn't lock immediately)
    setAppLockConfig({ enabled: true, timeoutMin: 5 }, env);
    unlocked = true;
    markLiveSessionActive(now, env);
    doc.visibilityState = "hidden";
    doc.dispatch("visibilitychange");
    assert.equal(veilActive, true);
    assert.equal(unlocked, true);

    // Returning within 5 minutes clears Privacy Veil and stays unlocked
    now += 60_000;
    doc.visibilityState = "visible";
    doc.dispatch("visibilitychange");
    assert.equal(veilActive, false);
    assert.equal(unlocked, true);

    // Hiding for >= 5 minutes locks upon return
    doc.visibilityState = "hidden";
    doc.dispatch("visibilitychange");
    assert.equal(veilActive, true);
    now += 5 * 60_000 + 1_000;
    doc.visibilityState = "visible";
    doc.dispatch("visibilitychange");
    assert.equal(unlocked, false);
    assert.equal(veilActive, false);

    detach();
  });
});
