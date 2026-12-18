import crypto from "node:crypto";

const SAFE_ID_PREFIX = "tj-" as const;
const MAX_SLUG_LENGTH = 40;
const HASH_LENGTH = 12;

/**
 * Converts any logical `dedupeKey` into a BullMQ- & SQLite-safe deterministic job ID:
 * - Format: `tj-<lowercase-hyphen-slug>-<sha256_base64url_12_chars>`
 * - Character set strictly `[a-zA-Z0-9-]` (ZERO `:`, ZERO `_`, NEVER pure numeric)
 * - Always starts with `tj-`
 * - Total length <= 56 chars (leaving room for `-next` successor <= 61 <= 64 chars)
 */
export function toSafeQueueJobId(dedupeKey: string): string {
  const normalizedInput = dedupeKey.trim() || "tanage-job";

  const rawSlug = normalizedInput
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  const slug = rawSlug.length > 0 ? rawSlug : "job";

  const sha256B64Url = crypto
    .createHash("sha256")
    .update(normalizedInput, "utf8")
    .digest("base64url");

  // Filter strictly to `[a-zA-Z0-9-]` (BullMQ forbids `:`, strip `_` for strict compliance)
  const hash12 = sha256B64Url
    .replace(/[^a-zA-Z0-9-]/g, "")
    .slice(0, HASH_LENGTH)
    .padEnd(HASH_LENGTH, "0");

  return `${SAFE_ID_PREFIX}${slug}-${hash12}`;
}

/**
 * Deterministic successor job ID used when the primary `safeId` is currently `active`
 * (avoids calling `remove()` on an active BullMQ job while guaranteeing cancel cleans both).
 */
export function toSuccessorQueueJobId(safeJobId: string): string {
  return `${safeJobId}-next`;
}

/**
 * Generates a compact 16-char `[a-zA-Z0-9]` digest of a push subscription endpoint
 * for Stage-2 `deliver-${eventId}-${endpointHash16}` dedupe keys.
 */
export function hashEndpoint16(endpoint: string): string {
  return crypto
    .createHash("sha256")
    .update(endpoint.trim(), "utf8")
    .digest("base64url")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 16)
    .padEnd(16, "0");
}
