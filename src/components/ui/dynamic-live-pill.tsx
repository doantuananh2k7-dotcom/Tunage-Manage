import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, m } from "motion/react";
import NumberFlow from "@number-flow/react";
import {
  CheckCircle2,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Timer,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { cn } from "@/lib/cn";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { SPRING_MORPH, SPRING_TAP } from "@/lib/motion-springs";
import { useDailyVitalsQuery } from "@/queries/use-routine-queries";
import { usePomodoroStore } from "@/stores/pomodoro-store";
import { useRealtimeState } from "@/sync/realtime-client";

/**
 * Quiet-by-default header chip:
 * Renders ONLY when a Pomodoro session is actively running/paused (locally or on a second device).
 * When idle, stays completely invisible so the 1-row header remains calm and clean.
 */
export function DynamicLivePill() {
  const status = usePomodoroStore((s) => s.status);
  const focusLabel = usePomodoroStore((s) => s.focusLabel);
  const endAtEpochMs = usePomodoroStore((s) => s.endAtEpochMs);
  const pausedRemainingSec = usePomodoroStore((s) => s.pausedRemainingSec);
  const startSession = usePomodoroStore((s) => s.startSession);
  const pauseSession = usePomodoroStore((s) => s.pauseSession);
  const resumeSession = usePomodoroStore((s) => s.resumeSession);
  const addMinutes = usePomodoroStore((s) => s.addMinutes);
  const resetSession = usePomodoroStore((s) => s.resetSession);
  const getRemainingSec = usePomodoroStore((s) => s.getRemainingSec);
  const reconcileAndCreditIfCompleted = usePomodoroStore(
    (s) => s.reconcileAndCreditIfCompleted,
  );
  const completeSessionEarly = usePomodoroStore((s) => s.completeSessionEarly);

  const today = getTodayDateKeyVN();
  const vitalsQuery = useDailyVitalsQuery(today);
  const realtime = useRealtimeState();

  const remoteFocus =
    status === "idle" &&
    realtime.activeFocus !== null &&
    realtime.activeFocus.deviceId !== realtime.localDeviceId &&
    (realtime.activeFocus.status === "paused" ||
      realtime.activeFocus.endAtEpochMs === null ||
      realtime.activeFocus.endAtEpochMs > Date.now())
      ? realtime.activeFocus
      : null;

  const [expanded, setExpanded] = useState(false);
  const [remainingSec, setRemainingSec] = useState<number>(() =>
    getRemainingSec(),
  );
  const [remoteRemainingSec, setRemoteRemainingSec] = useState<number>(0);

  const closePanel = useCallback(() => {
    setExpanded(false);
  }, []);

  useOverlayBackBridge(expanded, closePanel);

  useEffect(() => {
    let active = true;

    const syncTick = () => {
      const nowMs = Date.now();
      const rem = usePomodoroStore.getState().getRemainingSec(nowMs);
      if (active) {
        setRemainingSec((prev) => (prev === rem ? prev : rem));
      }

      const currentState = usePomodoroStore.getState();
      if (
        currentState.status === "running" &&
        currentState.endAtEpochMs !== null &&
        nowMs >= currentState.endAtEpochMs
      ) {
        void reconcileAndCreditIfCompleted(nowMs).then((res) => {
          if (!active) return;
          if (res.completed && res.minutesCredited > 0) {
            haptics.success();
            toast.success(
              `Xong phiên tập trung! Đã cộng +${res.minutesCredited} phút.`,
            );
          }
          setRemainingSec(usePomodoroStore.getState().getRemainingSec());
        });
      }
    };

    syncTick();

    if (status !== "running") {
      return undefined;
    }

    const intervalId = window.setInterval(syncTick, 500);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [
    endAtEpochMs,
    pausedRemainingSec,
    reconcileAndCreditIfCompleted,
    status,
  ]);

  useEffect(() => {
    if (!remoteFocus) {
      setRemoteRemainingSec(0);
      return undefined;
    }

    const computeRemoteSec = () => {
      if (
        remoteFocus.status === "running" &&
        remoteFocus.endAtEpochMs !== null
      ) {
        return Math.max(
          0,
          Math.ceil((remoteFocus.endAtEpochMs - Date.now()) / 1000),
        );
      }
      return Math.max(0, remoteFocus.remainingSec);
    };

    setRemoteRemainingSec(computeRemoteSec());
    if (remoteFocus.status !== "running") {
      return undefined;
    }

    const timerId = window.setInterval(() => {
      const next = computeRemoteSec();
      setRemoteRemainingSec((prev) => (prev === next ? prev : next));
    }, 500);

    return () => {
      window.clearInterval(timerId);
    };
  }, [remoteFocus]);

  const hasLiveRemoteFocus =
    remoteFocus !== null &&
    (remoteFocus.status === "paused" || remoteRemainingSec > 0);
  const isRunning = status === "running";
  const isPaused = status === "paused";
  const isActive = isRunning || isPaused;

  if (!isActive && !hasLiveRemoteFocus) {
    return null;
  }

  const displayRemainingSec = isActive
    ? remainingSec
    : hasLiveRemoteFocus
      ? remoteRemainingSec
      : 25 * 60;
  const minutes = Math.floor(displayRemainingSec / 60);
  const seconds = displayRemainingSec % 60;
  const focusMinutesToday = vitalsQuery.data?.focusMinutes ?? 0;

  const handleCompleteEarly = () => {
    haptics.success();
    void completeSessionEarly().then((res) => {
      if (res.completed && res.minutesCredited > 0) {
        toast.success(`Đã hoàn thành (+${res.minutesCredited} phút tập trung)`);
      } else {
        toast.success("Đã hoàn thành phiên tập trung");
      }
    });
    setExpanded(false);
  };

  return (
    <div className="relative">
      <m.button
        type="button"
        whileTap={{ scale: 0.96 }}
        transition={SPRING_TAP}
        onClick={() => {
          haptics.tick();
          setExpanded((prev) => !prev);
        }}
        aria-expanded={expanded}
        aria-label="Điều khiển Pomodoro đang chạy"
        className={cn(
          "tanage-chrome flex min-h-[34px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-bold transition-colors",
          isRunning
            ? "border-accent-lime/70 bg-accent-lime/15 text-primary dark:text-accent-lime"
            : isPaused
              ? "border-highlight-gold/60 bg-highlight-gold/15 text-highlight-gold"
              : "border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
        )}
      >
        {isActive ? (
          <Timer className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Radio className="h-3.5 w-3.5 shrink-0 animate-pulse" aria-hidden="true" />
        )}
        <span className="tanage-tabular flex items-center font-mono">
          <NumberFlow value={minutes} format={{ minimumIntegerDigits: 2 }} />
          <span>:</span>
          <NumberFlow value={seconds} format={{ minimumIntegerDigits: 2 }} />
        </span>
      </m.button>

      <AnimatePresence>
        {expanded && (
          <>
            <m.div
              key="pill-backdrop"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={closePanel}
              className="fixed inset-0 z-40 bg-black/35"
            />
            <m.div
              key="pill-card"
              initial={{ opacity: 0, y: -8, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.95 }}
              transition={SPRING_MORPH}
              role="dialog"
              aria-label="Điều khiển Tập trung (Pomodoro)"
              className="absolute top-[calc(100%+8px)] right-0 z-50 w-[min(316px,calc(100vw-32px))] rounded-3xl border border-border-glass bg-surface-solid p-4 text-text-main shadow-2xl"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-bold text-text-main">
                    {isActive
                      ? focusLabel
                      : hasLiveRemoteFocus
                        ? remoteFocus.focusLabel
                        : "Tập trung (Pomodoro)"}
                  </p>
                  <p className="tanage-tabular mt-0.5 text-[12px] text-text-muted">
                    Hôm nay: <strong className="text-text-main">{focusMinutesToday}</strong> phút
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closePanel}
                  aria-label="Đóng bảng Pomodoro"
                  className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-surface-subtle text-text-muted hover:text-text-main"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="tanage-tabular mt-3 flex items-center justify-center rounded-2xl bg-surface-subtle py-3 font-mono text-3xl font-extrabold text-primary dark:text-accent-lime">
                <NumberFlow value={minutes} format={{ minimumIntegerDigits: 2 }} />
                <span>:</span>
                <NumberFlow value={seconds} format={{ minimumIntegerDigits: 2 }} />
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2">
                {!isActive ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.success();
                        startSession(25, "Tập trung 25p");
                      }}
                      className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl bg-accent-lime px-3 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
                    >
                      <Play className="h-4 w-4 fill-current" />
                      <span>25 phút</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.success();
                        startSession(50, "Tập trung 50p");
                      }}
                      className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle px-3 text-[13px] font-semibold text-text-main active:scale-95"
                    >
                      <Play className="h-4 w-4" />
                      <span>50 phút</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        if (isRunning) pauseSession();
                        else resumeSession();
                      }}
                      className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl bg-accent-lime px-3 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
                    >
                      {isRunning ? (
                        <>
                          <Pause className="h-4 w-4" />
                          <span>Tạm dừng</span>
                        </>
                      ) : (
                        <>
                          <Play className="h-4 w-4 fill-current" />
                          <span>Tiếp tục</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        addMinutes(5);
                      }}
                      className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1 rounded-2xl border border-border-glass bg-surface-subtle px-3 text-[13px] font-semibold text-text-main active:scale-95"
                    >
                      <Plus className="h-4 w-4" />
                      <span>+5 phút</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleCompleteEarly}
                      className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl bg-primary px-3 text-[13px] font-semibold text-primary-foreground active:scale-95"
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      <span>Hoàn thành</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        resetSession();
                        setExpanded(false);
                      }}
                      className="tanage-chrome flex min-h-[44px] items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle px-3 text-[13px] font-semibold text-text-muted active:scale-95"
                    >
                      <RotateCcw className="h-4 w-4" />
                      <span>Hủy</span>
                    </button>
                  </>
                )}
              </div>
            </m.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}

export { DynamicLivePill as TanageDynamicPill };
