import { useSyncExternalStore } from "react";
import { getPWAEnvironment } from "@/pwa/environment";

export type StorageGuardStatus =
  | "persisted"
  | "ios_standalone_isolated"
  | "standard"
  | "unsupported"
  | "quota_warning";

export interface StorageGuardSnapshot {
  readonly status: StorageGuardStatus;
  readonly label: string;
  readonly persisted: boolean;
  readonly usageBytes: number | null;
  readonly quotaBytes: number | null;
  readonly usagePercent: number | null;
  readonly quotaErrorMessage: string | null;
  readonly checkedAt: number | null;
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "QuotaExceededError") return true;
  if (
    "inner" in error &&
    error.inner instanceof Error &&
    error.inner.name === "QuotaExceededError"
  ) {
    return true;
  }
  return /quota/i.test(error.message);
}

function buildInitialSnapshot(): StorageGuardSnapshot {
  const env = getPWAEnvironment();
  const isIOSStandalone = env.os === "ios" && env.displayMode === "standalone";

  if (isIOSStandalone) {
    return {
      status: "ios_standalone_isolated",
      label:
        "Phân vùng Màn hình chính (Cách ly an toàn — Khuyên sao lưu JSON định kỳ)",
      persisted: false,
      usageBytes: null,
      quotaBytes: null,
      usagePercent: null,
      quotaErrorMessage: null,
      checkedAt: null,
    };
  }

  return {
    status:
      typeof navigator !== "undefined" && Boolean(navigator.storage)
        ? "standard"
        : "unsupported",
    label:
      typeof navigator !== "undefined" && Boolean(navigator.storage)
        ? "Lưu trữ tiêu chuẩn trình duyệt"
        : "Trình duyệt chưa hỗ trợ StorageManager API",
    persisted: false,
    usageBytes: null,
    quotaBytes: null,
    usagePercent: null,
    quotaErrorMessage: null,
    checkedAt: null,
  };
}

class StorageGuardController {
  private snapshot: StorageGuardSnapshot = buildInitialSnapshot();
  private listeners = new Set<() => void>();

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getSnapshot = (): StorageGuardSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  reportQuotaError(error: unknown): void {
    const message = isQuotaExceededError(error)
      ? "Bộ nhớ thiết bị gần đầy (QuotaExceededError). Hãy xuất bản sao lưu JSON và giải phóng dung lượng."
      : error instanceof Error
        ? error.message
        : "Không thể ghi vào bộ nhớ cục bộ.";

    this.snapshot = {
      ...this.snapshot,
      status: "quota_warning",
      label: "Cảnh báo hạn mức bộ nhớ thiết bị",
      quotaErrorMessage: message,
      checkedAt: Date.now(),
    };
    this.emit();
  }

  clearQuotaError(): void {
    if (this.snapshot.quotaErrorMessage === null) return;
    this.snapshot = {
      ...this.snapshot,
      quotaErrorMessage: null,
    };
    this.emit();
  }

  async inspect(requestPersist = false): Promise<StorageGuardSnapshot> {
    const env = getPWAEnvironment();
    const isIOSStandalone =
      env.os === "ios" && env.displayMode === "standalone";

    if (typeof navigator === "undefined" || !navigator.storage) {
      this.snapshot = {
        status: isIOSStandalone ? "ios_standalone_isolated" : "unsupported",
        label: isIOSStandalone
          ? "Phân vùng Màn hình chính (Cách ly an toàn — Khuyên sao lưu JSON định kỳ)"
          : "Trình duyệt chưa hỗ trợ StorageManager API",
        persisted: false,
        usageBytes: null,
        quotaBytes: null,
        usagePercent: null,
        quotaErrorMessage: this.snapshot.quotaErrorMessage,
        checkedAt: Date.now(),
      };
      this.emit();
      return this.snapshot;
    }

    let persisted = false;
    let usageBytes: number | null = null;
    let quotaBytes: number | null = null;

    try {
      if (typeof navigator.storage.persisted === "function") {
        persisted = await navigator.storage.persisted();
      }
      if (
        !persisted &&
        requestPersist &&
        typeof navigator.storage.persist === "function"
      ) {
        persisted = await navigator.storage.persist();
      }
      if (typeof navigator.storage.estimate === "function") {
        const estimate = await navigator.storage.estimate();
        usageBytes =
          typeof estimate.usage === "number" && Number.isFinite(estimate.usage)
            ? estimate.usage
            : null;
        quotaBytes =
          typeof estimate.quota === "number" && Number.isFinite(estimate.quota)
            ? estimate.quota
            : null;
      }
    } catch (error) {
      if (isQuotaExceededError(error)) {
        this.reportQuotaError(error);
        return this.snapshot;
      }
    }

    const usagePercent =
      usageBytes !== null && quotaBytes !== null && quotaBytes > 0
        ? Math.min(100, Math.round((usageBytes / quotaBytes) * 1000) / 10)
        : null;

    let status: StorageGuardStatus;
    let label: string;

    if (this.snapshot.quotaErrorMessage !== null || (usagePercent !== null && usagePercent >= 90)) {
      status = "quota_warning";
      label = "Bộ nhớ cục bộ sắp đầy — Khuyên xuất sao lưu JSON ngay";
    } else if (persisted) {
      status = "persisted";
      label = "Đã khóa bảo vệ bộ nhớ bền vững (Persistent Storage)";
    } else if (isIOSStandalone) {
      status = "ios_standalone_isolated";
      label =
        "Phân vùng Màn hình chính (Cách ly an toàn — Khuyên sao lưu JSON định kỳ)";
    } else {
      status = "standard";
      label = "Lưu trữ tiêu chuẩn trình duyệt (chưa khóa bền vững)";
    }

    this.snapshot = {
      status,
      label,
      persisted,
      usageBytes,
      quotaBytes,
      usagePercent,
      quotaErrorMessage: this.snapshot.quotaErrorMessage,
      checkedAt: Date.now(),
    };
    this.emit();
    return this.snapshot;
  }
}

export const storageGuard = new StorageGuardController();

export function useStorageGuard(): StorageGuardSnapshot {
  return useSyncExternalStore(
    storageGuard.subscribe,
    storageGuard.getSnapshot,
    storageGuard.getSnapshot,
  );
}
