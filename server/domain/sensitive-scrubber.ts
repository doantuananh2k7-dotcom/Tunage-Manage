/* ============================================================================
 * Tanage Layer 8 — Zero-PII Sensitive Data Scrubber (Pure Hexagonal TypeScript)
 * ZERO node:* / ZERO process / ZERO Buffer — safe inside `server/domain/*` and
 * `tsconfig.app.json` type graphs.
 * ========================================================================== */

const REDACTED = "[REDACTED]";
const REDACTED_TOKEN = "[REDACTED_TOKEN]";

const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-signedheaders|token|access_token|refresh_token|id_token|code|otp|secret|password|invitecode|invite_code|sig|signature|key|api_key|apikey|auth|p256dh)=)([^&\s#"'`]+)/gi;

const BARE_CREDENTIAL_PARAM_PATTERN =
  /(\b(?:x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-signedheaders|access_token|refresh_token|id_token|invitecode|invite_code|api_key|apikey|p256dh)=)([^&\s#"'`;,]+)/gi;

const LOCAL_SIGNED_MEDIA_PATH_PATTERN =
  /(\/(?:api\/v1\/media\/)?local-(?:put|get)\/)([^/?#\s"'`]+)/gi;

const AUTH_SCHEME_PATTERN =
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const COOKIE_VALUE_PATTERN =
  /(\b(?:better-auth\.session_token|__Secure-better-auth\.session_token|tanage_invite_grant|session_token|refresh_token)=)([^;\s"'`]+)/gi;

const EMAIL_PATTERN =
  /\b([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

const SENSITIVE_OBJECT_KEYS = new Set<string>([
  "authorization",
  "cookie",
  "set-cookie",
  "password",
  "passcode",
  "pin",
  "invitecode",
  "invite_code",
  "p256dh",
  "auth",
  "uploadurl",
  "downloadurl",
  "microthumbdataurl",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "privatekey",
  "vapidprivatekey",
  "accesskeyid",
  "secretaccesskey",
  "backupencryptionkey",
  "databaseurl",
  "directdatabaseurl",
  "resendapikey",
  "email",
  "otp",
  "caption",
]);

/**
 * Strips presigned S3/R2 query credentials (`X-Amz-*`), local-signed media tokens
 * (`/local-put/:token`, `/local-get/:token`), bearer/cookie secrets, and masks
 * email addresses (`u***@domain`) from any free-form log line, URL, or stack trace.
 */
export function scrubSensitiveText(input: string): string {
  if (input.length === 0) return input;
  return input
    .replace(LOCAL_SIGNED_MEDIA_PATH_PATTERN, `$1${REDACTED_TOKEN}`)
    .replace(SENSITIVE_QUERY_PARAM_PATTERN, `$1${REDACTED}`)
    .replace(BARE_CREDENTIAL_PARAM_PATTERN, `$1${REDACTED}`)
    .replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`)
    .replace(COOKIE_VALUE_PATTERN, `$1${REDACTED}`)
    .replace(EMAIL_PATTERN, "$1***$3");
}

/**
 * Normalizes a URL or path into a telemetry-safe path string:
 * strips query strings completely and redacts `/local-put/:token` & `/local-get/:token`.
 */
export function scrubUrlPath(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return "/";

  let pathOnly = trimmed;
  const hashIndex = pathOnly.indexOf("#");
  if (hashIndex >= 0) {
    pathOnly = pathOnly.slice(0, hashIndex);
  }
  const queryIndex = pathOnly.indexOf("?");
  if (queryIndex >= 0) {
    pathOnly = pathOnly.slice(0, queryIndex);
  }

  if (pathOnly.startsWith("http://") || pathOnly.startsWith("https://")) {
    try {
      const parsed = new URL(pathOnly);
      pathOnly = parsed.pathname || "/";
    } catch {
      pathOnly = "/";
    }
  }

  return scrubSensitiveText(pathOnly);
}

/**
 * Recursively redacts sensitive keys and scrubs all string values in log/telemetry metadata.
 * Bounded to max depth 6 to prevent circular references or runaway allocations.
 */
export function scrubSensitiveValue(
  value: unknown,
  depth = 0,
  seen?: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubSensitiveText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 6) return "[MAX_DEPTH]";

  if (value instanceof Error) {
    return scrubErrorObject(value, depth + 1, seen);
  }

  if (typeof value !== "object") {
    return scrubSensitiveText(String(value));
  }

  const visited = seen ?? new WeakSet<object>();
  if (visited.has(value)) {
    return "[CIRCULAR]";
  }
  visited.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) =>
      scrubSensitiveValue(item, depth + 1, visited),
    );
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.toLowerCase();
    if (SENSITIVE_OBJECT_KEYS.has(normalizedKey)) {
      output[key] = REDACTED;
      continue;
    }
    output[key] = scrubSensitiveValue(entry, depth + 1, visited);
  }
  return output;
}

export interface ScrubbedErrorSnapshot {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: unknown;
}

export function scrubErrorObject(
  error: Error,
  depth = 0,
  seen?: WeakSet<object>,
): ScrubbedErrorSnapshot {
  const result: {
    name: string;
    message: string;
    stack?: string;
    cause?: unknown;
  } = {
    name: scrubSensitiveText(error.name || "Error"),
    message: scrubSensitiveText(error.message || ""),
  };

  if (typeof error.stack === "string" && error.stack.length > 0) {
    result.stack = scrubSensitiveText(error.stack);
  }

  const errorWithCause = error as Error & { cause?: unknown };
  if (errorWithCause.cause !== undefined && depth < 4) {
    result.cause = scrubSensitiveValue(errorWithCause.cause, depth + 1, seen);
  }

  return result;
}
