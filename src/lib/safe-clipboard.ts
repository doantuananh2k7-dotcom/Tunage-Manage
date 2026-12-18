/**
 * Safe Clipboard utility resilient to insecure HTTP LAN (http://192.168.x.x:5173)
 * and Base UI Drawer focus traps.
 *
 * Returns a truthful Promise<boolean> so the UI layer can open a manual-copy
 * fallback sheet whenever both Clipboard API and execCommand("copy") are blocked.
 */
export async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }

  if (
    window.isSecureContext &&
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to synchronous Focus-Trap-aware execCommand fallback
    }
  }

  const prevFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  const host =
    (document.activeElement?.closest(
      '[role="dialog"], [data-tanage-sheet-popup]',
    ) as HTMLElement | null) ??
    document.getElementById("tanage-shell-root") ??
    document.body;

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.tabIndex = -1;
  textarea.className = "fixed top-0 left-0 opacity-0 pointer-events-none";
  textarea.style.fontSize = "16px";
  textarea.style.width = "1px";
  textarea.style.height = "1px";

  let copied = false;
  try {
    host.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (prevFocus && prevFocus.isConnected) {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        // Ignore if element is no longer focusable
      }
    }
  }

  return copied;
}
