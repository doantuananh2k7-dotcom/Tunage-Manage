import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode, RefObject } from "react";

export type GestureLockState =
  | "idle"
  | "pull-search"
  | "swipe-x"
  | "dnd-reorder"
  | "radial-fab";

export const EDGE_DEAD_ZONE_PX = 24;
const GESTURE_WATCHDOG_MS = 8_000;

/**
 * Returns true if a pointerdown X coordinate lies within the 24px OS Back swipe
 * edge dead-zone on either side of the shell container (Samsung One UI / iOS Safari).
 */
export function isInsideEdgeDeadZone(
  clientX: number,
  containerRect: Pick<DOMRect, "left" | "right"> | null,
): boolean {
  if (!containerRect) {
    if (typeof window === "undefined") return false;
    return (
      clientX <= EDGE_DEAD_ZONE_PX ||
      clientX >= window.innerWidth - EDGE_DEAD_ZONE_PX
    );
  }
  return (
    clientX - containerRect.left <= EDGE_DEAD_ZONE_PX ||
    containerRect.right - clientX <= EDGE_DEAD_ZONE_PX
  );
}

export interface GestureLockContextValue {
  readonly gestureLock: GestureLockState;
  readonly lockRef: RefObject<GestureLockState>;
  readonly acquireLock: (next: Exclude<GestureLockState, "idle">) => boolean;
  readonly releaseLock: (expected?: Exclude<GestureLockState, "idle">) => void;
  readonly forceResetLock: () => void;
  readonly notifyGestureActivity: () => void;
}

const GestureLockContext = createContext<GestureLockContextValue | null>(null);

export function GestureLockProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const [gestureLock, setGestureLock] = useState<GestureLockState>("idle");
  const lockRef = useRef<GestureLockState>("idle");
  const watchdogTimerRef = useRef<number | null>(null);

  const clearWatchdog = useCallback(() => {
    if (watchdogTimerRef.current !== null) {
      window.clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
  }, []);

  const forceResetLock = useCallback(() => {
    clearWatchdog();
    if (lockRef.current !== "idle") {
      lockRef.current = "idle";
      setGestureLock("idle");
    }
  }, [clearWatchdog]);

  const armWatchdog = useCallback(() => {
    clearWatchdog();
    if (typeof window === "undefined") return;
    watchdogTimerRef.current = window.setTimeout(() => {
      if (lockRef.current !== "idle") {
        lockRef.current = "idle";
        setGestureLock("idle");
      }
      watchdogTimerRef.current = null;
    }, GESTURE_WATCHDOG_MS);
  }, [clearWatchdog]);

  const acquireLock = useCallback(
    (next: Exclude<GestureLockState, "idle">): boolean => {
      if (lockRef.current !== "idle" && lockRef.current !== next) {
        return false;
      }
      if (lockRef.current !== next) {
        lockRef.current = next;
        setGestureLock(next);
      }
      armWatchdog();
      return true;
    },
    [armWatchdog],
  );

  const releaseLock = useCallback(
    (expected?: Exclude<GestureLockState, "idle">) => {
      if (expected && lockRef.current !== expected) {
        return;
      }
      clearWatchdog();
      if (lockRef.current !== "idle") {
        lockRef.current = "idle";
        setGestureLock("idle");
      }
    },
    [clearWatchdog],
  );

  const notifyGestureActivity = useCallback(() => {
    if (lockRef.current !== "idle") {
      armWatchdog();
    }
  }, [armWatchdog]);

  // Global OS interruption guards + pointermove watchdog refresh
  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleInterrupted = () => {
      forceResetLock();
    };

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        forceResetLock();
      }
    };

    const handlePointerMove = () => {
      if (lockRef.current !== "idle") {
        armWatchdog();
      }
    };

    window.addEventListener("pointercancel", handleInterrupted);
    window.addEventListener("touchcancel", handleInterrupted);
    window.addEventListener("blur", handleInterrupted);
    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      clearWatchdog();
      window.removeEventListener("pointercancel", handleInterrupted);
      window.removeEventListener("touchcancel", handleInterrupted);
      window.removeEventListener("blur", handleInterrupted);
      window.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [armWatchdog, clearWatchdog, forceResetLock]);

  const value = useMemo<GestureLockContextValue>(
    () => ({
      gestureLock,
      lockRef,
      acquireLock,
      releaseLock,
      forceResetLock,
      notifyGestureActivity,
    }),
    [gestureLock, acquireLock, releaseLock, forceResetLock, notifyGestureActivity],
  );

  return createElement(GestureLockContext.Provider, { value }, children);
}

export function useGestureLock(): GestureLockContextValue {
  const ctx = useContext(GestureLockContext);
  if (!ctx) {
    throw new Error("useGestureLock must be used inside GestureLockProvider");
  }
  return ctx;
}
