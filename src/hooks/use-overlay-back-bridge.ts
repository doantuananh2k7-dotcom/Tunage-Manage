import { useEffect, useId, useRef } from "react";

interface OverlayStackEntry {
  readonly id: string;
  onClose: () => void;
}

interface CloseWatcherInstance {
  onclose: ((this: CloseWatcherInstance, ev: Event) => unknown) | null;
  close(): void;
  destroy(): void;
}

interface CloseWatcherConstructor {
  new (): CloseWatcherInstance;
}

declare global {
  interface Window {
    CloseWatcher?: CloseWatcherConstructor;
  }
}

const overlayStack: OverlayStackEntry[] = [];
let activeCloseWatcher: CloseWatcherInstance | null = null;
let pushedHistoryDepth = 0;
let pendingHistoryBackCount = 0;
let historyBackScheduled = false;
let popstateListenerAttached = false;
let lockScreenActive = false;

export function setOverlayBackBridgeLocked(locked: boolean): void {
  lockScreenActive = locked;
}

function hasCloseWatcherSupport(): boolean {
  return (
    typeof window !== "undefined" && typeof window.CloseWatcher === "function"
  );
}

function destroyCloseWatcher(): void {
  if (activeCloseWatcher) {
    try {
      activeCloseWatcher.onclose = null;
      activeCloseWatcher.destroy();
    } catch {
      // Ignore already-closed watcher
    }
    activeCloseWatcher = null;
  }
}

function ensureCloseWatcherForStack(): void {
  if (!hasCloseWatcherSupport() || !window.CloseWatcher) return;
  if (overlayStack.length === 0) {
    destroyCloseWatcher();
    return;
  }
  if (activeCloseWatcher) return;

  try {
    const watcher = new window.CloseWatcher();
    watcher.onclose = () => {
      activeCloseWatcher = null;
      if (lockScreenActive) {
        ensureCloseWatcherForStack();
        return;
      }
      const top = overlayStack.pop();
      if (top) {
        top.onClose();
      }
      // If another nested sheet remains below, arm a fresh CloseWatcher strictly for it
      if (overlayStack.length > 0) {
        queueMicrotask(() => {
          ensureCloseWatcherForStack();
        });
      }
    };
    activeCloseWatcher = watcher;
  } catch {
    // Fallback gracefully if CloseWatcher constructor requires user activation
    activeCloseWatcher = null;
  }
}

function handlePopStateFallback(): void {
  if (lockScreenActive) return;

  if (overlayStack.length > 0) {
    const top = overlayStack.pop();
    if (pushedHistoryDepth > 0) {
      pushedHistoryDepth -= 1;
    }
    if (top) {
      top.onClose();
    }
    return;
  }

  if (pushedHistoryDepth > 0) {
    pushedHistoryDepth -= 1;
  }
}

function ensurePopStateListener(): void {
  if (popstateListenerAttached || typeof window === "undefined") return;
  window.addEventListener("popstate", handlePopStateFallback);
  popstateListenerAttached = true;
}

function flushQueuedHistoryReclaim(): void {
  if (historyBackScheduled) return;
  historyBackScheduled = true;

  queueMicrotask(() => {
    historyBackScheduled = false;
    // Reclaim only surplus history entries if no new overlay opened in the same tick
    const surplus = Math.min(
      pendingHistoryBackCount,
      Math.max(0, pushedHistoryDepth - overlayStack.length),
    );
    pendingHistoryBackCount = 0;

    if (surplus <= 0 || typeof window === "undefined") return;
    pushedHistoryDepth = Math.max(0, pushedHistoryDepth - surplus);
    try {
      window.history.go(-surplus);
    } catch {
      // Ignore restricted history API
    }
  });
}

function registerOverlayEntry(entry: OverlayStackEntry): void {
  const existingIdx = overlayStack.findIndex((item) => item.id === entry.id);
  if (existingIdx !== -1) {
    overlayStack[existingIdx]!.onClose = entry.onClose;
    return;
  }

  overlayStack.push(entry);

  if (hasCloseWatcherSupport()) {
    ensureCloseWatcherForStack();
    return;
  }

  if (typeof window === "undefined") return;
  ensurePopStateListener();

  // If a sibling sheet just closed in the same microtask, reuse its pending history entry
  if (pendingHistoryBackCount > 0) {
    pendingHistoryBackCount -= 1;
    try {
      window.history.replaceState(
        {
          ...(typeof window.history.state === "object" &&
          window.history.state !== null
            ? window.history.state
            : {}),
          tanageOverlayDepth: overlayStack.length,
        },
        "",
      );
    } catch {
      // Ignore history error
    }
    return;
  }

  if (overlayStack.length > pushedHistoryDepth) {
    pushedHistoryDepth += 1;
    try {
      window.history.pushState(
        {
          ...(typeof window.history.state === "object" &&
          window.history.state !== null
            ? window.history.state
            : {}),
          tanageOverlayDepth: overlayStack.length,
        },
        "",
      );
    } catch {
      // Ignore history error
    }
  }
}

function unregisterOverlayEntry(id: string): void {
  const idx = overlayStack.findIndex((item) => item.id === id);
  if (idx === -1) return;
  overlayStack.splice(idx, 1);

  if (hasCloseWatcherSupport()) {
    if (overlayStack.length === 0) {
      destroyCloseWatcher();
    }
    return;
  }

  if (pushedHistoryDepth > overlayStack.length) {
    pendingHistoryBackCount += 1;
    flushQueuedHistoryReclaim();
  }
}

/**
 * Centralized LIFO Android Back / iOS History bridge for bottom sheets & overlays.
 * Uses CloseWatcher when supported and coalesced History entries on iOS WebKit.
 */
export function useOverlayBackBridge(
  open: boolean,
  onClose: () => void,
  disabled = false,
): void {
  const id = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || disabled) {
      unregisterOverlayEntry(id);
      return;
    }

    registerOverlayEntry({
      id,
      onClose: () => onCloseRef.current(),
    });

    return () => {
      unregisterOverlayEntry(id);
    };
  }, [open, disabled, id]);
}
