import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { saveStoredPasskey } from "../src/auth/biometricService";
import {
  canShowSignUpTab,
  hasConfiguredOwner,
  registerLocalOwnerAccount,
  setLocalBackupPin,
} from "../src/auth/cryptoVault";
import {
  FACE_ID_FAILURES_STORAGE_KEY,
  MAX_FACE_ID_ATTEMPTS,
  createFaceIdStateMachine,
} from "../src/auth/useAuthStateMachine";
import { MemoryStorage, createMemoryStorageEnv } from "./test-helpers";

describe("3. Face ID 5-Attempt Lockout, NOT_ENROLLED Zero Penalty & Sign-Up Tab Bypass Closure", () => {
  it("locks Face ID after exactly 5 failed attempts, persists across reload/storage tampering, and focuses password field", async () => {
    const { env, local, session } = createMemoryStorageEnv();
    let passwordFocusCount = 0;
    let authenticatedCount = 0;

    const machine = createFaceIdStateMachine({
      env,
      onAuthenticated: () => {
        authenticatedCount += 1;
      },
      focusPasswordField: () => {
        passwordFocusCount += 1;
      },
      scheduleFrame: (cb) => cb(),
      verifyFn: async () => ({
        ok: false,
        errorCode: "NotAllowedError",
        reason: "Face ID không khớp.",
      }),
    });

    assert.equal(machine.getSnapshot().state, "IDLE");
    assert.equal(machine.getSnapshot().failedAttempts, 0);

    // Failures 1..4 -> FAILED_RETRY, modal stays open, Face ID not yet locked
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await machine.startScan();
      const snap = machine.getSnapshot();
      assert.equal(snap.state, "FAILED_RETRY");
      assert.equal(snap.modalOpen, true);
      assert.equal(snap.failedAttempts, attempt);
      assert.equal(snap.isFaceIdDisabled, false);
      assert.equal(local.getItem(FACE_ID_FAILURES_STORAGE_KEY), String(attempt));
      assert.equal(
        session.getItem(FACE_ID_FAILURES_STORAGE_KEY),
        String(attempt),
      );
    }

    assert.equal(passwordFocusCount, 0);

    // 5th failure -> enforceFiveAttemptLockout()!
    await machine.startScan();
    const lockedSnap = machine.getSnapshot();
    assert.equal(lockedSnap.state, "LOCKED_PASSWORD_ONLY");
    assert.equal(lockedSnap.modalOpen, false);
    assert.equal(lockedSnap.failedAttempts, MAX_FACE_ID_ATTEMPTS);
    assert.equal(lockedSnap.isFaceIdDisabled, true);
    assert.ok(lockedSnap.warningMessage && lockedSnap.warningMessage.length > 0);
    assert.equal(passwordFocusCount, 1);
    assert.equal(authenticatedCount, 0);

    // Simulate F5 page reload -> new state machine instance MUST remain LOCKED_PASSWORD_ONLY
    const reloadedMachine = createFaceIdStateMachine({
      env,
      onAuthenticated: () => undefined,
      focusPasswordField: () => undefined,
      scheduleFrame: (cb) => cb(),
    });
    assert.equal(reloadedMachine.getSnapshot().state, "LOCKED_PASSWORD_ONLY");
    assert.equal(reloadedMachine.getSnapshot().isFaceIdDisabled, true);
    assert.equal(
      reloadedMachine.getSnapshot().failedAttempts,
      MAX_FACE_ID_ATTEMPTS,
    );

    // Anti-tamper: even if sessionStorage is cleared (simulating new tab), localStorage restores lockout
    session.clear();
    const newTabMachine = createFaceIdStateMachine({
      env,
      onAuthenticated: () => undefined,
      focusPasswordField: () => undefined,
      scheduleFrame: (cb) => cb(),
    });
    assert.equal(newTabMachine.getSnapshot().state, "LOCKED_PASSWORD_ONLY");
    assert.equal(session.getItem(FACE_ID_FAILURES_STORAGE_KEY), "5");

    // Password login success resets Face ID lockout back to IDLE
    newTabMachine.resetAfterPasswordSuccess();
    assert.equal(newTabMachine.getSnapshot().state, "IDLE");
    assert.equal(newTabMachine.getSnapshot().failedAttempts, 0);
    assert.equal(newTabMachine.getSnapshot().isFaceIdDisabled, false);
    assert.equal(local.getItem(FACE_ID_FAILURES_STORAGE_KEY), null);
    assert.equal(session.getItem(FACE_ID_FAILURES_STORAGE_KEY), null);
  });

  it("NOT_ENROLLED and AbortError NEVER increment the Face ID failure counter", async () => {
    const { env, local, session } = createMemoryStorageEnv();

    const notEnrolledMachine = createFaceIdStateMachine({
      env,
      onAuthenticated: () => undefined,
      focusPasswordField: () => undefined,
      scheduleFrame: (cb) => cb(),
      verifyFn: async () => ({
        ok: false,
        notEnrolled: true,
        errorCode: "NOT_ENROLLED",
        reason: "Chưa bật Face ID trong Cài đặt.",
      }),
    });

    // Trigger 8 times -> MUST stay at 0/5 failures and NEVER lock!
    for (let i = 0; i < 8; i += 1) {
      await notEnrolledMachine.startScan();
      const snap = notEnrolledMachine.getSnapshot();
      assert.equal(snap.state, "NOT_ENROLLED");
      assert.equal(snap.failedAttempts, 0);
      assert.equal(snap.isFaceIdDisabled, false);
      assert.equal(local.getItem(FACE_ID_FAILURES_STORAGE_KEY), null);
      assert.equal(session.getItem(FACE_ID_FAILURES_STORAGE_KEY), null);
    }

    // AbortError (e.g., Conditional UI cleanup) NEVER penalizes failure count
    const abortedMachine = createFaceIdStateMachine({
      env,
      onAuthenticated: () => undefined,
      focusPasswordField: () => undefined,
      scheduleFrame: (cb) => cb(),
      verifyFn: async () => ({
        ok: false,
        aborted: true,
        errorCode: "ABORTED",
      }),
    });
    await abortedMachine.startScan();
    assert.equal(abortedMachine.getSnapshot().failedAttempts, 0);
  });

  it("hasConfiguredOwner hides Sign-Up tab and blocks overwrite registration if local account, PIN, OR WebAuthn credential exists", async () => {
    // Case A: Fresh device -> Sign-Up allowed
    const freshStorage = new MemoryStorage();
    assert.equal(hasConfiguredOwner(freshStorage), false);
    assert.equal(canShowSignUpTab(freshStorage), true);

    const firstReg = await registerLocalOwnerAccount(
      {
        identifier: "tuananh@tanage.local",
        displayName: "Tuấn Anh",
        password: "OwnerPassword!1",
      },
      { storage: freshStorage },
    );
    assert.equal(firstReg.ok, true);
    assert.equal(hasConfiguredOwner(freshStorage), true);
    assert.equal(canShowSignUpTab(freshStorage), false);

    // Attempted Sign-Up overwrite MUST be rejected at logic layer
    const hijackAttempt = await registerLocalOwnerAccount(
      {
        identifier: "attacker@evil.com",
        displayName: "Attacker",
        password: "AttackerPassword!1",
      },
      { storage: freshStorage },
    );
    assert.equal(hijackAttempt.ok, false);

    // Case B: Device with ONLY a 4-digit backup PIN configured -> Sign-Up hidden & blocked
    const pinOnlyStorage = new MemoryStorage();
    await setLocalBackupPin("1357", { storage: pinOnlyStorage });
    assert.equal(hasConfiguredOwner(pinOnlyStorage), true);
    assert.equal(canShowSignUpTab(pinOnlyStorage), false);
    const pinBypass = await registerLocalOwnerAccount(
      {
        identifier: "bypass@evil.com",
        displayName: "Bypass",
        password: "BypassPassword!1",
      },
      { storage: pinOnlyStorage },
    );
    assert.equal(pinBypass.ok, false);

    // Case C: Device with ONLY a WebAuthn Passkey configured -> Sign-Up hidden & blocked
    const passkeyOnlyStorage = new MemoryStorage();
    saveStoredPasskey(
      {
        credentialId: "cred-owner-only",
        publicKeySpki: null,
        accountId: "owner-1",
        userName: "tuananh@tanage.local",
        displayName: "Tuấn Anh",
        createdAt: Date.now(),
      },
      passkeyOnlyStorage,
    );
    assert.equal(hasConfiguredOwner(passkeyOnlyStorage), true);
    assert.equal(canShowSignUpTab(passkeyOnlyStorage), false);
    const pkBypass = await registerLocalOwnerAccount(
      {
        identifier: "bypass@evil.com",
        displayName: "Bypass",
        password: "BypassPassword!1",
      },
      { storage: passkeyOnlyStorage },
    );
    assert.equal(pkBypass.ok, false);
  });
});
