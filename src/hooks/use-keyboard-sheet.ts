import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AnimationEvent as ReactAnimationEvent, CSSProperties } from "react";
import { isEditableElementFocused } from "@/hooks/use-visual-viewport-keyboard";

/* ============================================================================
 * Tanage iOS-Safari-Safe Keyboard Sheet Hook (`useKeyboardSheet`)
 *
 * Tracks `window.visualViewport` (`resize` + `scroll`) to dynamically anchor
 * Vaul Bottom Sheet (`repositionInputs={false}`) so the iPhone virtual keyboard
 * NEVER covers the chat input bar or pushes the sheet off-screen:
 *   - Subtracts `max(env(safe-area-inset-top, 0px), 44px)` top clearance.
 *   - Triggers `forceSync` at 180ms & 360ms after `focusin` AND on `animationend`.
 *   - Resets `window.scrollTo(0, 0)` while open to undo iOS Safari viewport pan.
 * ========================================================================== */

export interface UseKeyboardSheetOptions {
  readonly maxHeightPct?: number;
  readonly fullHeightWhenKeyboardOpen?: boolean;
  readonly minTopClearancePx?: number;
}

export interface KeyboardSheetGeometry {
  readonly sheetStyle: CSSProperties;
  readonly isKeyboardOpen: boolean;
  readonly viewportHeight: number;
  readonly forceSync: () => void;
  readonly onAnimationEnd: (event?: ReactAnimationEvent<HTMLElement>) => void;
}

function readSafeAreaTopPx(minClearancePx: number): number {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return minClearancePx;
  }
  try {
    const probe = document.createElement("div");
    probe.style.position = "fixed";
    probe.style.top = "0";
    probe.style.left = "0";
    probe.style.paddingTop = "env(safe-area-inset-top, 0px)";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    document.body.appendChild(probe);
    const parsed = Number.parseFloat(
      window.getComputedStyle(probe).paddingTop || "0",
    );
    document.body.removeChild(probe);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(Math.ceil(parsed), minClearancePx);
    }
  } catch {
    // Fall back to safe minimum
  }
  return minClearancePx;
}

export function useKeyboardSheet(
  open: boolean,
  options: UseKeyboardSheetOptions = {},
): KeyboardSheetGeometry {
  const maxHeightPct = options.maxHeightPct ?? 92;
  const fullHeightWhenKeyboardOpen = options.fullHeightWhenKeyboardOpen ?? true;
  const minTopClearancePx = options.minTopClearancePx ?? 44;

  const baselineHeightRef = useRef<number>(
    typeof window !== "undefined" ? window.innerHeight : 800,
  );
  const safeTopPxRef = useRef<number>(minTopClearancePx);

  const [metrics, setMetrics] = useState<{
    readonly top: number;
    readonly height: number;
    readonly maxHeight: number;
    readonly isKeyboardOpen: boolean;
    readonly viewportHeight: number;
  }>(() => {
    const h = typeof window !== "undefined" ? window.innerHeight : 800;
    const avail = Math.max(280, h - minTopClearancePx);
    const pctHeight = Math.round((h * maxHeightPct) / 100);
    const clamped = Math.min(avail, pctHeight);
    return {
      top: Math.max(minTopClearancePx, h - clamped),
      height: clamped,
      maxHeight: avail,
      isKeyboardOpen: false,
      viewportHeight: h,
    };
  });

  const syncGeometry = useCallback(() => {
    if (typeof window === "undefined") return;

    const vv = window.visualViewport;
    const vvHeight = Math.round(vv ? vv.height : window.innerHeight);
    const vvOffsetTop = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
    const editableFocused = isEditableElementFocused(document.activeElement);

    if (!editableFocused && vvHeight > baselineHeightRef.current - 40) {
      baselineHeightRef.current = Math.max(window.innerHeight, vvHeight);
    }

    const kbDrop = Math.max(0, baselineHeightRef.current - vvHeight);
    const kbInset = vv
      ? Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)))
      : 0;
    const isKeyboardOpen = editableFocused && (kbInset > 80 || kbDrop > 110);

    const topClearance = Math.max(safeTopPxRef.current, minTopClearancePx);
    const maxAvailHeight = Math.max(240, vvHeight - topClearance);

    const targetHeight =
      isKeyboardOpen && fullHeightWhenKeyboardOpen
        ? maxAvailHeight
        : Math.min(maxAvailHeight, Math.round((vvHeight * maxHeightPct) / 100));

    const computedTop = Math.max(
      vvOffsetTop + topClearance,
      vvOffsetTop + vvHeight - targetHeight,
    );

    setMetrics((prev) => {
      // Ignore tiny <= 4px subpixel/scrollbar oscillations when keyboard state is unchanged
      const sameKeyboardState = prev.isKeyboardOpen === isKeyboardOpen;
      if (
        sameKeyboardState &&
        Math.abs(prev.top - computedTop) <= 4 &&
        Math.abs(prev.height - targetHeight) <= 4 &&
        Math.abs(prev.maxHeight - maxAvailHeight) <= 4
      ) {
        return prev;
      }
      return {
        top: computedTop,
        height: targetHeight,
        maxHeight: maxAvailHeight,
        isKeyboardOpen,
        viewportHeight: vvHeight,
      };
    });
  }, [fullHeightWhenKeyboardOpen, maxHeightPct, minTopClearancePx]);

  const forceSync = useCallback(() => {
    syncGeometry();
  }, [syncGeometry]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return undefined;

    safeTopPxRef.current = readSafeAreaTopPx(minTopClearancePx);
    baselineHeightRef.current = Math.max(
      window.innerHeight,
      window.visualViewport?.height ?? window.innerHeight,
    );

    let rafId = 0;
    const timers = new Set<number>();

    const clearTimers = () => {
      for (const id of timers) {
        window.clearTimeout(id);
      }
      timers.clear();
    };

    const scheduleRafSync = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(syncGeometry);
    };

    const scheduleDelayedSync = (delays: readonly number[]) => {
      clearTimers();
      for (const delayMs of delays) {
        const id = window.setTimeout(() => {
          timers.delete(id);
          syncGeometry();
        }, delayMs);
        timers.add(id);
      }
    };

    const resetPageScrollOnce = () => {
      if (window.scrollY > 4 || window.scrollX > 4) {
        try {
          window.scrollTo(0, 0);
        } catch {
          // Ignore non-scrollable environments
        }
      }
    };

    const handleFocusIn = () => {
      resetPageScrollOnce();
      scheduleRafSync();
      // iOS Safari keyboard animation settles in 2 waves (~180ms & ~360ms)
      scheduleDelayedSync([180, 360]);
    };

    const handleFocusOut = () => {
      scheduleRafSync();
      scheduleDelayedSync([180]);
    };

    resetPageScrollOnce();
    syncGeometry();
    scheduleDelayedSync([120]);

    const vv = window.visualViewport;
    vv?.addEventListener("resize", scheduleRafSync);
    vv?.addEventListener("scroll", scheduleRafSync);
    window.addEventListener("resize", scheduleRafSync);
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);

    return () => {
      window.cancelAnimationFrame(rafId);
      clearTimers();
      vv?.removeEventListener("resize", scheduleRafSync);
      vv?.removeEventListener("scroll", scheduleRafSync);
      window.removeEventListener("resize", scheduleRafSync);
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
    };
  }, [minTopClearancePx, open, syncGeometry]);

  const onAnimationEnd = useCallback(
    (event?: ReactAnimationEvent<HTMLElement>) => {
      // STRICT: Ignore bubbled animationend events from child elements (mascot, loaders, dots)
      if (event && event.target !== event.currentTarget) {
        return;
      }
      if (open) {
        forceSync();
      }
    },
    [forceSync, open],
  );

  const sheetStyle = useMemo<CSSProperties>(
    () => ({
      top: `${metrics.top}px`,
      height: `${metrics.height}px`,
      maxHeight: `min(${metrics.maxHeight}px, calc(100dvh - max(env(safe-area-inset-top, 0px), ${minTopClearancePx}px)))`,
      bottom: "auto",
    }),
    [metrics.height, metrics.maxHeight, metrics.top, minTopClearancePx],
  );

  return {
    sheetStyle,
    isKeyboardOpen: metrics.isKeyboardOpen,
    viewportHeight: metrics.viewportHeight,
    forceSync,
    onAnimationEnd,
  };
}
