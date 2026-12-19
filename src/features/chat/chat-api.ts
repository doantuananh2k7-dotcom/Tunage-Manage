import type {
  ChatPingResponse,
  ChatStatusResponse,
  ChatTurnRequest,
  ChatTurnResponse,
} from "../../../shared/contracts";

/* ============================================================================
 * Tanage TA-Bot — Frontend API Client (`/api/chat`)
 * - Client timeout = 28_000ms (strictly above server's 25_000ms wall-clock budget)
 * - Clean AbortController cancellation returns internal code `499` (`aborted: true`)
 *   so the UI stops gracefully without showing a red error bubble.
 * ========================================================================== */

export const CHAT_CLIENT_TIMEOUT_MS = 32_000 as const;

export type ChatApiResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly aborted: boolean;
      readonly retryAfterSec?: number;
    };

export async function fetchChatStatus(
  signal?: AbortSignal,
): Promise<ChatApiResult<ChatStatusResponse>> {
  try {
    const res = await fetch("/api/chat", {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
      signal,
    });
    const body = (await res.json().catch(() => null)) as
      | ChatStatusResponse
      | { readonly error?: { readonly code?: string; readonly message?: string } }
      | null;
    if (res.ok && body && "ok" in body && body.ok === true) {
      return { ok: true, status: res.status, data: body };
    }
    return {
      ok: false,
      status: res.status,
      code:
        (body && "error" in body && body.error?.code) || "STATUS_UNAVAILABLE",
      message:
        (body && "error" in body && body.error?.message) ||
        "Không thể kiểm tra trạng thái TA-Bot.",
      aborted: false,
    };
  } catch (err) {
    const aborted =
      signal?.aborted || (err instanceof DOMException && err.name === "AbortError");
    return {
      ok: false,
      status: aborted ? 499 : 0,
      code: aborted ? "CLIENT_ABORTED" : "NETWORK_ERROR",
      message: aborted ? "Đã hủy." : "Không thể kết nối máy chủ Tanage.",
      aborted,
    };
  }
}

export async function pingChatProviders(
  signal?: AbortSignal,
): Promise<ChatApiResult<ChatPingResponse>> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => timeoutController.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timerId = window.setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, 14_000);

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ action: "ping" }),
      signal: timeoutController.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | ChatPingResponse
      | {
          readonly error?: {
            readonly code?: string;
            readonly message?: string;
            readonly retryAfterSec?: number;
          };
        }
      | null;

    if (res.ok && body && "ok" in body && body.ok === true) {
      return { ok: true, status: res.status, data: body };
    }
    const retryHeader = Number.parseInt(res.headers.get("Retry-After") ?? "", 10);
    return {
      ok: false,
      status: res.status,
      code: (body && "error" in body && body.error?.code) || "PING_FAILED",
      message:
        (body && "error" in body && body.error?.message) ||
        "Không thể chẩn đoán kết nối AI lúc này.",
      aborted: false,
      retryAfterSec: Number.isFinite(retryHeader)
        ? retryHeader
        : body && "error" in body
          ? body.error?.retryAfterSec
          : undefined,
    };
  } catch (err) {
    const callerAborted = Boolean(signal?.aborted);
    if (callerAborted && !timedOut) {
      return {
        ok: false,
        status: 499,
        code: "CLIENT_ABORTED",
        message: "Đã dừng kiểm tra.",
        aborted: true,
      };
    }
    return {
      ok: false,
      status: timedOut ? 504 : 0,
      code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
      message: timedOut
        ? "Kiểm tra kết nối vượt quá thời gian chờ."
        : err instanceof Error && err.message
          ? "Không có kết nối mạng tới máy chủ."
          : "Không có kết nối mạng tới máy chủ.",
      aborted: false,
    };
  } finally {
    window.clearTimeout(timerId);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

export async function sendChatTurn(
  payload: ChatTurnRequest,
  signal?: AbortSignal,
): Promise<ChatApiResult<ChatTurnResponse>> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => timeoutController.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timerId = window.setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, CHAT_CLIENT_TIMEOUT_MS);

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: timeoutController.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | ChatTurnResponse
      | {
          readonly error?: {
            readonly code?: string;
            readonly message?: string;
            readonly retryAfterSec?: number;
          };
        }
      | null;

    if (res.ok && body && "ok" in body && body.ok === true) {
      return { ok: true, status: res.status, data: body };
    }

    const retryHeader = Number.parseInt(res.headers.get("Retry-After") ?? "", 10);
    return {
      ok: false,
      status: res.status,
      code: (body && "error" in body && body.error?.code) || "CHAT_ERROR",
      message:
        (body && "error" in body && body.error?.message) ||
        "TA-Bot chưa thể trả lời lúc này. Bạn thử lại sau ít giây nhé.",
      aborted: false,
      retryAfterSec: Number.isFinite(retryHeader)
        ? retryHeader
        : body && "error" in body
          ? body.error?.retryAfterSec
          : undefined,
    };
  } catch {
    if (signal?.aborted && !timedOut) {
      return {
        ok: false,
        status: 499,
        code: "CLIENT_ABORTED",
        message: "Đã dừng phản hồi.",
        aborted: true,
      };
    }
    return {
      ok: false,
      status: timedOut ? 504 : 0,
      code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
      message: timedOut
        ? "Quá thời gian chờ 28 giây. Bạn có thể gửi ngắn hơn hoặc dùng chế độ tách nhanh 0ms."
        : "Đang ngoại tuyến hoặc không kết nối được máy chủ. Bạn vẫn có thể dùng chế độ tách nhanh 0ms!",
      aborted: false,
    };
  } finally {
    window.clearTimeout(timerId);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}
