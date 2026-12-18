import { QueryClient, focusManager } from "@tanstack/react-query";

const MOBILE_FOCUS_DEBOUNCE_MS = 200;

let focusListenerConfigured = false;

/**
 * Configures TanStack Query's focusManager strictly for mobile PWA lifecycles:
 * - Uses ONLY `visibilitychange` (avoids duplicate `focus` + `visibilitychange` storms).
 * - Delays `handleFocus(true)` by 200ms (with cancel on rapid hide) so iOS WebKit's
 *   IDBDatabase connection finishes stabilizing (~180ms) after waking from suspension.
 */
export function configureMobileFocusManager(): void {
  if (focusListenerConfigured || typeof document === "undefined") {
    return;
  }
  focusListenerConfigured = true;

  focusManager.setEventListener((handleFocus) => {
    let revealTimer: number | null = null;

    const clearRevealTimer = () => {
      if (revealTimer !== null) {
        window.clearTimeout(revealTimer);
        revealTimer = null;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        clearRevealTimer();
        revealTimer = window.setTimeout(() => {
          revealTimer = null;
          if (document.visibilityState === "visible") {
            handleFocus(true);
          }
        }, MOBILE_FOCUS_DEBOUNCE_MS);
      } else {
        clearRevealTimer();
        handleFocus(false);
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearRevealTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  });
}

configureMobileFocusManager();

/**
 * Unified Local-First TanStack Query v5 Client.
 * `networkMode: "always"` ensures local IndexedDB reads & writes execute immediately
 * regardless of cell/Wi-Fi state; network retries belong exclusively to ForegroundSyncEngine.
 */
export const tanageQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: "always",
      staleTime: 30_000,
      gcTime: 1000 * 60 * 30,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      retry: 1,
    },
    mutations: {
      networkMode: "always",
      retry: 0,
    },
  },
});
