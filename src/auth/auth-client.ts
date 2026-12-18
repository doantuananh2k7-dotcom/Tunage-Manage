import { passkeyClient } from "@better-auth/passkey/client";
import { emailOTPClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { getCachedDeviceId, getOrCreateDeviceId } from "@/db/tanage-db";

/**
 * Better Auth React Client configured with BOTH mandatory plugins:
 * - `passkeyClient()` from `@better-auth/passkey/client` (Discoverable Passkeys)
 * - `emailOTPClient()` from `better-auth/client/plugins` (First-time & fallback Email OTP)
 *
 * Uses same-origin `/api/auth` with `credentials: "include"` (HttpOnly cookie, zero localStorage tokens)
 * and injects `x-tanage-device-id` on every auth request.
 */
export const authClient = createAuthClient({
  baseURL: typeof window !== "undefined" ? window.location.origin : "",
  basePath: "/api/auth",
  plugins: [passkeyClient(), emailOTPClient()],
  fetchOptions: {
    credentials: "include",
    onRequest: async (context) => {
      try {
        const deviceId =
          getCachedDeviceId() ?? (await getOrCreateDeviceId());
        const headers = new Headers(context.headers);
        headers.set("x-tanage-device-id", deviceId);
        context.headers = headers;
      } catch {
        // Non-critical if IndexedDB is temporarily unavailable
      }
      return context;
    },
  },
});

export type WebAuthnEnvironmentStatus =
  | "ready"
  | "raw_ip_unsupported"
  | "insecure_context"
  | "unsupported";

function isRawIpAddress(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (clean.includes(":")) return true;
  const parts = clean.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const num = Number.parseInt(part, 10);
    return num >= 0 && num <= 255;
  });
}

export function classifyWebAuthnClientEnvironment(): {
  readonly status: WebAuthnEnvironmentStatus;
  readonly hostname: string;
  readonly hintMessage: string | null;
} {
  if (typeof window === "undefined") {
    return { status: "unsupported", hostname: "", hintMessage: null };
  }

  const hostname = window.location.hostname.toLowerCase();

  if (isRawIpAddress(hostname)) {
    return {
      status: "raw_ip_unsupported",
      hostname,
      hintMessage:
        "Passkey cần localhost / adb reverse hoặc tên miền HTTPS — Hãy dùng Mã OTP bên dưới khi test qua IP Wi-Fi.",
    };
  }

  if (!window.isSecureContext) {
    return {
      status: "insecure_context",
      hostname,
      hintMessage:
        "Trình duyệt chưa ở ngữ cảnh bảo mật (HTTPS / localhost) để gọi sinh trắc học — Hãy dùng Mã OTP bên dưới.",
    };
  }

  if (typeof window.PublicKeyCredential === "undefined") {
    return {
      status: "unsupported",
      hostname,
      hintMessage:
        "Trình duyệt này chưa hỗ trợ WebAuthn Passkey — Hãy đăng nhập bằng Mã OTP Email bên dưới.",
    };
  }

  return {
    status: "ready",
    hostname,
    hintMessage: null,
  };
}

export function detectMobilePasskeyLabel(): string {
  if (typeof navigator === "undefined") return "Thiết bị Tanage";
  const ua = navigator.userAgent;

  if (/iPhone/i.test(ua)) return "iPhone Face ID / Touch ID";
  if (/iPad/i.test(ua)) return "iPad Face ID / Touch ID";
  if (/SM-|SamsungBrowser/i.test(ua)) return "Samsung Pass / Android";
  if (/Pixel/i.test(ua)) return "Google Pixel Passkey";
  if (/Android/i.test(ua)) return "Android Passkey";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac Touch ID";
  if (/Windows/i.test(ua)) return "Windows Hello";
  return "Thiết bị cá nhân Tanage";
}

export function translateWebAuthnError(rawError: unknown): string {
  const message =
    typeof rawError === "string"
      ? rawError
      : rawError &&
          typeof rawError === "object" &&
          "message" in rawError &&
          typeof (rawError as { message?: unknown }).message === "string"
        ? (rawError as { message: string }).message
        : "";

  const code =
    rawError &&
    typeof rawError === "object" &&
    "code" in rawError &&
    typeof (rawError as { code?: unknown }).code === "string"
      ? (rawError as { code: string }).code
      : "";

  const combined = `${code} ${message}`.toLowerCase();

  if (
    combined.includes("cancel") ||
    combined.includes("abort") ||
    combined.includes("notallowederror") ||
    combined.includes("timed out")
  ) {
    return "Bạn đã hủy quét sinh trắc học hoặc thiết bị chưa có Passkey cho Tanage. Hãy chọn Mã OTP Email nếu đây là lần đăng nhập đầu tiên.";
  }

  if (
    combined.includes("previously_registered") ||
    combined.includes("invalidstateerror")
  ) {
    return "Thiết bị này đã được gắn Passkey cho tài khoản Tanage rồi.";
  }

  if (
    combined.includes("securityerror") ||
    combined.includes("origin") ||
    combined.includes("rpid")
  ) {
    return "Tên miền / Origin hiện tại không khớp cấu hình WebAuthn (cần localhost / adb reverse hoặc HTTPS). Hãy dùng Mã OTP bên dưới.";
  }

  if (
    combined.includes("forbidden_seat_revoked") ||
    combined.includes("thu hồi")
  ) {
    return "Ghế tài khoản của bạn đã bị Chủ máy chủ thu hồi quyền truy cập.";
  }

  if (combined.includes("passkey_not_found") || combined.includes("not found")) {
    return "Không tìm thấy Passkey hợp lệ trên máy chủ (có thể đã bị xóa hoặc thu hồi). Hãy đăng nhập bằng Mã OTP Email.";
  }

  if (message.trim().length > 0) {
    return message;
  }

  return "Không thể xác thực sinh trắc học lúc này. Hãy thử lại hoặc dùng Mã OTP Email.";
}
