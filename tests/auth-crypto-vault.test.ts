import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTH_PBKDF2_ITERATIONS,
  FALLBACK_SHA256_ITERATIONS,
  HASH_VERSION_V2,
  computeSecretLockoutDurationMs,
  constantTimeEqual,
  createBackupPinDigest,
  getLocalAccount,
  getSecretLockoutState,
  getStoredBackupPinDigest,
  hashSecretV2,
  parseBackupPinDigest,
  registerLocalOwnerAccount,
  setLocalBackupPin,
  verifyBackupPinDigest,
  verifyLocalBackupPin,
  verifyLocalOwnerSecret,
  verifySecretAgainstMetadata,
} from "../src/auth/cryptoVault";
import { MemoryStorage } from "./test-helpers";

describe("1. CryptoVault: PBKDF2-SHA256, Lazy Migration, No .trim(), constantTimeEqual & Brute-Force", () => {
  it("hashes password using PBKDF2-SHA256 (120,000 iterations) with unique 16-byte random salt", async () => {
    const h1 = await hashSecretV2("Tanage#2026!");
    const h2 = await hashSecretV2("Tanage#2026!");

    assert.equal(h1.hashVersion, HASH_VERSION_V2);
    assert.equal(h1.kdfMode, "subtle");
    assert.equal(h1.kdfIterations, AUTH_PBKDF2_ITERATIONS);
    assert.equal(h1.passwordSalt.length, 32); // 16 random bytes -> 32 hex chars
    assert.equal(h1.passwordHash.length, 64); // 32 bytes -> 64 hex chars
    assert.notEqual(h1.passwordSalt, h2.passwordSalt);
    assert.notEqual(h1.passwordHash, h2.passwordHash);

    const ok = await verifySecretAgainstMetadata("Tanage#2026!", h1);
    assert.equal(ok.valid, true);
    assert.equal(ok.migrated, false);

    const wrong = await verifySecretAgainstMetadata("Tanage#2026?", h1);
    assert.equal(wrong.valid, false);
  });

  it("STRICTLY NEVER calls .trim() on passwords before hashing or verifying", async () => {
    const storage = new MemoryStorage();
    const secretWithSpaces = "  My Secret Pass  ";

    const reg = await registerLocalOwnerAccount(
      {
        identifier: "owner@tanage.local",
        displayName: "Tuấn Anh",
        password: secretWithSpaces,
      },
      { storage },
    );
    assert.equal(reg.ok, true);

    // Trimmed version MUST FAIL
    const trimmedAttempt = await verifyLocalOwnerSecret("My Secret Pass", {
      storage,
    });
    assert.equal(trimmedAttempt.valid, false);

    // Leading-space-only stripped MUST FAIL
    const partialAttempt = await verifyLocalOwnerSecret("My Secret Pass  ", {
      storage,
    });
    assert.equal(partialAttempt.valid, false);

    // Exact whitespace preserved MUST SUCCEED
    const exactAttempt = await verifyLocalOwnerSecret(secretWithSpaces, {
      storage,
    });
    assert.equal(exactAttempt.valid, true);
    assert.equal(exactAttempt.method, "password");
  });

  it("supports HTTP LAN SHA-256 fallback (2,000 rounds) and automatically Lazy-Migrates to WebCrypto PBKDF2 on HTTPS", async () => {
    const storage = new MemoryStorage();

    // Simulate registration on insecure HTTP LAN (forceFallback = true)
    const reg = await registerLocalOwnerAccount(
      {
        identifier: "lan-owner@tanage.local",
        displayName: "Tuấn Anh",
        password: "LanPassword!99",
      },
      { storage, forceFallback: true },
    );
    assert.equal(reg.ok, true);
    assert.equal(reg.account?.kdfMode, "sha256-fallback");
    assert.equal(reg.account?.kdfIterations, FALLBACK_SHA256_ITERATIONS);

    // Verify on HTTPS/WebCrypto environment -> MUST pass AND upgrade persisted record
    const loginRes = await verifyLocalOwnerSecret("LanPassword!99", { storage });
    assert.equal(loginRes.valid, true);
    assert.equal(loginRes.migrated, true);
    assert.equal(loginRes.account?.kdfMode, "subtle");
    assert.equal(loginRes.account?.kdfIterations, AUTH_PBKDF2_ITERATIONS);

    const storedAfter = getLocalAccount(storage);
    assert.equal(storedAfter?.kdfMode, "subtle");
    assert.equal(storedAfter?.kdfIterations, AUTH_PBKDF2_ITERATIONS);
    assert.notEqual(storedAfter?.passwordSalt, reg.account?.passwordSalt);

    // Subsequent login works against newly migrated WebCrypto PBKDF2 record
    const secondLogin = await verifyLocalOwnerSecret("LanPassword!99", {
      storage,
    });
    assert.equal(secondLogin.valid, true);
    assert.equal(secondLogin.migrated, false);
  });

  it("constantTimeEqual compares strings and Uint8Arrays without short-circuiting on length mismatch", () => {
    assert.equal(constantTimeEqual("abcdef1234", "abcdef1234"), true);
    assert.equal(constantTimeEqual("abcdef1234", "abcdef1235"), false);
    assert.equal(constantTimeEqual("short", "much-longer-string"), false);
    assert.equal(constantTimeEqual("prefix", "prefix-extra"), false);
    assert.equal(constantTimeEqual("", "a"), false);
    assert.equal(constantTimeEqual("", ""), true);

    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    const c = new Uint8Array([1, 2, 3, 5]);
    const d = new Uint8Array([1, 2, 3, 4, 0]);
    assert.equal(constantTimeEqual(a, b), true);
    assert.equal(constantTimeEqual(a, c), false);
    assert.equal(constantTimeEqual(a, d), false);
  });

  it("stores optional 4-digit backup PIN as pbkdf2_v2$<mode>$<iterations>$<salt>$<hash> and lazy-migrates", async () => {
    const storage = new MemoryStorage();

    // Create fallback digest on HTTP LAN
    const fallbackDigest = await setLocalBackupPin("2612", {
      storage,
      forceFallback: true,
    });
    assert.match(
      fallbackDigest,
      /^pbkdf2_v2\$sha256-fallback\$2000\$[0-9a-f]{32}\$[0-9a-f]{64}$/,
    );
    const parsed = parseBackupPinDigest(fallbackDigest);
    assert.ok(parsed);
    assert.equal(parsed.mode, "sha256-fallback");
    assert.equal(parsed.iterations, 2000);

    // Wrong PIN fails
    const wrong = await verifyBackupPinDigest("9999", fallbackDigest);
    assert.equal(wrong.valid, false);

    // Correct PIN passes and lazy-migrates stored digest to subtle 120,000
    const res = await verifyLocalBackupPin("2612", { storage });
    assert.equal(res.valid, true);
    assert.equal(res.migrated, true);
    assert.equal(res.method, "backup-pin");

    const upgradedDigest = getStoredBackupPinDigest(storage);
    assert.ok(upgradedDigest);
    assert.match(
      upgradedDigest,
      /^pbkdf2_v2\$subtle\$120000\$[0-9a-f]{32}\$[0-9a-f]{64}$/,
    );

    // Also verifies backup PIN directly from main Login screen secret verifier
    const fromMainLogin = await verifyLocalOwnerSecret("2612", {
      storage,
      allowBackupPin: true,
    });
    assert.equal(fromMainLogin.valid, true);
    assert.equal(fromMainLogin.method, "backup-pin");
  });

  it("enforces exponential brute-force lockout (30s -> 60s -> 120s -> 240s -> max 15m) from 5th wrong attempt and persists across reload", async () => {
    assert.equal(computeSecretLockoutDurationMs(1), 0);
    assert.equal(computeSecretLockoutDurationMs(4), 0);
    assert.equal(computeSecretLockoutDurationMs(5), 30_000);
    assert.equal(computeSecretLockoutDurationMs(6), 60_000);
    assert.equal(computeSecretLockoutDurationMs(7), 120_000);
    assert.equal(computeSecretLockoutDurationMs(8), 240_000);
    assert.equal(computeSecretLockoutDurationMs(9), 480_000);
    assert.equal(computeSecretLockoutDurationMs(10), 900_000); // 15 min cap
    assert.equal(computeSecretLockoutDurationMs(20), 900_000); // stays capped at 15 min

    const storage = new MemoryStorage();
    await registerLocalOwnerAccount(
      {
        identifier: "owner@tanage.local",
        displayName: "Owner",
        password: "CorrectPassword123",
      },
      { storage },
    );

    let now = 1_700_000_000_000;

    // 4 wrong attempts -> no lockout yet
    for (let i = 1; i <= 4; i += 1) {
      const res = await verifyLocalOwnerSecret("wrong-pass", { storage, now });
      assert.equal(res.valid, false);
      assert.equal(res.lockedOut, false);
      assert.equal(res.failedAttempts, i);
    }

    // 5th wrong attempt -> 30s lockout persisted in storage
    const fifth = await verifyLocalOwnerSecret("wrong-pass", { storage, now });
    assert.equal(fifth.valid, false);
    assert.equal(fifth.lockedOut, true);
    assert.equal(fifth.retryAfterMs, 30_000);

    // Even the CORRECT password is blocked during lockout (simulating F5 reload reading same storage)
    const persistedState = getSecretLockoutState(storage);
    assert.equal(persistedState.failedAttempts, 5);
    assert.equal(persistedState.lockoutUntil, now + 30_000);

    const blockedCorrect = await verifyLocalOwnerSecret("CorrectPassword123", {
      storage,
      now: now + 10_000,
    });
    assert.equal(blockedCorrect.valid, false);
    assert.equal(blockedCorrect.lockedOut, true);
    assert.equal(blockedCorrect.retryAfterMs, 20_000);

    // Advance past 30s, wrong attempt #6 -> 60s lockout
    now += 31_000;
    const sixth = await verifyLocalOwnerSecret("wrong-pass", { storage, now });
    assert.equal(sixth.lockedOut, true);
    assert.equal(sixth.retryAfterMs, 60_000);

    // Advance past 60s, correct password succeeds and clears lockout
    now += 61_000;
    const unlocked = await verifyLocalOwnerSecret("CorrectPassword123", {
      storage,
      now,
    });
    assert.equal(unlocked.valid, true);
    assert.equal(getSecretLockoutState(storage).failedAttempts, 0);
  });

  it("supports creating backup PIN directly without default hardcoded fallback passwords", async () => {
    const digest = await createBackupPinDigest("0409");
    const ok = await verifyBackupPinDigest("0409", digest);
    assert.equal(ok.valid, true);
    // Old legacy default PIN must NEVER work
    const legacy = await verifyBackupPinDigest("2612", digest);
    assert.equal(legacy.valid, false);
  });
});
