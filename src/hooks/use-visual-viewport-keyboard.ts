import { useEffect, useRef, useState } from "react";

export interface VisualViewportKeyboardState {
  readonly isKeyboardOpen: boolean;
  readonly kbInsetBottom: number;
  readonly vvHeight: number;
  readonly vvOffsetTop: number;
  readonly isEditableFocused: boolean;
}

const NON_TEXT_INPUT_TYPES = new Set<string>([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export function isEditableElementFocused(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) {
    return false;
  }
  if (element.closest("[inert]") !== null) {
    return false;
  }
  if (element instanceof HTMLInputElement) {
    if (element.readOnly || element.disabled) {
      return false;
    }
    return !NON_TEXT_INPUT_TYPES.has(element.type.toLowerCase());
  }
  if (element instanceof HTMLTextAreaElement) {
    return !element.readOnly && !element.disabled;
  }
  return (
    element.getAttribute("contenteditable") === "true" ||
    element.isContentEditable
  );
}

/**
 * Cleanly dismisses the mobile virtual keyboard by blurring the active editable control.
 */
export function dismissVirtualKeyboard(): void {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && isEditableElementFocused(active)) {
    active.blur();
  }
}

function findNearestScrollContainer(target: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = target.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    if (
      node.dataset.tanageScroll === "true" ||
      node.dataset.mainScroll === "true" ||
      node.classList.contains("tanage-scroll-region")
    ) {
      return node;
    }
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 2
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Scrolls the nearest scrollable region so the focused input (and its label above it)
 * sits comfortably in the upper-middle of the visible strip above the virtual keyboard.
 */
export function scrollEditableIntoSafeView(
  target: HTMLElement,
  behavior: ScrollBehavior = "smooth",
): void {
  if (typeof window === "undefined" || !target.isConnected) return;
  if (!isEditableElementFocused(target)) return;

  const container = findNearestScrollContainer(target);
  const vv = window.visualViewport;
  const vvTop = vv ? vv.offsetTop : 0;
  const vvHeight = vv ? vv.height : window.innerHeight;
  const vvBottom = vvTop + vvHeight;

  if (!container) {
    try {
      target.scrollIntoView({ behavior, block: "center", inline: "nearest" });
    } catch {
      target.scrollIntoView();
    }
    return;
  }

  const containerRect = container.getBoundingClientRect();
  const visibleTop = Math.max(containerRect.top, vvTop + 6);
  const visibleBottom = Math.min(containerRect.bottom, vvBottom - 10);
  const visibleHeight = visibleBottom - visibleTop;
  if (visibleHeight <= 40) return;

  const targetRect = target.getBoundingClientRect();
  // Include ~26px above the input so the field label stays visible too
  const desiredLabelClearance = 28;
  const desiredBottomClearance = 22;

  const isCutOffTop = targetRect.top < visibleTop + desiredLabelClearance;
  const isCutOffBottom =
    targetRect.bottom > visibleBottom - desiredBottomClearance;

  if (!isCutOffTop && !isCutOffBottom) {
    return;
  }

  // Place input in a comfortable sweet-spot (~26% down from visibleTop, capped at 72px)
  const idealTop =
    visibleTop + Math.max(desiredLabelClearance, Math.min(visibleHeight * 0.26, 72));
  const delta = targetRect.top - idealTop;
  const maxScrollTop = Math.max(
    0,
    container.scrollHeight - container.clientHeight,
  );
  const nextScrollTop = Math.max(
    0,
    Math.min(maxScrollTop, container.scrollTop + delta),
  );

  if (Math.abs(nextScrollTop - container.scrollTop) < 3) {
    return;
  }

  try {
    container.scrollTo({ top: nextScrollTop, behavior });
  } catch {
    container.scrollTop = nextScrollTop;
  }
}

/**
 * Cross-engine VisualViewport virtual keyboard hook compatible with:
 * - iOS WebKit (visualViewport shrinks & may shift offsetTop while window.innerHeight stays full)
 * - Samsung Chromium / One UI (interactive-widget=resizes-visual or layout resize)
 * - Android Split-Screen (344x620) without falsely hiding BottomTabBar.
 * Also automatically scrolls focused inputs into clear view above the keyboard.
 */
export function useVisualViewportKeyboard(): VisualViewportKeyboardState {
  const initialHeight =
    typeof window !== "undefined" ? window.innerHeight : 800;
  const initialWidth =
    typeof window !== "undefined" ? window.innerWidth : 390;
  const nonKeyboardLayoutHeightRef = useRef<number>(initialHeight);
  const lastViewportWidthRef = useRef<number>(initialWidth);

  const [state, setState] = useState<VisualViewportKeyboardState>({
    isKeyboardOpen: false,
    kbInsetBottom: 0,
    vvHeight: initialHeight,
    vvOffsetTop: 0,
    isEditableFocused: false,
  });

  useEffect(() => {
    if (typeof window === "undefined") return;

    let rafId = 0;
    const scrollTimers = new Set<number>();

    const clearScrollTimers = () => {
      for (const timerId of scrollTimers) {
        window.clearTimeout(timerId);
      }
      scrollTimers.clear();
    };

    const scheduleAutoScroll = (
      target: HTMLElement | null,
      delays: readonly number[],
    ) => {
      clearScrollTimers();
      if (!target || !isEditableElementFocused(target)) return;
      for (const delayMs of delays) {
        const id = window.setTimeout(() => {
          scrollTimers.delete(id);
          if (document.activeElement === target) {
            scrollEditableIntoSafeView(target, delayMs <= 80 ? "auto" : "smooth");
          }
        }, delayMs);
        scrollTimers.add(id);
      }
    };

    const applyCssVars = (
      kbInsetBottom: number,
      vvHeight: number,
      vvOffsetTop: number,
      isKeyboardOpen: boolean,
    ) => {
      const kbVal = `${kbInsetBottom}px`;
      const vvVal = `${vvHeight}px`;
      const topVal = `${vvOffsetTop}px`;
      const kbFlag = isKeyboardOpen ? "true" : "false";

      document.documentElement.style.setProperty("--kb-inset-bottom", kbVal);
      document.documentElement.style.setProperty("--vv-height", vvVal);
      document.documentElement.style.setProperty("--vv-offset-top", topVal);

      const shellRoot = document.getElementById("tanage-shell-root");
      if (shellRoot) {
        shellRoot.style.setProperty("--kb-inset-bottom", kbVal);
        shellRoot.style.setProperty("--vv-height", vvVal);
        shellRoot.style.setProperty("--vv-offset-top", topVal);
        shellRoot.dataset.keyboardOpen = kbFlag;
      }
    };

    const syncMetrics = () => {
      const activeEl = document.activeElement;
      const editableFocused = isEditableElementFocused(activeEl);

      // Update baseline height when no editable is focused or orientation/width changed
      if (
        !editableFocused ||
        Math.abs(window.innerWidth - lastViewportWidthRef.current) > 40
      ) {
        nonKeyboardLayoutHeightRef.current = window.innerHeight;
        lastViewportWidthRef.current = window.innerWidth;
      }

      const vv = window.visualViewport;
      const vvHeight = vv ? Math.round(vv.height) : window.innerHeight;
      const vvOffsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
      const rawKbInsetBottom = vv
        ? Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)))
        : 0;
      const layoutDrop = Math.max(
        0,
        nonKeyboardLayoutHeightRef.current - vvHeight,
      );

      const isKeyboardOpen =
        editableFocused && (rawKbInsetBottom > 80 || layoutDrop > 120);
      const effectiveInset = isKeyboardOpen ? rawKbInsetBottom : 0;
      const effectiveOffsetTop = isKeyboardOpen ? vvOffsetTop : 0;

      applyCssVars(effectiveInset, vvHeight, effectiveOffsetTop, isKeyboardOpen);

      setState((prev) => {
        const keyboardJustOpened = !prev.isKeyboardOpen && isKeyboardOpen;
        const heightChangedWhileOpen =
          isKeyboardOpen &&
          (Math.abs(prev.vvHeight - vvHeight) > 20 ||
            Math.abs(prev.kbInsetBottom - effectiveInset) > 20);

        if (
          (keyboardJustOpened || heightChangedWhileOpen) &&
          activeEl instanceof HTMLElement
        ) {
          scheduleAutoScroll(activeEl, [40, 180]);
        }

        if (
          prev.isKeyboardOpen === isKeyboardOpen &&
          prev.kbInsetBottom === effectiveInset &&
          prev.vvHeight === vvHeight &&
          prev.vvOffsetTop === effectiveOffsetTop &&
          prev.isEditableFocused === editableFocused
        ) {
          return prev;
        }
        return {
          isKeyboardOpen,
          kbInsetBottom: effectiveInset,
          vvHeight,
          vvOffsetTop: effectiveOffsetTop,
          isEditableFocused: editableFocused,
        };
      });
    };

    const scheduleSync = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(syncMetrics);
    };

    const handleFocusIn = (event: FocusEvent) => {
      scheduleSync();
      if (
        event.target instanceof HTMLElement &&
        isEditableElementFocused(event.target)
      ) {
        scheduleAutoScroll(event.target, [70, 240, 420]);
      }
    };

    const handleFocusOut = () => {
      clearScrollTimers();
      scheduleSync();
    };

    const handleTextareaInput = (event: Event) => {
      if (event.target instanceof HTMLTextAreaElement) {
        scrollEditableIntoSafeView(event.target, "auto");
      }
    };

    syncMetrics();

    const vv = window.visualViewport;
    vv?.addEventListener("resize", scheduleSync);
    vv?.addEventListener("scroll", scheduleSync);
    window.addEventListener("resize", scheduleSync);
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);
    document.addEventListener("input", handleTextareaInput);

    return () => {
      window.cancelAnimationFrame(rafId);
      clearScrollTimers();
      vv?.removeEventListener("resize", scheduleSync);
      vv?.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
      document.removeEventListener("input", handleTextareaInput);
      applyCssVars(0, window.innerHeight, 0, false);
    };
  }, []);

  return state;
}
