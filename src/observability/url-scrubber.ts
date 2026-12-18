import type { PwaDisplayModeTelemetry } from "../../shared/contracts";

/* ============================================================================
 * Tanage Layer 8 — Browser Zero-PII URL & Error Scrubber
 * Ensures NO presigned S3/R2 query credentials, local-signed media tokens,
 * bearer tokens, cookies, or emails ever leave the device in crash telemetry.
 * ========================================================================== */

const REDACTED = "[REDACTED]";
const REDACTED_TOKEN = "[REDACTED_TOKEN]";

const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-signedheaders|token|access_token|refresh_token|id_token|code|otp|secret|password|invitecode|invite_code|sig|signature|key|api_key|apikey|auth|p256dh)=)([^&\s#"'`]+)/gi;

const BARE_CREDENTIAL_PARAM_PATTERN =
  /(\b(?:x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-signedheaders|access_token|refresh_token|id_token|invitecode|invite_code|api_key|apikey|p256dh)=)([^&\s#"'`;,]+)/gi;

const LOCAL_SIGNED_MEDIA_PATH_PATTERN =
  /(\/(?:api\/v1\/media\/)?local-(?:put|get)\/)([^/?#\s"'`]+)/gi;

const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const EMAIL_PATTERN =
  /\b([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

export function scrubClientSensitiveText(input: string): string {
  if (!input) return "";
  return input
    .replace(LOCAL_SIGNED_MEDIA_PATH_PATTERN, `$1${REDACTED_TOKEN}`)
    .replace(SENSITIVE_QUERY_PARAM_PATTERN, `$1${REDACTED}`)
    .replace(BARE_CREDENTIAL_PARAM_PATTERN, `$1${REDACTED}`)
    .replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`)
    .replace(EMAIL_PATTERN, "$1***$3");
}

export function scrubClientRoutePath(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "/";

  let pathOnly = trimmed;
  const hashIdx = pathOnly.indexOf("#");
  if (hashIdx >= 0) {
    pathOnly = pathOnly.slice(0, hashIdx);
  }
  const queryIdx = pathOnly.indexOf("?");
  if (queryIdx >= 0) {
    pathOnly = pathOnly.slice(0, queryIdx);
  }

  if (pathOnly.startsWith("http://") || pathOnly.startsWith("https://")) {
    try {
      pathOnly = new URL(pathOnly).pathname || "/";
    } catch {
      pathOnly = "/";
    }
  }

  return scrubClientSensitiveText(pathOnly).slice(0, 256) || "/";
}

export function detectPwaDisplayMode(): PwaDisplayModeTelemetry {
  if (typeof window === "undefined") return "unknown";
  const iosStandalone =
    typeof navigator !== "undefined" && navigator.standalone === true;
  const mediaStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;

  if (iosStandalone || mediaStandalone) {
    return "standalone";
  }
  return "browser";
}

export function detectUserAgentFamily(): string {
  if (typeof navigator === "undefined") return "Unknown";
  const ua = navigator.userAgent || "";
  const isStandalone = detectPwaDisplayMode() === "standalone";

  if (/iPhone|iPad|iPod/i.test(ua)) {
    return isStandalone ? "iOS Standalone PWA" : "iOS Safari";
  }
  if (/SamsungBrowser/i.test(ua)) {
    return isStandalone ? "Samsung Internet PWA" : "Samsung Internet";
  }
  if (/Android/i.test(ua)) {
    return isStandalone ? "Android Chrome PWA" : "Android Chrome";
  }
  if (/Edg\//i.test(ua)) {
    return isStandalone ? "Desktop Edge PWA" : "Desktop Edge";
  }
  if (/Firefox\//i.test(ua)) {
    return "Desktop Firefox";
  }
  if (/Chrome\//i.test(ua)) {
    return isStandalone ? "Desktop Chrome PWA" : "Desktop Chrome";
  }
  if (/Safari\//i.test(ua)) {
    return isStandalone ? "macOS Safari PWA" : "macOS Safari";
  }
  return "Browser";
}
