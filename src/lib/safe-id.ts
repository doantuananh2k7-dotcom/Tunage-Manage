let fallbackCounter = 0;

function randomHexSegment(length: number): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    const byteCount = Math.ceil(length / 2);
    const bytes = new Uint8Array(byteCount);
    crypto.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex.slice(0, length);
  }

  let out = "";
  while (out.length < length) {
    out += Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, "0");
  }
  return out.slice(0, length);
}

/**
 * Generates collision-resistant IDs safely across both HTTPS/localhost
 * and insecure LAN HTTP (http://192.168.x.x:5173) where crypto.randomUUID
 * throws or is undefined.
 */
export function createSafeId(prefix = "tg"): string {
  const isSecure =
    typeof window === "undefined" ? true : Boolean(window.isSecureContext);

  if (
    isSecure &&
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    try {
      return `${prefix}_${crypto.randomUUID()}`;
    } catch {
      // Fallback below
    }
  }

  fallbackCounter = (fallbackCounter + 1) % 1_000_000;
  const timePart = Date.now().toString(36);
  const seqPart = fallbackCounter.toString(36).padStart(4, "0");
  const randPart = randomHexSegment(12);
  return `${prefix}_${timePart}_${seqPart}_${randPart}`;
}
