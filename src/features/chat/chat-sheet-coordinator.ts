/* ============================================================================
 * Tanage TA-Bot — Anti-Vaul-Deadlock Global Sheet Switcher (`160ms` delay)
 *
 * When navigating from TA-Bot Vaul Drawer to another global sheet (Cloud Login /
 * Reauth, Settings Backup, Settings Sync), opening the target sheet synchronously
 * while Vaul is unmounting causes a scroll-lock / focus-trap deadlock on iOS.
 * This module-level timer closes Chat FIRST, waits 160ms, then opens the target.
 * ========================================================================== */

export const VAUL_SHEET_HANDOFF_DELAY_MS = 160 as const;

let pendingHandoffTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

export function cancelPendingSheetHandoff(): void {
  if (pendingHandoffTimer !== null) {
    globalThis.clearTimeout(pendingHandoffTimer);
    pendingHandoffTimer = null;
  }
}

export function handoffFromChatToGlobalSheet(
  closeChat: () => void,
  openTargetSheet: () => void,
  delayMs: number = VAUL_SHEET_HANDOFF_DELAY_MS,
): void {
  cancelPendingSheetHandoff();
  closeChat();
  pendingHandoffTimer = globalThis.setTimeout(() => {
    pendingHandoffTimer = null;
    openTargetSheet();
  }, Math.max(0, delayMs));
}
