import { createSafeId } from "../lib/safe-id";
import { sha256BytesSync } from "../lib/sha256";

/* ============================================================================
 * Tanage Crypto Vault — PBKDF2-SHA256 (120,000 rounds) + HTTP LAN Fallback,
 * Lazy Migration, Constant-Time Comparison, 4-Digit Backup PIN, Owner Lock,
 * and Reload-Resilient Brute-Force Backoff.
 *
 * SECURITY INVARIANTS:
 * 1. NEVER call `.trim()` on passwords or PINs before hashing/verifying.
 * 2. Every hash / challenge / rpIdHash comparison MUST use `constantTimeEqual`
 *    (strictly NO length short-circuit to resist timing side-channels).
 * 3. ZERO hardcoded default passwords or fallback bypass PINs.
 * ========================================================================== */

export const AUTH_PBKDF2_ITERATIONS = 120_000 as const;
export const FALLBACK_SHA256_ITERATIONS = 2_000 as const;
export const SALT_BYTE_LENGTH = 16 as const;
export const HASH_VERSION_V2 = "v2-pbkdf2" as const;

export const SECRET_LOCKOUT_THRESHOLD = 5 as const;
export const SECRET_LOCKOUT_BASE_MS = 30_000 as const; // 30 seconds
export const SECRET_LOCKOUT_MAX_MS = 15 * 60 * 1000; // 15 minutes

export const LOCAL_ACCOUNT_STORAGE_KEY = "tanage:auth:local-account" as const;
export const BACKUP_PIN_STORAGE_KEY = "tanage:auth:backup-pin" as const;
export const WEBAUTHN_CREDS_STORAGE_KEY =
  "tanage:auth:webauthn-credentials" as const;
export const SECRET_LOCKOUT_STORAGE_KEY = "tanage:auth:secret-lockout" as const;

export type KdfMode = "subtle" | "sha256-fallback";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PasswordHashMetadata {
  readonly passwordHash: string;
  readonly passwordSalt: string;
  readonly hashVersion: typeof HASH_VERSION_V2;
  readonly kdfMode: KdfMode;
  readonly kdfIterations: number;
}

export interface LocalAccountRecord extends PasswordHashMetadata {
  readonly accountId: string;
  readonly identifier: string;
  readonly displayName: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SecretLockoutState {
  readonly failedAttempts: number;
  readonly lockoutUntil: number;
}

export interface ParsedBackupPinDigest {
  readonly mode: KdfMode;
  readonly iterations: number;
  readonly saltHex: string;
  readonly hashHex: string;
}

export interface SecretVerifyOutcome {
  readonly valid: boolean;
  readonly migrated: boolean;
  readonly method?: "password" | "backup-pin";
  readonly account?: LocalAccountRecord;
  readonly lockedOut?: boolean;
  readonly retryAfterMs?: number;
  readonly failedAttempts?: number;
  readonly reason?: string;
}

export interface RegisterOwnerResult {
  readonly ok: boolean;
  readonly account?: LocalAccountRecord;
  readonly error?: string;
}

export interface ChangePasswordResult {
  readonly ok: boolean;
  readonly account?: LocalAccountRecord;
  readonly error?: string;
}

function getDefaultLocalStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function encodeUtf8(input: string): Uint8Array<ArrayBuffer> {
  if (typeof TextEncoder !== "undefined") {
    const encoded = new TextEncoder().encode(input);
    const buffer = new ArrayBuffer(encoded.byteLength);
    const copy = new Uint8Array(buffer);
    copy.set(encoded);
    return copy;
  }
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  const buffer = new ArrayBuffer(bytes.length);
  const out = new Uint8Array(buffer);
  out.set(bytes);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const len = clean.length / 2;
  const buffer = new ArrayBuffer(len);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < len; i += 1) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    out[i] = Number.isNaN(byte) ? 0 : byte;
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLength);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function generateRandomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(length);
  const out = new Uint8Array(buffer);
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
  ) {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  throw new Error(
    "CSPRNG (crypto.getRandomValues) không khả dụng trên môi trường này.",
  );
}

/**
 * Constant-time equality comparison for strings and byte arrays.
 * STRICTLY does NOT short-circuit on length mismatch to prevent timing side-channels.
 */
export function constantTimeEqual(
  a: string | Uint8Array,
  b: string | Uint8Array,
): boolean {
  const bytesA = typeof a === "string" ? encodeUtf8(a) : a;
  const bytesB = typeof b === "string" ? encodeUtf8(b) : b;
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ba = i < bytesA.length ? bytesA[i]! : 0;
    const bb = i < bytesB.length ? bytesB[i]! : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

export function isSubtleCryptoAvailable(): boolean {
  return (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.subtle !== "undefined" &&
    typeof globalThis.crypto.subtle.importKey === "function" &&
    typeof globalThis.crypto.subtle.deriveBits === "function"
  );
}

/**
 * Pure FIPS 180-4 iterative SHA-256 fallback KDF for insecure HTTP LAN development
 * when `crypto.subtle` is absent. Automatically lazily upgraded to WebCrypto PBKDF2
 * on the first successful login over HTTPS / localhost.
 */
function deriveFallbackSha256Hex(
  secret: string,
  saltHex: string,
  iterations: number,
): string {
  const secretBytes = encodeUtf8(secret);
  const saltBytes = hexToBytes(saltHex);

  const initial = new Uint8Array(saltBytes.length + 1 + secretBytes.length);
  initial.set(saltBytes, 0);
  initial[saltBytes.length] = 0x3a; // ':'
  initial.set(secretBytes, saltBytes.length + 1);

  let state = sha256BytesSync(initial);
  const roundBuf = new Uint8Array(state.length + saltBytes.length + secretBytes.length);
  const safeRounds = Math.max(1, Math.floor(iterations));

  for (let round = 1; round < safeRounds; round += 1) {
    roundBuf.set(state, 0);
    roundBuf.set(saltBytes, state.length);
    roundBuf.set(secretBytes, state.length + saltBytes.length);
    state = sha256BytesSync(roundBuf);
  }

  return bytesToHex(state);
}

async function deriveSubtlePbkdf2Hex(
  secret: string,
  saltHex: string,
  iterations: number,
): Promise<string> {
  const secretBytes = encodeUtf8(secret);
  const saltBytes = hexToBytes(saltHex);
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    "raw",
    secretBytes,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes,
      iterations: Math.max(1, Math.floor(iterations)),
    },
    keyMaterial,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

/**
 * Hashes a secret (password or PIN) using PBKDF2-SHA256 (120,000 rounds) + 16-byte random salt.
 * NEVER calls `.trim()` on `secret`.
 */
export async function hashSecretV2(
  secret: string,
  options: {
    readonly forceFallback?: boolean;
    readonly saltHex?: string;
    readonly iterations?: number;
  } = {},
): Promise<PasswordHashMetadata> {
  const saltHex =
    options.saltHex ?? bytesToHex(generateRandomBytes(SALT_BYTE_LENGTH));
  const useSubtle = !options.forceFallback && isSubtleCryptoAvailable();

  if (useSubtle) {
    try {
      const iterations = options.iterations ?? AUTH_PBKDF2_ITERATIONS;
      const hashHex = await deriveSubtlePbkdf2Hex(secret, saltHex, iterations);
      return {
        passwordHash: hashHex,
        passwordSalt: saltHex,
        hashVersion: HASH_VERSION_V2,
        kdfMode: "subtle",
        kdfIterations: iterations,
      };
    } catch {
      // Fall through to pure FIPS 180-4 SHA-256 fallback on restricted WebViews
    }
  }

  const fallbackIterations = options.iterations ?? FALLBACK_SHA256_ITERATIONS;
  const hashHex = deriveFallbackSha256Hex(secret, saltHex, fallbackIterations);
  return {
    passwordHash: hashHex,
    passwordSalt: saltHex,
    hashVersion: HASH_VERSION_V2,
    kdfMode: "sha256-fallback",
    kdfIterations: fallbackIterations,
  };
}

/**
 * Verifies a plaintext secret (WITHOUT calling `.trim()`) against stored PBKDF2 / fallback metadata
 * using `constantTimeEqual`. Supports automatic Lazy Migration from `sha256-fallback` -> `subtle`
 * (120,000 PBKDF2 rounds) once WebCrypto is available (e.g. moving from HTTP LAN to HTTPS).
 */
export async function verifySecretAgainstMetadata(
  secret: string,
  meta: PasswordHashMetadata,
  options: { readonly allowLazyMigration?: boolean } = {},
): Promise<{
  readonly valid: boolean;
  readonly migrated: boolean;
  readonly upgradedMeta?: PasswordHashMetadata;
}> {
  if (!meta.passwordSalt || !meta.passwordHash) {
    return { valid: false, migrated: false };
  }

  let candidateHex: string;
  if (meta.kdfMode === "subtle") {
    if (!isSubtleCryptoAvailable()) {
      return { valid: false, migrated: false };
    }
    try {
      candidateHex = await deriveSubtlePbkdf2Hex(
        secret,
        meta.passwordSalt,
        meta.kdfIterations,
      );
    } catch {
      return { valid: false, migrated: false };
    }
  } else if (meta.kdfMode === "sha256-fallback") {
    candidateHex = deriveFallbackSha256Hex(
      secret,
      meta.passwordSalt,
      meta.kdfIterations,
    );
  } else {
    return { valid: false, migrated: false };
  }

  const isMatch = constantTimeEqual(candidateHex, meta.passwordHash);
  if (!isMatch) {
    return { valid: false, migrated: false };
  }

  const shouldMigrate =
    (options.allowLazyMigration ?? true) &&
    meta.kdfMode === "sha256-fallback" &&
    isSubtleCryptoAvailable();

  if (shouldMigrate) {
    const upgradedMeta = await hashSecretV2(secret, { forceFallback: false });
    if (upgradedMeta.kdfMode === "subtle") {
      return {
        valid: true,
        migrated: true,
        upgradedMeta,
      };
    }
  }

  return { valid: true, migrated: false };
}

/* ============================================================================
 * 4-Digit Optional Backup PIN (`pbkdf2_v2$<mode>$<iterations>$<salt>$<hash>`)
 * ========================================================================== */

export function isValidFourDigitPin(pin: string): boolean {
  return /^\d{4}$/.test(pin);
}

export async function createBackupPinDigest(
  pin: string,
  options: { readonly forceFallback?: boolean } = {},
): Promise<string> {
  if (!isValidFourDigitPin(pin)) {
    throw new Error("Mã PIN dự phòng phải gồm đúng 4 chữ số.");
  }
  const meta = await hashSecretV2(pin, options);
  return `pbkdf2_v2$${meta.kdfMode}$${meta.kdfIterations}$${meta.passwordSalt}$${meta.passwordHash}`;
}

export function parseBackupPinDigest(digest: string): ParsedBackupPinDigest | null {
  const parts = digest.split("$");
  if (parts.length !== 5 || parts[0] !== "pbkdf2_v2") {
    return null;
  }
  const mode = parts[1];
  if (mode !== "subtle" && mode !== "sha256-fallback") {
    return null;
  }
  const iterations = Number.parseInt(parts[2] ?? "", 10);
  const saltHex = parts[3] ?? "";
  const hashHex = parts[4] ?? "";
  if (
    !Number.isFinite(iterations) ||
    iterations <= 0 ||
    saltHex.length < 16 ||
    hashHex.length !== 64
  ) {
    return null;
  }
  return { mode, iterations, saltHex, hashHex };
}

export async function verifyBackupPinDigest(
  pin: string,
  digest: string,
  options: { readonly allowLazyMigration?: boolean } = {},
): Promise<{
  readonly valid: boolean;
  readonly migrated: boolean;
  readonly upgradedDigest?: string;
}> {
  if (!isValidFourDigitPin(pin)) {
    return { valid: false, migrated: false };
  }
  const parsed = parseBackupPinDigest(digest);
  if (!parsed) {
    return { valid: false, migrated: false };
  }
  const result = await verifySecretAgainstMetadata(
    pin,
    {
      passwordHash: parsed.hashHex,
      passwordSalt: parsed.saltHex,
      hashVersion: HASH_VERSION_V2,
      kdfMode: parsed.mode,
      kdfIterations: parsed.iterations,
    },
    options,
  );
  if (!result.valid) {
    return { valid: false, migrated: false };
  }
  if (result.migrated && result.upgradedMeta) {
    const upgradedDigest = `pbkdf2_v2$${result.upgradedMeta.kdfMode}$${result.upgradedMeta.kdfIterations}$${result.upgradedMeta.passwordSalt}$${result.upgradedMeta.passwordHash}`;
    return { valid: true, migrated: true, upgradedDigest };
  }
  return { valid: true, migrated: false };
}

/* ============================================================================
 * Brute-Force Lockout (`SecretLockoutState` persisted in localStorage across F5)
 * Attempt 5 -> 30s, 6 -> 60s, 7 -> 120s, 8 -> 240s, ... capped at 15 min.
 * ========================================================================== */

export function computeSecretLockoutDurationMs(failedAttempts: number): number {
  if (failedAttempts < SECRET_LOCKOUT_THRESHOLD) {
    return 0;
  }
  const exponent = failedAttempts - SECRET_LOCKOUT_THRESHOLD;
  const raw = SECRET_LOCKOUT_BASE_MS * Math.pow(2, exponent);
  return Math.min(SECRET_LOCKOUT_MAX_MS, Math.round(raw));
}

export function getSecretLockoutState(
  storage: StorageLike | null = getDefaultLocalStorage(),
): SecretLockoutState {
  if (!storage) return { failedAttempts: 0, lockoutUntil: 0 };
  try {
    const raw = storage.getItem(SECRET_LOCKOUT_STORAGE_KEY);
    if (!raw) return { failedAttempts: 0, lockoutUntil: 0 };
    const parsed = JSON.parse(raw) as Partial<SecretLockoutState>;
    const failedAttempts =
      typeof parsed.failedAttempts === "number" &&
      Number.isFinite(parsed.failedAttempts) &&
      parsed.failedAttempts > 0
        ? Math.floor(parsed.failedAttempts)
        : 0;
    const lockoutUntil =
      typeof parsed.lockoutUntil === "number" &&
      Number.isFinite(parsed.lockoutUntil) &&
      parsed.lockoutUntil > 0
        ? Math.floor(parsed.lockoutUntil)
        : 0;
    return { failedAttempts, lockoutUntil };
  } catch {
    return { failedAttempts: 0, lockoutUntil: 0 };
  }
}

export function getSecretLockoutRemainingMs(
  now = Date.now(),
  storage: StorageLike | null = getDefaultLocalStorage(),
): number {
  const state = getSecretLockoutState(storage);
  return Math.max(0, state.lockoutUntil - now);
}

export function recordSecretFailure(
  now = Date.now(),
  storage: StorageLike | null = getDefaultLocalStorage(),
): SecretLockoutState {
  const prev = getSecretLockoutState(storage);
  const failedAttempts = prev.failedAttempts + 1;
  const durationMs = computeSecretLockoutDurationMs(failedAttempts);
  const lockoutUntil = durationMs > 0 ? now + durationMs : prev.lockoutUntil;
  const next: SecretLockoutState = { failedAttempts, lockoutUntil };
  try {
    storage?.setItem(SECRET_LOCKOUT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage write restriction
  }
  return next;
}

export function clearSecretLockout(
  storage: StorageLike | null = getDefaultLocalStorage(),
): void {
  try {
    storage?.removeItem(SECRET_LOCKOUT_STORAGE_KEY);
  } catch {
    // Ignore storage write restriction
  }
}

/* ============================================================================
 * Local Owner Account, Backup PIN & Sign-Up Bypass Guard (`hasConfiguredOwner`)
 * ========================================================================== */

export function normalizeAccountIdentifier(identifier: string): string {
  return identifier.trim().toLowerCase();
}

export function getLocalAccount(
  storage: StorageLike | null = getDefaultLocalStorage(),
): LocalAccountRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LOCAL_ACCOUNT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalAccountRecord>;
    if (
      typeof parsed.accountId !== "string" ||
      parsed.accountId.length === 0 ||
      typeof parsed.identifier !== "string" ||
      typeof parsed.displayName !== "string" ||
      typeof parsed.passwordHash !== "string" ||
      parsed.passwordHash.length !== 64 ||
      typeof parsed.passwordSalt !== "string" ||
      parsed.passwordSalt.length < 16 ||
      parsed.hashVersion !== HASH_VERSION_V2 ||
      (parsed.kdfMode !== "subtle" && parsed.kdfMode !== "sha256-fallback") ||
      typeof parsed.kdfIterations !== "number"
    ) {
      return null;
    }
    return parsed as LocalAccountRecord;
  } catch {
    return null;
  }
}

function saveLocalAccount(
  account: LocalAccountRecord,
  storage: StorageLike | null = getDefaultLocalStorage(),
): void {
  storage?.setItem(LOCAL_ACCOUNT_STORAGE_KEY, JSON.stringify(account));
}

export function getStoredBackupPinDigest(
  storage: StorageLike | null = getDefaultLocalStorage(),
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(BACKUP_PIN_STORAGE_KEY);
    if (!raw || !parseBackupPinDigest(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function hasBackupPin(
  storage: StorageLike | null = getDefaultLocalStorage(),
): boolean {
  return getStoredBackupPinDigest(storage) !== null;
}

export function hasStoredWebAuthnCredentials(
  storage: StorageLike | null = getDefaultLocalStorage(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(WEBAUTHN_CREDS_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

/**
 * Closes the Sign-Up Tab Bypass vulnerability:
 * Returns true if the device ALREADY has ANY configured owner credential
 * (local password account, backup 4-digit PIN, OR hardware WebAuthn credential).
 * When true, UI MUST hide the Sign-Up tab and logic MUST reject overwriting registration.
 */
export function hasConfiguredOwner(
  storage: StorageLike | null = getDefaultLocalStorage(),
): boolean {
  return (
    getLocalAccount(storage) !== null ||
    hasBackupPin(storage) ||
    hasStoredWebAuthnCredentials(storage)
  );
}

export function canShowSignUpTab(
  storage: StorageLike | null = getDefaultLocalStorage(),
): boolean {
  return !hasConfiguredOwner(storage);
}

export async function registerLocalOwnerAccount(
  input: {
    readonly identifier: string;
    readonly displayName: string;
    readonly password: string;
  },
  options: {
    readonly storage?: StorageLike | null;
    readonly forceFallback?: boolean;
    readonly now?: number;
  } = {},
): Promise<RegisterOwnerResult> {
  const storage = options.storage ?? getDefaultLocalStorage();

  // Strict logic-layer guard closing Sign-Up Tab Bypass
  if (hasConfiguredOwner(storage)) {
    return {
      ok: false,
      error:
        "Thiết bị đã có tài khoản chủ sở hữu. Không thể đăng ký ghi đè — hãy đăng nhập hoặc khôi phục gốc 2 bước.",
    };
  }

  const normalizedId = normalizeAccountIdentifier(input.identifier);
  if (!normalizedId || normalizedId.length < 3) {
    return {
      ok: false,
      error: "Vui lòng nhập email hoặc tên đăng nhập hợp lệ (tối thiểu 3 ký tự).",
    };
  }

  // NEVER trim password before checking length or hashing
  if (input.password.length < 6) {
    return {
      ok: false,
      error: "Mật khẩu cần tối thiểu 6 ký tự.",
    };
  }

  const displayName =
    input.displayName.trim().slice(0, 60) ||
    normalizedId.split("@")[0] ||
    "Chủ sở hữu";

  const hashMeta = await hashSecretV2(input.password, {
    forceFallback: options.forceFallback,
  });
  const now = options.now ?? Date.now();
  const account: LocalAccountRecord = {
    accountId: createSafeId("owner"),
    identifier: normalizedId,
    displayName,
    ...hashMeta,
    createdAt: now,
    updatedAt: now,
  };

  saveLocalAccount(account, storage);
  clearSecretLockout(storage);

  return { ok: true, account };
}

/**
 * Verifies local password (or optional 4-digit backup PIN from the main Login screen).
 * Enforces persistent brute-force lockout and automatic Lazy Migration to WebCrypto PBKDF2.
 * NEVER calls `.trim()` on `secret`.
 */
export async function verifyLocalOwnerSecret(
  secret: string,
  options: {
    readonly identifier?: string;
    readonly allowBackupPin?: boolean;
    readonly storage?: StorageLike | null;
    readonly now?: number;
  } = {},
): Promise<SecretVerifyOutcome> {
  const storage = options.storage ?? getDefaultLocalStorage();
  const now = options.now ?? Date.now();

  const remainingLockMs = getSecretLockoutRemainingMs(now, storage);
  if (remainingLockMs > 0) {
    const state = getSecretLockoutState(storage);
    return {
      valid: false,
      migrated: false,
      lockedOut: true,
      retryAfterMs: remainingLockMs,
      failedAttempts: state.failedAttempts,
      reason: `Tạm khóa do nhập sai nhiều lần. Vui lòng thử lại sau ${Math.ceil(remainingLockMs / 1000)} giây.`,
    };
  }

  const account = getLocalAccount(storage);
  if (!account && !hasBackupPin(storage)) {
    return {
      valid: false,
      migrated: false,
      reason: "Thiết bị chưa thiết lập tài khoản cục bộ.",
    };
  }

  if (
    account &&
    typeof options.identifier === "string" &&
    options.identifier.trim().length > 0
  ) {
    const normalizedInput = normalizeAccountIdentifier(options.identifier);
    if (!constantTimeEqual(normalizedInput, account.identifier)) {
      const nextLock = recordSecretFailure(now, storage);
      const retryAfterMs = Math.max(0, nextLock.lockoutUntil - now);
      return {
        valid: false,
        migrated: false,
        lockedOut: retryAfterMs > 0,
        retryAfterMs,
        failedAttempts: nextLock.failedAttempts,
        reason:
          retryAfterMs > 0
            ? `Sai quá ${SECRET_LOCKOUT_THRESHOLD} lần. Tạm khóa ${Math.ceil(retryAfterMs / 1000)} giây.`
            : "Tài khoản hoặc mật khẩu không chính xác.",
      };
    }
  }

  // 1. Verify against primary PBKDF2 password record (WITHOUT `.trim()`)
  if (account) {
    const pwRes = await verifySecretAgainstMetadata(secret, account, {
      allowLazyMigration: true,
    });
    if (pwRes.valid) {
      let finalAccount = account;
      if (pwRes.migrated && pwRes.upgradedMeta) {
        finalAccount = {
          ...account,
          ...pwRes.upgradedMeta,
          updatedAt: now,
        };
        saveLocalAccount(finalAccount, storage);
      }
      clearSecretLockout(storage);
      return {
        valid: true,
        migrated: pwRes.migrated,
        method: "password",
        account: finalAccount,
      };
    }
  }

  // 2. Optionally allow unlocking via 4-digit backup PIN directly from main Login screen
  if ((options.allowBackupPin ?? true) && isValidFourDigitPin(secret)) {
    const pinDigest = getStoredBackupPinDigest(storage);
    if (pinDigest) {
      const pinRes = await verifyBackupPinDigest(secret, pinDigest, {
        allowLazyMigration: true,
      });
      if (pinRes.valid) {
        if (pinRes.migrated && pinRes.upgradedDigest) {
          storage?.setItem(BACKUP_PIN_STORAGE_KEY, pinRes.upgradedDigest);
        }
        clearSecretLockout(storage);
        return {
          valid: true,
          migrated: pinRes.migrated,
          method: "backup-pin",
          account: account ?? undefined,
        };
      }
    }
  }

  const nextLock = recordSecretFailure(now, storage);
  const retryAfterMs = Math.max(0, nextLock.lockoutUntil - now);
  return {
    valid: false,
    migrated: false,
    lockedOut: retryAfterMs > 0,
    retryAfterMs,
    failedAttempts: nextLock.failedAttempts,
    reason:
      retryAfterMs > 0
        ? `Nhập sai ${nextLock.failedAttempts} lần. Tạm khóa ${Math.ceil(retryAfterMs / 1000)} giây.`
        : "Mật khẩu hoặc mã PIN không chính xác.",
  };
}

export async function verifyLocalBackupPin(
  pin: string,
  options: {
    readonly storage?: StorageLike | null;
    readonly now?: number;
  } = {},
): Promise<SecretVerifyOutcome> {
  const storage = options.storage ?? getDefaultLocalStorage();
  const now = options.now ?? Date.now();

  const remainingLockMs = getSecretLockoutRemainingMs(now, storage);
  if (remainingLockMs > 0) {
    const state = getSecretLockoutState(storage);
    return {
      valid: false,
      migrated: false,
      lockedOut: true,
      retryAfterMs: remainingLockMs,
      failedAttempts: state.failedAttempts,
      reason: `Tạm khóa do nhập sai nhiều lần. Thử lại sau ${Math.ceil(remainingLockMs / 1000)} giây.`,
    };
  }

  const pinDigest = getStoredBackupPinDigest(storage);
  if (!pinDigest) {
    return {
      valid: false,
      migrated: false,
      reason: "Chưa thiết lập mã PIN 4 số dự phòng.",
    };
  }

  const pinRes = await verifyBackupPinDigest(pin, pinDigest, {
    allowLazyMigration: true,
  });
  if (pinRes.valid) {
    if (pinRes.migrated && pinRes.upgradedDigest) {
      storage?.setItem(BACKUP_PIN_STORAGE_KEY, pinRes.upgradedDigest);
    }
    clearSecretLockout(storage);
    return {
      valid: true,
      migrated: pinRes.migrated,
      method: "backup-pin",
      account: getLocalAccount(storage) ?? undefined,
    };
  }

  const nextLock = recordSecretFailure(now, storage);
  const retryAfterMs = Math.max(0, nextLock.lockoutUntil - now);
  return {
    valid: false,
    migrated: false,
    lockedOut: retryAfterMs > 0,
    retryAfterMs,
    failedAttempts: nextLock.failedAttempts,
    reason:
      retryAfterMs > 0
        ? `Nhập sai ${nextLock.failedAttempts} lần. Tạm khóa ${Math.ceil(retryAfterMs / 1000)} giây.`
        : "Mã PIN 4 số không chính xác.",
  };
}

export async function setLocalBackupPin(
  pin: string,
  options: {
    readonly storage?: StorageLike | null;
    readonly forceFallback?: boolean;
  } = {},
): Promise<string> {
  const storage = options.storage ?? getDefaultLocalStorage();
  const digest = await createBackupPinDigest(pin, {
    forceFallback: options.forceFallback,
  });
  storage?.setItem(BACKUP_PIN_STORAGE_KEY, digest);
  return digest;
}

export function removeLocalBackupPin(
  storage: StorageLike | null = getDefaultLocalStorage(),
): void {
  try {
    storage?.removeItem(BACKUP_PIN_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Changes local owner password in-place while preserving 100% of user data.
 * Does NOT require `.trim()`; supports both authenticated password change (e.g., after
 * unlocking via Face ID / backup PIN) and verified current-password change.
 */
export async function changeLocalOwnerPassword(
  input: {
    readonly newPassword: string;
    readonly currentPassword?: string;
    readonly requireCurrentPassword?: boolean;
  },
  options: {
    readonly storage?: StorageLike | null;
    readonly now?: number;
  } = {},
): Promise<ChangePasswordResult> {
  const storage = options.storage ?? getDefaultLocalStorage();
  const account = getLocalAccount(storage);
  if (!account) {
    return {
      ok: false,
      error: "Không tìm thấy tài khoản cục bộ trên thiết bị này.",
    };
  }

  if (input.newPassword.length < 6) {
    return {
      ok: false,
      error: "Mật khẩu mới cần tối thiểu 6 ký tự.",
    };
  }

  if (input.requireCurrentPassword && typeof input.currentPassword === "string") {
    const verifyRes = await verifySecretAgainstMetadata(
      input.currentPassword,
      account,
      { allowLazyMigration: false },
    );
    if (!verifyRes.valid) {
      return {
        ok: false,
        error: "Mật khẩu hiện tại không đúng.",
      };
    }
  }

  const nextMeta = await hashSecretV2(input.newPassword);
  const updated: LocalAccountRecord = {
    ...account,
    ...nextMeta,
    updatedAt: options.now ?? Date.now(),
  };
  saveLocalAccount(updated, storage);
  clearSecretLockout(storage);
  return { ok: true, account: updated };
}

export function updateLocalOwnerDisplayName(
  displayName: string,
  storage: StorageLike | null = getDefaultLocalStorage(),
): LocalAccountRecord | null {
  const account = getLocalAccount(storage);
  if (!account) return null;
  const cleaned = displayName.trim().slice(0, 60) || account.displayName;
  const updated: LocalAccountRecord = {
    ...account,
    displayName: cleaned,
    updatedAt: Date.now(),
  };
  saveLocalAccount(updated, storage);
  return updated;
}

/**
 * Wipes ALL local auth credentials (account, backup PIN, passkeys, lockout state).
 * Invoked ONLY by the 2-step Factory Reset (`XOA` confirmation).
 */
export function wipeLocalAuthVault(
  storage: StorageLike | null = getDefaultLocalStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(LOCAL_ACCOUNT_STORAGE_KEY);
    storage.removeItem(BACKUP_PIN_STORAGE_KEY);
    storage.removeItem(WEBAUTHN_CREDS_STORAGE_KEY);
    storage.removeItem(SECRET_LOCKOUT_STORAGE_KEY);
  } catch {
    // Ignore storage restriction
  }
}
