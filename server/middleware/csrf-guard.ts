/* ============================================================================
 * Strict CSRF Same-Origin Guard (`assertSameOriginRequest`) — Pure Hexagonal Core
 *
 * Enforced on every state-mutating request (`POST /api/auth/login`,
 * `POST /api/auth/logout`, etc.):
 *   1. Mandatory `Content-Type: application/json` (ignoring optional charset params)
 *   2. AND (`Origin` host matches `X-Forwarded-Host` / `Host`
 *      OR, when `Origin` is absent, `Sec-Fetch-Site: same-origin`)
 * Any violation fails immediately with HTTP 403.
 * ========================================================================== */

export type SameOriginGuardResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 403;
      readonly code: "FORBIDDEN_CSRF";
      readonly message: string;
    };

function firstHeaderToken(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim().toLowerCase() ?? "";
  return first.length > 0 ? first : null;
}

function isJsonContentType(rawContentType: string | null): boolean {
  if (!rawContentType) return false;
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

function collectAllowedHosts(request: Request): Set<string> {
  const hosts = new Set<string>();
  const xForwardedHost = firstHeaderToken(
    request.headers.get("x-forwarded-host"),
  );
  const hostHeader = firstHeaderToken(request.headers.get("host"));

  if (xForwardedHost) hosts.add(xForwardedHost);
  if (hostHeader) hosts.add(hostHeader);

  // Fall back to request.url host only when neither Host nor X-Forwarded-Host header is present
  if (hosts.size === 0) {
    try {
      const parsed = new URL(request.url);
      if (parsed.host) {
        hosts.add(parsed.host.toLowerCase());
      }
    } catch {
      // Ignore malformed URL
    }
  }

  return hosts;
}

export function assertSameOriginRequest(
  request: Request,
): SameOriginGuardResult {
  // 1. Strict `Content-Type: application/json` check (blocks simple HTML form / text/plain CSRF)
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_CSRF",
      message: "Yêu cầu bị từ chối: Content-Type bắt buộc phải là application/json.",
    };
  }

  const rawOrigin = request.headers.get("origin")?.trim() ?? "";
  const secFetchSite =
    request.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? "";

  // 2. When `Origin` header is present, its host MUST strictly match `Host` / `X-Forwarded-Host`
  if (rawOrigin.length > 0) {
    let originHost: string;
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_CSRF",
          message: "Yêu cầu bị từ chối: Origin không hợp lệ.",
        };
      }
      originHost = parsed.host.toLowerCase();
    } catch {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_CSRF",
        message: "Yêu cầu bị từ chối: Định dạng Origin không hợp lệ.",
      };
    }

    const allowedHosts = collectAllowedHosts(request);
    if (allowedHosts.size === 0 || !allowedHosts.has(originHost)) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_CSRF",
        message: "Yêu cầu bị từ chối: Origin không khớp máy chủ hiện tại (CSRF).",
      };
    }

    return { ok: true };
  }

  // 3. When `Origin` header is absent, require `Sec-Fetch-Site: same-origin`
  if (secFetchSite === "same-origin") {
    return { ok: true };
  }

  return {
    ok: false,
    status: 403,
    code: "FORBIDDEN_CSRF",
    message:
      "Yêu cầu bị từ chối: Thiếu xác nhận cùng nguồn (Origin hoặc Sec-Fetch-Site: same-origin).",
  };
}
