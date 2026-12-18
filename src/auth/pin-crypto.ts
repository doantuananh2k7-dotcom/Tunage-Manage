import { createSafeId } from "@/lib/safe-id";
import {
  DEFAULT_DEMO_PIN_HASH,
  DEFAULT_DEMO_PIN_SALT,
  sha256HexSync,
} from "@/lib/sha256";

export interface PinHashRecord {
  readonly salt: string;
  readonly hashHex: string;
  readonly isDefaultDemoPin: boolean;
  readonly updatedAt: number;
}

export const DEFAULT_PIN_HASH_RECORD: PinHashRecord = {
  salt: DEFAULT_DEMO_PIN_SALT,
  hashHex: DEFAULT_DEMO_PIN_HASH,
  isDefaultDemoPin: true,
  updatedAt: 0,
};

function generateRandomSalt(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    return `tanage:pin:${hex}`;
  }
  return `tanage:pin:${createSafeId("salt")}`;
}

function bytesToHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Computes SHA-256 hex digest of `${salt}:${pin}` using native Web Crypto
 * `crypto.subtle.digest` when available (Secure Context), falling back to
 * pure-TypeScript FIPS 180-4 SHA-256 on insecure HTTP LAN origins.
 */
export async function hashPinSha256Async(
  pin: string,
  salt: string,
): Promise<string> {
  const input = `${salt}:${pin}`;
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.subtle !== "undefined" &&
    typeof globalThis.crypto.subtle.digest === "function" &&
    typeof TextEncoder !== "undefined"
  ) {
    try {
      const encoded = new TextEncoder().encode(input);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
      return bytesToHex(digest);
    } catch {
      // Fall back to deterministic pure-TS SHA-256 on restricted WebViews
    }
  }

  return sha256HexSync(input);
}

export async function createPinHashRecord(
  pin: string,
  isDefaultDemoPin = false,
): Promise<PinHashRecord> {
  const salt = generateRandomSalt();
  const hashHex = await hashPinSha256Async(pin, salt);
  return {
    salt,
    hashHex,
    isDefaultDemoPin,
    updatedAt: Date.now(),
  };
}

export async function verifyPinRecord(
  pin: string,
  record: Pick<PinHashRecord, "salt" | "hashHex">,
): Promise<boolean> {
  if (!/^\d{6}$/.test(pin) || !record.salt || record.hashHex.length !== 64) {
    return false;
  }
  const candidateHex = await hashPinSha256Async(pin, record.salt);
  return constantTimeHexEqual(candidateHex, record.hashHex);
}

export function isPinHashRecord(value: unknown): value is PinHashRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PinHashRecord>;
  return (
    typeof candidate.salt === "string" &&
    candidate.salt.length > 0 &&
    typeof candidate.hashHex === "string" &&
    candidate.hashHex.length === 64 &&
    typeof candidate.isDefaultDemoPin === "boolean" &&
    typeof candidate.updatedAt === "number"
  );
}
