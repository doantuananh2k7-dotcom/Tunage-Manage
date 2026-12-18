import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AlertTriangle, Database, RefreshCw } from "lucide-react";
import {
  sessionCoordinator,
  useAuthSession,
} from "@/auth/session-coordinator";
import {
  initializeTanageVault,
  resetVaultBootstrapLock,
} from "@/db/seed";
import { mediaUploadEngine } from "@/media/media-upload-engine";
import { detectDisplayMode } from "@/pwa/environment";
import { useVietnamClock } from "@/pwa/useVietnamClock";
import { tanageQueryClient } from "@/queries/query-client";
import { tanageKeys } from "@/queries/query-keys";
import { tutoringRepo } from "@/repositories/tutoring-repo";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { startPomodoroVisibilityBridge } from "@/stores/pomodoro-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { networkController } from "@/sync/network-controller";
import { tanageRealtimeClient } from "@/sync/realtime-client";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";

type VaultInitPhase = "booting" | "ready" | "error";

interface VaultDiagnosticError {
  readonly code: string;
  readonly headline: string;
  readonly detail: string;
}

function classifyVaultError(error: unknown): VaultDiagnosticError {
  if (isQuotaExceededError(error)) {
    return {
      code: "QuotaExceededError",
      headline: "Bộ nhớ thiết bị đã đầy",
      detail:
        "Trình duyệt không đủ dung lượng trống để mở kho dữ liệu Tanage (IndexedDB). Hãy giải phóng bộ nhớ trên điện thoại rồi thử kết nối lại.",
    };
  }

  if (error instanceof Error) {
    const isOpenFailed =
      error.name === "OpenFailedError" ||
      error.name === "InvalidStateError" ||
      /indexeddb|openfailed|backing store|security/i.test(error.message);

    if (isOpenFailed) {
      return {
        code: error.name || "OpenFailedError",
        headline: "Không thể mở kho lưu trữ ngoại tuyến",
        detail:
          "Trình duyệt đang chặn IndexedDB (có thể do Chế độ Ẩn danh hoặc phiên WebKit iOS bị treo sau khi ngủ nền). Hãy thoát chế độ Ẩn danh hoặc bấm thử kết nối lại.",
      };
    }

    return {
      code: error.name || "StorageError",
      headline: "Lỗi khởi tạo kho dữ liệu cục bộ",
      detail: error.message || "Không thể kết nối tới bộ nhớ IndexedDB trên thiết bị.",
    };
  }

  return {
    code: "UnknownStorageError",
    headline: "Không thể kết nối bộ nhớ Tanage",
    detail:
      "Đã xảy ra sự cố bất ngờ khi mở kho IndexedDB cục bộ. Hãy thử kết nối lại.",
  };
}

export interface TanageDataProviderProps {
  readonly children: ReactNode;
}

/**
 * Layer 3 Root Data Orchestrator:
 * 1. Runs StrictMode-safe Seed / Layer-2 Migration (`initializeTanageVault`).
 * 2. Surfaces an actionable Vietnamese diagnostic screen if IndexedDB fails to open.
 * 3. Mounts TanStack QueryClientProvider + NetworkController + ForegroundSyncEngine
 *    + StorageGuard + Pomodoro Visibility Bridge.
 */
export function TanageDataProvider({ children }: TanageDataProviderProps) {
  const [phase, setPhase] = useState<VaultInitPhase>("booting");
  const [diagnostic, setDiagnostic] = useState<VaultDiagnosticError | null>(
    null,
  );
  const [attempt, setAttempt] = useState(0);

  const handleRetryConnect = useCallback(() => {
    resetVaultBootstrapLock();
    setDiagnostic(null);
    setPhase("booting");
    setAttempt((c) => c + 1);
  }, []);

  useEffect(() => {
    let active = true;

    void initializeTanageVault()
      .then(async () => {
        await sessionCoordinator.bootstrap();
        if (!active) return;
        setDiagnostic(null);
        setPhase("ready");
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (isQuotaExceededError(error)) {
          storageGuard.reportQuotaError(error);
        }
        setDiagnostic(classifyVaultError(error));
        setPhase("error");
      });

    return () => {
      active = false;
    };
  }, [attempt]);

  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const authStatus = useAuthSession().status;
  const { clock: vietnamClock } = useVietnamClock();

  // Keep tutoring weekly schedule clean & rolled over on boot and across midnight/Monday boundaries
  useEffect(() => {
    if (phase !== "ready") return undefined;
    let active = true;

    void tutoringRepo
      .syncCurrentWeekRecurringSessions()
      .then((res) => {
        if (!active) return;
        if (
          res.prunedFutureCount > 0 ||
          res.inferredClassesCount > 0 ||
          res.createdCurrentWeekCount > 0
        ) {
          void tanageQueryClient.invalidateQueries({
            queryKey: tanageKeys.tutoring.all,
          });
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, [phase, vietnamClock.isoDateKey, authStatus]);

  useEffect(() => {
    if (
      phase === "ready" &&
      syncTransportMode === "hono_rpc" &&
      authStatus === "authenticated_live"
    ) {
      mediaUploadEngine.scheduleDrain();
    }
  }, [phase, syncTransportMode, authStatus]);

  useEffect(() => {
    if (phase !== "ready") return undefined;

    foregroundSyncEngine.setTransportMode(syncTransportMode);
    if (syncTransportMode === "loopback") {
      foregroundSyncEngine.setAuthPaused(false);
      tanageRealtimeClient.setEnabled(false);
    } else {
      const authState = sessionCoordinator.getSnapshot();
      const canRunLive =
        authState.user !== null && !authState.reauthRequired;
      foregroundSyncEngine.setAuthPaused(!canRunLive);
      tanageRealtimeClient.setAuthBlocked(!canRunLive);
      tanageRealtimeClient.setEnabled(true);
      if (canRunLive) {
        foregroundSyncEngine.scheduleFlush();
        mediaUploadEngine.scheduleDrain();
      } else {
        void sessionCoordinator.refreshFromServer({
          justSignedInViaOtp: false,
        });
      }
    }
    return undefined;
  }, [phase, syncTransportMode]);

  useEffect(() => {
    if (phase !== "ready") return undefined;

    const initialMode = useDeviceSettingsStore.getState().syncTransportMode;
    foregroundSyncEngine.setTransportMode(initialMode);
    tanageRealtimeClient.setEnabled(initialMode === "hono_rpc");

    networkController.start();
    foregroundSyncEngine.start();
    mediaUploadEngine.start();
    tanageRealtimeClient.start();
    const stopPomodoroBridge = startPomodoroVisibilityBridge();
    void storageGuard.inspect(detectDisplayMode() === "standalone");

    return () => {
      stopPomodoroBridge();
      tanageRealtimeClient.destroy();
      mediaUploadEngine.stop();
      foregroundSyncEngine.stop();
      networkController.stop();
    };
  }, [phase]);

  if (phase === "error" && diagnostic) {
    return (
      <div className="flex h-[100dvh] w-full justify-center overflow-hidden bg-stage">
        <div className="tanage-safe-top tanage-safe-bottom tanage-safe-x flex h-full w-full max-w-[430px] flex-col items-center justify-center bg-canvas px-6 text-center text-text-main">
          <div className="flex h-14 w-14 items-center justify-center rounded-3xl border border-alert-coral/40 bg-alert-coral/15 text-alert-coral shadow-lg">
            <AlertTriangle className="h-7 w-7" aria-hidden="true" />
          </div>
          <h1 className="mt-4 text-base font-bold tracking-tight text-text-main">
            {diagnostic.headline}
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-text-muted">
            {diagnostic.detail}
          </p>
          <p className="mt-2 rounded-full border border-border-glass bg-surface-subtle px-3 py-1 font-mono text-[11px] text-text-muted">
            Mã chẩn đoán: {diagnostic.code}
          </p>
          <button
            type="button"
            onClick={handleRetryConnect}
            className="tanage-chrome mt-6 inline-flex min-h-[48px] w-full max-w-[280px] items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-bold text-accent-lime-foreground shadow-md active:scale-95"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>Thử kết nối lại bộ nhớ</span>
          </button>
        </div>
      </div>
    );
  }

  if (phase === "booting") {
    return (
      <div className="flex h-[100dvh] w-full justify-center overflow-hidden bg-stage">
        <div className="flex h-full w-full max-w-[430px] flex-col items-center justify-center gap-3 bg-canvas px-6 text-text-main">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-accent-lime/40 bg-primary text-accent-lime shadow-lg">
            <Database className="h-5 w-5 animate-pulse" aria-hidden="true" />
          </div>
          <p className="text-xs font-semibold text-text-muted">
            Đang mở kho bộ nhớ ngoại tuyến Tanage...
          </p>
        </div>
      </div>
    );
  }

  return (
    <QueryClientProvider client={tanageQueryClient}>
      {children}
    </QueryClientProvider>
  );
}
