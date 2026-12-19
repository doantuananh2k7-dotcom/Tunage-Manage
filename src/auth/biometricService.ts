import {
  WEBAUTHN_CREDS_STORAGE_KEY,
  base64UrlToBytes,
  bytesToBase64Url,
  constantTimeEqual,
  encodeUtf8,
  generateRandomBytes,
} from "./cryptoVault";
import type { StorageLike } from "./cryptoVault";
import { sha256BytesSync } from "../lib/sha256";

/* ============================================================================
 * Tanage Hardware Biometrics Service (WebAuthn Privacy-First)
 *
 * STRICT INVARIANTS:
 * 1. ZERO web camera (`getUserMedia`), ZERO face-recognition models / CDN loads.
 *    Uses ONLY OS-native WebAuthn Platform Authenticator (Face ID / Touch ID /
 *    Windows Hello / Android Biometrics).
 * 2. Strict 4-layer verification on every assertion:
 *    (L1) Credential ID matches a credential registered on this device.
 *    (L2) `authenticatorData` (>= 37 bytes): `rpIdHash` matches `SHA-256(hostname)`
 *         via `constantTimeEqual`, AND flags byte satisfies UP (0x01) AND UV (0x04).
 *    (L3) `clientDataJSON`: `type === 'webauthn.get'`, `origin === window.location.origin`,
 *         and `challenge` matches `expectedChallengeB64` via `constantTimeEqual`.
 *    (L4) If `publicKeySpki` is stored, cryptographically verifies hardware `signature`
 *         over `authenticatorData || SHA-256(clientDataJSON)` using `crypto.subtle.verify`
 *         (DER ECDSA -> IEEE P1363 64-byte for ES256, RSASSA-PKCS1-v1_5 for RS256).
 * ========================================================================== */

export const WEBAUTHN_RP_NAME = "Tanage" as const;
export const COSE_ALG_ES256 = -7 as const;
export const COSE_ALG_RS256 = -257 as const;

export interface StoredWebAuthnCredential {
  readonly credentialId: string;
  readonly publicKeySpki: string | null;
  readonly publicKeyAlgorithm?: number;
  readonly accountId: string;
  readonly userName: string;
  readonly displayName: string;
  readonly createdAt: number;
}

export interface BiometricCapability {
  readonly supported: boolean;
  readonly secureContext: boolean;
  readonly platformAuthenticatorAvailable: boolean;
  readonly conditionalMediationAvailable: boolean;
  readonly enrolled: boolean;
  readonly enrolledCount: number;
  readonly label: string;
  readonly reason: string | null;
}

export interface RegisterPasskeyInput {
  readonly accountId: string;
  readonly userName: string;
  readonly displayName: string;
  readonly rpId?: string;
  readonly storage?: StorageLike | null;
}

export interface RegisterPasskeyResult {
  readonly ok: boolean;
  readonly credential?: StoredWebAuthnCredential;
  readonly error?: string;
}

export interface VerifyWebAuthnAssertionInput {
  readonly returnedCredId: string;
  readonly authenticatorData: Uint8Array;
  readonly clientDataJSON: Uint8Array;
  readonly signature: Uint8Array;
  readonly expectedRpId: string;
  readonly expectedOrigin: string;
  readonly expectedChallengeB64: string;
  readonly storedCreds: readonly StoredWebAuthnCredential[];
}

export interface VerifyWebAuthnAssertionResult {
  readonly ok: boolean;
  readonly credential?: StoredWebAuthnCredential;
  readonly failedLayer?: 1 | 2 | 3 | 4;
  readonly errorCode?:
    | "UNKNOWN_CREDENTIAL"
    | "AUTH_DATA_TOO_SHORT"
    | "RP_ID_HASH_MISMATCH"
    | "USER_PRESENCE_MISSING"
    | "USER_VERIFICATION_MISSING"
    | "CLIENT_DATA_INVALID"
    | "TYPE_MISMATCH"
    | "ORIGIN_MISMATCH"
    | "CHALLENGE_MISMATCH"
    | "SIGNATURE_INVALID"
    | "CRYPTO_UNAVAILABLE";
  readonly reason?: string;
}

export interface VerifyFaceIdDetailedOptions {
  readonly mediation?: CredentialMediationRequirement;
  readonly signal?: AbortSignal;
  readonly storage?: StorageLike | null;
}

export interface VerifyFaceIdDetailedResult {
  readonly ok: boolean;
  readonly credential?: StoredWebAuthnCredential;
  readonly notEnrolled?: boolean;
  readonly aborted?: boolean;
  readonly unsupported?: boolean;
  readonly errorCode?: string;
  readonly reason?: string;
}

function getDefaultLocalStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function detectBiometricHardwareLabel(): string {
  if (typeof navigator === "undefined") return "Face ID / Sinh trắc học";
  const ua = navigator.userAgent;
  if (/iPhone|iPad/i.test(ua)) return "Face ID / Touch ID";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Touch ID";
  if (/Windows/i.test(ua)) return "Windows Hello";
  if (/Android/i.test(ua)) return "Sinh trắc học thiết bị";
  return "Face ID / Passkey";
}

function isRawIpHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!clean) return false;
  if (clean.includes(":")) return true;
  const parts = clean.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number.parseInt(part, 10);
    return n >= 0 && n <= 255;
  });
}

/* ============================================================================
 * Stored Local Hardware Passkeys CRUD
 * ========================================================================== */

export function getStoredPasskeys(
  storage: StorageLike | null = getDefaultLocalStorage(),
): StoredWebAuthnCredential[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(WEBAUTHN_CREDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is StoredWebAuthnCredential => {
      if (typeof item !== "object" || item === null) return false;
      const c = item as Partial<StoredWebAuthnCredential>;
      return (
        typeof c.credentialId === "string" &&
        c.credentialId.length > 0 &&
        (c.publicKeySpki === null || typeof c.publicKeySpki === "string") &&
        typeof c.accountId === "string" &&
        typeof c.userName === "string" &&
        typeof c.displayName === "string" &&
        typeof c.createdAt === "number"
      );
    });
  } catch {
    return [];
  }
}

export function saveStoredPasskey(
  cred: StoredWebAuthnCredential,
  storage: StorageLike | null = getDefaultLocalStorage(),
): StoredWebAuthnCredential[] {
  const existing = getStoredPasskeys(storage).filter(
    (item) => !constantTimeEqual(item.credentialId, cred.credentialId),
  );
  const next = [...existing, cred];
  try {
    storage?.setItem(WEBAUTHN_CREDS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage write restriction
  }
  invalidateCapabilityCache();
  return next;
}

export function removeStoredPasskeys(
  accountId?: string,
  storage: StorageLike | null = getDefaultLocalStorage(),
): void {
  if (!storage) return;
  try {
    if (!accountId) {
      storage.removeItem(WEBAUTHN_CREDS_STORAGE_KEY);
    } else {
      const remaining = getStoredPasskeys(storage).filter(
        (item) => item.accountId !== accountId,
      );
      if (remaining.length === 0) {
        storage.removeItem(WEBAUTHN_CREDS_STORAGE_KEY);
      } else {
        storage.setItem(WEBAUTHN_CREDS_STORAGE_KEY, JSON.stringify(remaining));
      }
    }
  } catch {
    // Ignore storage restriction
  }
  invalidateCapabilityCache();
}

export function hasEnrolledFaceIdPasskey(
  storage: StorageLike | null = getDefaultLocalStorage(),
): boolean {
  return getStoredPasskeys(storage).length > 0;
}

/* ============================================================================
 * Session-Cached Capability Detection (`detectCapability` / `invalidateCapabilityCache`)
 * ========================================================================== */

let cachedCapability: BiometricCapability | null = null;
let pendingCapabilityPromise: Promise<BiometricCapability> | null = null;

export function invalidateCapabilityCache(): void {
  cachedCapability = null;
  pendingCapabilityPromise = null;
}

export async function detectCapability(
  options: {
    readonly forceRefresh?: boolean;
    readonly storage?: StorageLike | null;
  } = {},
): Promise<BiometricCapability> {
  if (!options.forceRefresh && !options.storage && cachedCapability) {
    return cachedCapability;
  }
  if (!options.forceRefresh && !options.storage && pendingCapabilityPromise) {
    return pendingCapabilityPromise;
  }

  const compute = async (): Promise<BiometricCapability> => {
    const label = detectBiometricHardwareLabel();
    const creds = getStoredPasskeys(options.storage ?? getDefaultLocalStorage());

    if (typeof window === "undefined") {
      return {
        supported: false,
        secureContext: false,
        platformAuthenticatorAvailable: false,
        conditionalMediationAvailable: false,
        enrolled: creds.length > 0,
        enrolledCount: creds.length,
        label,
        reason: "Môi trường không có trình duyệt.",
      };
    }

    const secureContext = Boolean(window.isSecureContext);
    const hasPublicKeyCredential =
      typeof window.PublicKeyCredential !== "undefined";
    const hostname = window.location.hostname || "";

    if (!secureContext || !hasPublicKeyCredential) {
      return {
        supported: false,
        secureContext,
        platformAuthenticatorAvailable: false,
        conditionalMediationAvailable: false,
        enrolled: creds.length > 0,
        enrolledCount: creds.length,
        label,
        reason: !secureContext
          ? "WebAuthn yêu cầu ngữ cảnh bảo mật HTTPS hoặc localhost."
          : "Trình duyệt chưa hỗ trợ WebAuthn Platform Authenticator.",
      };
    }

    if (isRawIpHostname(hostname)) {
      return {
        supported: false,
        secureContext,
        platformAuthenticatorAvailable: false,
        conditionalMediationAvailable: false,
        enrolled: creds.length > 0,
        enrolledCount: creds.length,
        label,
        reason:
          "WebAuthn không hỗ trợ truy cập qua địa chỉ IP thuần — hãy dùng tên miền HTTPS hoặc localhost.",
      };
    }

    let platformAvailable = false;
    let conditionalAvailable = false;

    try {
      if (
        typeof window.PublicKeyCredential
          .isUserVerifyingPlatformAuthenticatorAvailable === "function"
      ) {
        platformAvailable =
          await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      }
    } catch {
      platformAvailable = false;
    }

    try {
      const pkc = window.PublicKeyCredential as typeof PublicKeyCredential & {
        isConditionalMediationAvailable?: () => Promise<boolean>;
      };
      if (typeof pkc.isConditionalMediationAvailable === "function") {
        conditionalAvailable = await pkc.isConditionalMediationAvailable();
      }
    } catch {
      conditionalAvailable = false;
    }

    return {
      supported: platformAvailable,
      secureContext,
      platformAuthenticatorAvailable: platformAvailable,
      conditionalMediationAvailable: conditionalAvailable,
      enrolled: creds.length > 0,
      enrolledCount: creds.length,
      label,
      reason: platformAvailable
        ? null
        : "Thiết bị chưa bật Face ID / Touch ID / Windows Hello.",
    };
  };

  if (options.storage) {
    return compute();
  }

  pendingCapabilityPromise = compute().then((cap) => {
    cachedCapability = cap;
    pendingCapabilityPromise = null;
    return cap;
  });

  return pendingCapabilityPromise;
}

/* ============================================================================
 * Cryptographic Helpers: SHA-256 & ASN.1 DER ECDSA -> IEEE P1363 (64 bytes)
 * ========================================================================== */

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.subtle !== "undefined" &&
    typeof globalThis.crypto.subtle.digest === "function"
  ) {
    try {
      const copyBuf = new ArrayBuffer(data.byteLength);
      new Uint8Array(copyBuf).set(data);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", copyBuf);
      return new Uint8Array(digest);
    } catch {
      // Fallback to pure FIPS 180-4 SHA-256
    }
  }
  const syncDigest = sha256BytesSync(data);
  const buffer = new ArrayBuffer(syncDigest.byteLength);
  const out = new Uint8Array(buffer);
  out.set(syncDigest);
  return out;
}

/**
 * Converts an ASN.1 DER-encoded ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`)
 * into a 64-byte IEEE P1363 `(r || s)` signature required by WebCrypto `ECDSA` P-256.
 */
export function derEcdsaToP1363(
  der: Uint8Array,
  coordinateLength = 32,
): Uint8Array<ArrayBuffer> {
  // Already raw IEEE P1363 (e.g., 64 bytes and not an ASN.1 SEQUENCE header)
  if (der.length === coordinateLength * 2 && der[0] !== 0x30) {
    const rawBuf = new ArrayBuffer(der.length);
    const rawOut = new Uint8Array(rawBuf);
    rawOut.set(der);
    return rawOut;
  }

  if (der.length < 8 || der[0] !== 0x30) {
    throw new Error("Chữ ký ECDSA DER không hợp lệ (thiếu SEQUENCE 0x30).");
  }

  let offset = 1;
  let seqLen = der[offset++]!;
  if ((seqLen & 0x80) !== 0) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > der.length) {
      throw new Error("Chữ ký ECDSA DER có độ dài SEQUENCE không hợp lệ.");
    }
    seqLen = 0;
    for (let i = 0; i < lenBytes; i += 1) {
      seqLen = (seqLen << 8) | der[offset++]!;
    }
  }

  if (offset + seqLen !== der.length) {
    throw new Error("Chữ ký ECDSA DER có độ dài không khớp.");
  }

  const readInteger = (): Uint8Array => {
    if (offset + 2 > der.length || der[offset] !== 0x02) {
      throw new Error("Chữ ký ECDSA DER thiếu thẻ INTEGER (0x02).");
    }
    offset += 1;
    const intLen = der[offset++]!;
    if (intLen === 0 || offset + intLen > der.length) {
      throw new Error("Chữ ký ECDSA DER có độ dài INTEGER không hợp lệ.");
    }
    let slice = der.subarray(offset, offset + intLen);
    offset += intLen;

    // Strip a single ASN.1 leading 0x00 sign byte if present
    while (slice.length > coordinateLength && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length === 0 || slice.length > coordinateLength) {
      throw new Error("Tọa độ ECDSA vượt quá kích thước đường cong P-256.");
    }
    return slice;
  };

  const r = readInteger();
  const s = readInteger();

  if (offset !== der.length) {
    throw new Error("Chữ ký ECDSA DER dư dữ liệu không hợp lệ.");
  }

  const outBuf = new ArrayBuffer(coordinateLength * 2);
  const out = new Uint8Array(outBuf);
  out.set(r, coordinateLength - r.length);
  out.set(s, coordinateLength * 2 - s.length);
  return out;
}

/**
 * Encodes a 64-byte IEEE P1363 `(r || s)` ECDSA signature into ASN.1 DER format.
 * Useful for hardware-accurate WebAuthn signature verification testing.
 */
export function p1363ToDerEcdsa(
  p1363: Uint8Array,
  coordinateLength = 32,
): Uint8Array<ArrayBuffer> {
  if (p1363.length !== coordinateLength * 2) {
    throw new Error("Chữ ký P1363 phải có độ dài chính xác 64 byte.");
  }

  const encodeInt = (bytes: Uint8Array): number[] => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0x00) {
      start += 1;
    }
    const trimmed = bytes.subarray(start);
    const needsPad = (trimmed[0]! & 0x80) !== 0;
    const len = trimmed.length + (needsPad ? 1 : 0);
    const out = [0x02, len];
    if (needsPad) out.push(0x00);
    for (let i = 0; i < trimmed.length; i += 1) {
      out.push(trimmed[i]!);
    }
    return out;
  };

  const rDer = encodeInt(p1363.subarray(0, coordinateLength));
  const sDer = encodeInt(p1363.subarray(coordinateLength));
  const seqBody = [...rDer, ...sDer];
  const full = [0x30, seqBody.length, ...seqBody];

  const buf = new ArrayBuffer(full.length);
  const arr = new Uint8Array(buf);
  arr.set(full);
  return arr;
}

async function verifyHardwareSignature(params: {
  readonly publicKeySpkiB64: string;
  readonly publicKeyAlgorithm?: number;
  readonly signedPayload: Uint8Array<ArrayBuffer>;
  readonly signature: Uint8Array;
}): Promise<boolean> {
  if (
    typeof globalThis.crypto === "undefined" ||
    typeof globalThis.crypto.subtle === "undefined" ||
    typeof globalThis.crypto.subtle.importKey !== "function" ||
    typeof globalThis.crypto.subtle.verify !== "function"
  ) {
    return false;
  }

  const spkiBytes = base64UrlToBytes(params.publicKeySpkiB64);

  const tryEs256 = async (): Promise<boolean> => {
    const key = await globalThis.crypto.subtle.importKey(
      "spki",
      spkiBytes,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const p1363Sig = derEcdsaToP1363(params.signature, 32);
    return globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      p1363Sig,
      params.signedPayload,
    );
  };

  const tryRs256 = async (): Promise<boolean> => {
    const key = await globalThis.crypto.subtle.importKey(
      "spki",
      spkiBytes,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigBuf = new ArrayBuffer(params.signature.byteLength);
    new Uint8Array(sigBuf).set(params.signature);
    return globalThis.crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      sigBuf,
      params.signedPayload,
    );
  };

  if (params.publicKeyAlgorithm === COSE_ALG_RS256) {
    try {
      return await tryRs256();
    } catch {
      return false;
    }
  }

  // Prefer ES256 (Secure Enclave iPhone / modern platform authenticators), fallback to RS256
  try {
    return await tryEs256();
  } catch {
    try {
      return await tryRs256();
    } catch {
      return false;
    }
  }
}

/* ============================================================================
 * Strict 4-Layer WebAuthn Assertion Verifier (Pure, Deterministic, Testable)
 * ========================================================================== */

export async function verifyWebAuthnAssertion(
  input: VerifyWebAuthnAssertionInput,
): Promise<VerifyWebAuthnAssertionResult> {
  // Layer 1: Credential ID MUST match an enrolled passkey stored on this device
  const matchedCred = input.storedCreds.find((cred) =>
    constantTimeEqual(cred.credentialId, input.returnedCredId),
  );
  if (!matchedCred) {
    return {
      ok: false,
      failedLayer: 1,
      errorCode: "UNKNOWN_CREDENTIAL",
      reason: "Passkey không thuộc thiết bị hoặc chưa được đăng ký cho Tanage.",
    };
  }

  // Layer 2: authenticatorData (>= 37 bytes), rpIdHash === SHA-256(hostname), UP & UV flags
  const authData = input.authenticatorData;
  if (authData.byteLength < 37) {
    return {
      ok: false,
      failedLayer: 2,
      errorCode: "AUTH_DATA_TOO_SHORT",
      reason: "Dữ liệu authenticatorData không hợp lệ (< 37 bytes).",
    };
  }

  const returnedRpIdHash = authData.subarray(0, 32);
  const expectedRpIdHash = await sha256Bytes(encodeUtf8(input.expectedRpId));
  if (!constantTimeEqual(returnedRpIdHash, expectedRpIdHash)) {
    return {
      ok: false,
      failedLayer: 2,
      errorCode: "RP_ID_HASH_MISMATCH",
      reason: "rpIdHash không khớp tên miền hiện tại.",
    };
  }

  const flags = authData[32]!;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;

  if (!userPresent) {
    return {
      ok: false,
      failedLayer: 2,
      errorCode: "USER_PRESENCE_MISSING",
      reason: "Thiếu cờ xác nhận hiện diện người dùng (UP = 0).",
    };
  }

  if (!userVerified) {
    return {
      ok: false,
      failedLayer: 2,
      errorCode: "USER_VERIFICATION_MISSING",
      reason:
        "Thiết bị chưa xác minh sinh trắc học/mã khóa người dùng (UV = 0).",
    };
  }

  // Layer 3: clientDataJSON type, origin, and challenge (constant-time)
  let clientData: {
    readonly type?: unknown;
    readonly origin?: unknown;
    readonly challenge?: unknown;
  };
  try {
    const decoded = new TextDecoder().decode(input.clientDataJSON);
    const parsed = JSON.parse(decoded) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("Invalid clientDataJSON");
    }
    clientData = parsed as {
      readonly type?: unknown;
      readonly origin?: unknown;
      readonly challenge?: unknown;
    };
  } catch {
    return {
      ok: false,
      failedLayer: 3,
      errorCode: "CLIENT_DATA_INVALID",
      reason: "clientDataJSON không hợp lệ.",
    };
  }

  if (clientData.type !== "webauthn.get") {
    return {
      ok: false,
      failedLayer: 3,
      errorCode: "TYPE_MISMATCH",
      reason: "Loại phản hồi WebAuthn không hợp lệ.",
    };
  }

  if (
    typeof clientData.origin !== "string" ||
    !constantTimeEqual(clientData.origin, input.expectedOrigin)
  ) {
    return {
      ok: false,
      failedLayer: 3,
      errorCode: "ORIGIN_MISMATCH",
      reason: "Origin trong clientDataJSON không khớp ứng dụng hiện tại.",
    };
  }

  if (
    typeof clientData.challenge !== "string" ||
    !constantTimeEqual(clientData.challenge, input.expectedChallengeB64)
  ) {
    return {
      ok: false,
      failedLayer: 3,
      errorCode: "CHALLENGE_MISMATCH",
      reason: "Challenge WebAuthn không khớp phiên xác thực.",
    };
  }

  // Layer 4: Cryptographic hardware signature verification over authenticatorData || SHA-256(clientDataJSON)
  if (matchedCred.publicKeySpki && matchedCred.publicKeySpki.length > 0) {
    const clientDataHash = await sha256Bytes(input.clientDataJSON);
    const signedBuf = new ArrayBuffer(authData.byteLength + clientDataHash.byteLength);
    const signedPayload = new Uint8Array(signedBuf);
    signedPayload.set(authData, 0);
    signedPayload.set(clientDataHash, authData.byteLength);

    const sigValid = await verifyHardwareSignature({
      publicKeySpkiB64: matchedCred.publicKeySpki,
      publicKeyAlgorithm: matchedCred.publicKeyAlgorithm,
      signedPayload,
      signature: input.signature,
    });

    if (!sigValid) {
      return {
        ok: false,
        failedLayer: 4,
        errorCode: "SIGNATURE_INVALID",
        reason: "Chữ ký phần cứng WebAuthn không hợp lệ.",
      };
    }
  }

  return {
    ok: true,
    credential: matchedCred,
  };
}

/* ============================================================================
 * Passkey Registration (`registerFaceIdPasskey`) & Verification (`verifyFaceIdPasskeyDetailed`)
 * ========================================================================== */

export async function registerFaceIdPasskey(
  input: RegisterPasskeyInput,
): Promise<RegisterPasskeyResult> {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    typeof window.PublicKeyCredential === "undefined" ||
    typeof navigator === "undefined" ||
    !navigator.credentials ||
    typeof navigator.credentials.create !== "function"
  ) {
    return {
      ok: false,
      error:
        "Trình duyệt hoặc kết nối hiện tại không hỗ trợ đăng ký Face ID / Passkey (cần HTTPS hoặc localhost).",
    };
  }

  const rpId = input.rpId ?? window.location.hostname;
  if (!rpId || isRawIpHostname(rpId)) {
    return {
      ok: false,
      error:
        "Passkey không hỗ trợ địa chỉ IP thuần — hãy truy cập bằng localhost hoặc tên miền HTTPS.",
    };
  }

  try {
    const challenge = generateRandomBytes(32);
    const userIdBytes = encodeUtf8(input.accountId);

    const created = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: {
          name: WEBAUTHN_RP_NAME,
          id: rpId,
        },
        user: {
          id: userIdBytes,
          name: input.userName,
          displayName: input.displayName,
        },
        pubKeyCredParams: [
          { type: "public-key", alg: COSE_ALG_ES256 },
          { type: "public-key", alg: COSE_ALG_RS256 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          userVerification: "required",
          residentKey: "preferred",
        },
        attestation: "none",
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;

    if (!created) {
      return {
        ok: false,
        error: "Bạn đã hủy đăng ký Face ID / Passkey.",
      };
    }

    const rawIdBytes = new Uint8Array(created.rawId);
    const credentialId = bytesToBase64Url(rawIdBytes);
    const attestationResponse = created.response as AuthenticatorAttestationResponse & {
      getPublicKey?: () => ArrayBuffer | null;
      getPublicKeyAlgorithm?: () => number;
    };

    let publicKeySpki: string | null = null;
    let publicKeyAlgorithm: number = COSE_ALG_ES256;

    if (typeof attestationResponse.getPublicKey === "function") {
      try {
        const spkiBuf = attestationResponse.getPublicKey();
        if (spkiBuf && spkiBuf.byteLength > 0) {
          publicKeySpki = bytesToBase64Url(new Uint8Array(spkiBuf));
        }
      } catch {
        publicKeySpki = null;
      }
    }

    if (typeof attestationResponse.getPublicKeyAlgorithm === "function") {
      try {
        const alg = attestationResponse.getPublicKeyAlgorithm();
        if (typeof alg === "number") {
          publicKeyAlgorithm = alg;
        }
      } catch {
        publicKeyAlgorithm = COSE_ALG_ES256;
      }
    }

    const stored: StoredWebAuthnCredential = {
      credentialId,
      publicKeySpki,
      publicKeyAlgorithm,
      accountId: input.accountId,
      userName: input.userName,
      displayName: input.displayName,
      createdAt: Date.now(),
    };

    saveStoredPasskey(stored, input.storage ?? getDefaultLocalStorage());

    return { ok: true, credential: stored };
  } catch (err: unknown) {
    const errorName = err instanceof Error ? err.name : "";
    if (errorName === "NotAllowedError" || errorName === "AbortError") {
      return {
        ok: false,
        error: "Đã hủy xác thực sinh trắc học hoặc hết thời gian chờ.",
      };
    }
    if (errorName === "InvalidStateError") {
      return {
        ok: false,
        error: "Thiết bị này đã đăng ký Passkey cho tài khoản rồi.",
      };
    }
    return {
      ok: false,
      error:
        err instanceof Error && err.message
          ? err.message
          : "Không thể đăng ký Face ID / Passkey trên thiết bị này.",
    };
  }
}

export async function verifyFaceIdPasskeyDetailed(
  options: VerifyFaceIdDetailedOptions = {},
): Promise<VerifyFaceIdDetailedResult> {
  const storage = options.storage ?? getDefaultLocalStorage();

  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    typeof window.PublicKeyCredential === "undefined" ||
    typeof navigator === "undefined" ||
    !navigator.credentials ||
    typeof navigator.credentials.get !== "function"
  ) {
    return {
      ok: false,
      unsupported: true,
      errorCode: "UNSUPPORTED",
      reason: "Thiết bị hoặc ngữ cảnh hiện tại không hỗ trợ Face ID / WebAuthn.",
    };
  }

  const storedCreds = getStoredPasskeys(storage);
  if (storedCreds.length === 0) {
    return {
      ok: false,
      notEnrolled: true,
      errorCode: "NOT_ENROLLED",
      reason:
        "Bạn chưa bật Face ID / Touch ID cho Tanage. Hãy đăng nhập bằng mật khẩu rồi vào Cài đặt → Bảo mật để kích hoạt.",
    };
  }

  const rpId = window.location.hostname;
  const origin = window.location.origin;
  const challengeBytes = generateRandomBytes(32);
  const expectedChallengeB64 = bytesToBase64Url(challengeBytes);
  const isConditional = options.mediation === "conditional";

  try {
    const publicKeyOptions: PublicKeyCredentialRequestOptions = {
      challenge: challengeBytes,
      rpId,
      userVerification: "required",
      timeout: 60_000,
      // WebAuthn spec requires omitting allowCredentials for Conditional UI autofill
      ...(isConditional
        ? {}
        : {
            allowCredentials: storedCreds.map((cred) => ({
              type: "public-key" as const,
              id: base64UrlToBytes(cred.credentialId),
              transports: ["internal" as const],
            })),
          }),
    };

    const assertion = (await navigator.credentials.get({
      publicKey: publicKeyOptions,
      mediation: options.mediation,
      signal: options.signal,
    })) as PublicKeyCredential | null;

    if (!assertion) {
      return {
        ok: false,
        errorCode: "NO_CREDENTIAL_RETURNED",
        reason: "Không nhận được phản hồi xác thực từ thiết bị.",
      };
    }

    const assertionResponse =
      assertion.response as AuthenticatorAssertionResponse;
    const returnedCredId = bytesToBase64Url(new Uint8Array(assertion.rawId));
    const authData = new Uint8Array(assertionResponse.authenticatorData);
    const clientDataJSON = new Uint8Array(assertionResponse.clientDataJSON);
    const signature = new Uint8Array(assertionResponse.signature);

    const verified = await verifyWebAuthnAssertion({
      returnedCredId,
      authenticatorData: authData,
      clientDataJSON,
      signature,
      expectedRpId: rpId,
      expectedOrigin: origin,
      expectedChallengeB64,
      storedCreds,
    });

    if (!verified.ok) {
      return {
        ok: false,
        errorCode: verified.errorCode,
        reason: verified.reason,
      };
    }

    return {
      ok: true,
      credential: verified.credential,
    };
  } catch (err: unknown) {
    const errorName = err instanceof Error ? err.name : "";
    if (errorName === "AbortError" || options.signal?.aborted) {
      return {
        ok: false,
        aborted: true,
        errorCode: "ABORTED",
        reason: "Đã hủy phiên quét sinh trắc học.",
      };
    }
    return {
      ok: false,
      errorCode: errorName || "WEBAUTHN_FAILED",
      reason:
        errorName === "NotAllowedError"
          ? "Xác thực sinh trắc học không thành công hoặc bị từ chối."
          : err instanceof Error && err.message
            ? err.message
            : "Xác thực Face ID / Passkey thất bại.",
    };
  }
}
