import { useCallback, useEffect, useId } from "react";
import type { ReactNode } from "react";
import { Drawer } from "@base-ui/react/drawer";
import type { DrawerRoot } from "@base-ui/react/drawer";
import { ChevronDown, X } from "lucide-react";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

export type SheetSnapPoint = DrawerRoot.SnapPoint;

export interface MobileBottomSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly headerExtra?: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly snapPoints?: SheetSnapPoint[];
  readonly snapPoint?: SheetSnapPoint | null;
  readonly defaultSnapPoint?: SheetSnapPoint | null;
  readonly onSnapPointChange?: (snapPoint: SheetSnapPoint | null) => void;
  readonly snapToSequentialPoints?: boolean;
  readonly hideCloseButton?: boolean;
  readonly disableBackBridge?: boolean;
  readonly contentClassName?: string;
  readonly popupClassName?: string;
}

export function MobileBottomSheet({
  open,
  onOpenChange,
  title,
  description,
  headerExtra,
  children,
  footer,
  snapPoints,
  snapPoint,
  defaultSnapPoint,
  onSnapPointChange,
  snapToSequentialPoints = false,
  hideCloseButton = false,
  disableBackBridge = false,
  contentClassName,
  popupClassName,
}: MobileBottomSheetProps) {
  const overlayId = useId();
  const { portalContainer, registerOverlay, unregisterOverlay, isKeyboardOpen } =
    useShellPortal();

  const handleClose = useCallback(() => {
    dismissVirtualKeyboard();
    onOpenChange(false);
  }, [onOpenChange]);

  useOverlayBackBridge(open, handleClose, disableBackBridge);

  useEffect(() => {
    if (open) {
      registerOverlay(overlayId);
      return () => {
        unregisterOverlay(overlayId);
      };
    }
    unregisterOverlay(overlayId);
    return undefined;
  }, [open, overlayId, registerOverlay, unregisterOverlay]);

  const hasSnapPoints = Array.isArray(snapPoints) && snapPoints.length > 0;

  return (
    <Drawer.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          dismissVirtualKeyboard();
        }
        onOpenChange(nextOpen);
      }}
      swipeDirection="down"
      snapPoints={snapPoints}
      snapPoint={snapPoint}
      defaultSnapPoint={defaultSnapPoint}
      onSnapPointChange={
        onSnapPointChange
          ? (nextSnap) => onSnapPointChange(nextSnap)
          : undefined
      }
      snapToSequentialPoints={snapToSequentialPoints}
    >
      <Drawer.Portal container={portalContainer}>
        <Drawer.Backdrop className="tanage-drawer-backdrop absolute inset-0 z-50" />
        <Drawer.Viewport className="tanage-drawer-viewport pointer-events-none absolute z-60 flex items-end justify-center overflow-hidden">
          <Drawer.Popup
            data-tanage-sheet-popup="true"
            className={cn(
              "tanage-drawer-popup pointer-events-auto flex w-full flex-col overflow-hidden rounded-t-[28px] border-t border-border-glass bg-surface-solid text-text-main shadow-2xl focus:outline-none",
              hasSnapPoints && !isKeyboardOpen ? "h-[90dvh]" : "h-auto",
              popupClassName,
            )}
          >
            {/* Drag Handle + Optional Header (compacts automatically when keyboard is open) */}
            <div
              className={cn(
                "tanage-chrome shrink-0 border-b border-border-glass/80 px-4 transition-[padding] duration-150",
                isKeyboardOpen ? "py-2" : "pt-2.5 pb-3",
              )}
            >
              {!isKeyboardOpen && (
                <div
                  aria-hidden="true"
                  className="mx-auto mb-2.5 h-1.5 w-11 rounded-full bg-text-muted/25"
                />
              )}
              {(title !== undefined ||
                description !== undefined ||
                !hideCloseButton ||
                headerExtra !== undefined) && (
                <div className="flex items-center justify-between gap-2.5">
                  <div className="min-w-0 flex-1">
                    {title !== undefined && (
                      <Drawer.Title
                        className={cn(
                          "leading-snug font-bold tracking-tight text-text-main",
                          isKeyboardOpen
                            ? "truncate text-[15px]"
                            : "text-[16px]",
                        )}
                      >
                        {title}
                      </Drawer.Title>
                    )}
                    {!isKeyboardOpen && description !== undefined && (
                      <Drawer.Description className="mt-0.5 text-[13px] leading-snug text-text-muted">
                        {description}
                      </Drawer.Description>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {headerExtra}
                    {!hideCloseButton && (
                      <Drawer.Close
                        aria-label="Đóng ngăn kéo"
                        className={cn(
                          "tanage-chrome flex items-center justify-center rounded-2xl text-text-muted transition-colors hover:bg-surface-subtle hover:text-text-main active:scale-95",
                          isKeyboardOpen ? "h-8 w-8" : "h-10 w-10",
                        )}
                      >
                        <X
                          className={isKeyboardOpen ? "h-4 w-4" : "h-5 w-5"}
                          aria-hidden="true"
                        />
                      </Drawer.Close>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Scrollable Drawer Content */}
            <Drawer.Content
              data-tanage-scroll="true"
              className={cn(
                "tanage-scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain px-4",
                isKeyboardOpen ? "pt-3 pb-10" : "py-4",
                contentClassName,
              )}
            >
              {children}
            </Drawer.Content>

            {/* Adaptive Footer & Compact Keyboard Accessory Bar */}
            {isKeyboardOpen ? (
              <div className="tanage-chrome flex shrink-0 items-center justify-between gap-2 border-t border-border-glass bg-surface-solid px-3 py-2">
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    dismissVirtualKeyboard();
                  }}
                  aria-label="Hạ bàn phím"
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-xl border border-border-glass bg-surface-subtle px-3 text-[13px] font-semibold text-text-main active:scale-95"
                >
                  <ChevronDown className="h-4 w-4 text-text-muted" />
                  <span>Xong</span>
                </button>

                {footer !== undefined ? (
                  <div className="tanage-sheet-kb-footer min-w-0 flex-1">
                    {footer}
                  </div>
                ) : (
                  <span className="truncate pr-1 text-[12px] font-medium text-text-muted">
                    Chạm &ldquo;Xong&rdquo; để ẩn bàn phím
                  </span>
                )}
              </div>
            ) : (
              footer !== undefined && (
                <div className="shrink-0 border-t border-border-glass bg-surface-solid px-4 py-3">
                  {footer}
                </div>
              )
            )}
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
