import { memo, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { animate, m, useMotionValue, useTransform } from "motion/react";
import type { PanInfo } from "motion/react";
import { cn } from "@/lib/cn";
import { isInsideEdgeDeadZone, useGestureLock } from "@/lib/gesture-arbiter";
import { haptics } from "@/lib/haptics";
import { SPRING_CARD, SPRING_TAP } from "@/lib/motion-springs";

export type SwipeActionTone = "lime" | "coral" | "gold" | "primary";

export interface SwipeActionConfig {
  readonly label: string;
  readonly icon: ReactNode;
  readonly tone: SwipeActionTone;
  readonly onTrigger: () => void;
}

export interface SwipeActionCardProps {
  readonly children: ReactNode;
  readonly leftAction?: SwipeActionConfig; // revealed when swiping right (x > 0)
  readonly rightAction?: SwipeActionConfig; // revealed when swiping left (x < 0)
  readonly disabled?: boolean;
  readonly thresholdPx?: number;
  readonly className?: string;
}

const DEFAULT_THRESHOLD_PX = 76;
const FAST_FLICK_VELOCITY = 420;
const FAST_FLICK_MIN_PX = 36;

function getToneClasses(tone: SwipeActionTone): string {
  switch (tone) {
    case "lime":
      return "bg-accent-lime text-accent-lime-foreground";
    case "coral":
      return "bg-alert-coral text-white";
    case "gold":
      return "bg-highlight-gold text-accent-lime-foreground";
    case "primary":
      return "bg-primary text-primary-foreground";
  }
}

export const SwipeActionCard = memo(function SwipeActionCard({
  children,
  leftAction,
  rightAction,
  disabled = false,
  thresholdPx = DEFAULT_THRESHOLD_PX,
  className,
}: SwipeActionCardProps) {
  const { gestureLock, lockRef, acquireLock, releaseLock, notifyGestureActivity } =
    useGestureLock();

  const x = useMotionValue(0);
  const [crossedSide, setCrossedSide] = useState<"left" | "right" | null>(null);
  const crossedSideRef = useRef<"left" | "right" | null>(null);
  const blockDragForTouchRef = useRef(false);
  const ownsLockRef = useRef(false);

  const isLockedOut =
    disabled ||
    gestureLock === "dnd-reorder" ||
    gestureLock === "radial-fab" ||
    gestureLock === "pull-search";

  // Immediately reset x to 0 when disabled or dnd-reorder engages
  useEffect(() => {
    if (isLockedOut) {
      if (ownsLockRef.current) {
        ownsLockRef.current = false;
        releaseLock("swipe-x");
      }
      crossedSideRef.current = null;
      setCrossedSide(null);
      if (x.get() !== 0) {
        void animate(x, 0, { duration: 0.16 });
      }
    }
  }, [isLockedOut, releaseLock, x]);

  const leftOpacity = useTransform(x, [0, 24, thresholdPx], [0, 0.72, 1]);
  const rightOpacity = useTransform(x, [-thresholdPx, -24, 0], [1, 0.72, 0]);

  const canDragLeft = Boolean(rightAction);
  const canDragRight = Boolean(leftAction);
  const hasAnyAction = canDragLeft || canDragRight;
  const allowDrag = hasAnyAction && !isLockedOut;

  const handlePointerDownCapture = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    blockDragForTouchRef.current = false;
    if (!allowDrag) {
      blockDragForTouchRef.current = true;
      return;
    }

    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-swipe-ignore="true"]')) {
      blockDragForTouchRef.current = true;
      return;
    }

    // Compute centered shell bounds mathematically (max-w-[430px]) to avoid forced DOM layout reflow on every tap
    const vw = typeof window !== "undefined" ? window.innerWidth : 430;
    const shellWidth = Math.min(vw, 430);
    const shellLeft = (vw - shellWidth) / 2;
    const rect = { left: shellLeft, right: shellLeft + shellWidth };
    if (isInsideEdgeDeadZone(event.clientX, rect)) {
      blockDragForTouchRef.current = true;
    }
  };

  const handleDragStart = () => {
    if (blockDragForTouchRef.current || isLockedOut) {
      void animate(x, 0, { duration: 0.12 });
      return;
    }
    if (lockRef.current === "idle" || lockRef.current === "swipe-x") {
      if (acquireLock("swipe-x")) {
        ownsLockRef.current = true;
      }
    } else {
      blockDragForTouchRef.current = true;
      void animate(x, 0, { duration: 0.12 });
    }
  };

  const handleDrag = () => {
    if (blockDragForTouchRef.current || !ownsLockRef.current) {
      x.set(0);
      return;
    }
    notifyGestureActivity();
    const currentX = x.get();

    // Prevent swiping into an unconfigured side
    if (currentX > 0 && !canDragRight) {
      x.set(0);
      return;
    }
    if (currentX < 0 && !canDragLeft) {
      x.set(0);
      return;
    }

    let nextCrossed: "left" | "right" | null = null;
    if (canDragRight && currentX >= thresholdPx) {
      nextCrossed = "left";
    } else if (canDragLeft && currentX <= -thresholdPx) {
      nextCrossed = "right";
    }

    if (nextCrossed !== crossedSideRef.current) {
      crossedSideRef.current = nextCrossed;
      setCrossedSide(nextCrossed);
      if (nextCrossed !== null) {
        haptics.threshold();
      }
    }
  };

  const handleDragEnd = (
    _event: MouseEvent | TouchEvent | PointerEvent,
    info: PanInfo,
  ) => {
    const wasBlocked = blockDragForTouchRef.current || !ownsLockRef.current;
    blockDragForTouchRef.current = false;
    if (ownsLockRef.current) {
      ownsLockRef.current = false;
      releaseLock("swipe-x");
    }

    const offsetX = x.get();
    const velX = info.velocity.x;

    crossedSideRef.current = null;
    setCrossedSide(null);

    void animate(x, 0, SPRING_CARD);

    if (wasBlocked || isLockedOut) return;

    const triggeredRightSwipe =
      canDragRight &&
      (offsetX >= thresholdPx ||
        (velX >= FAST_FLICK_VELOCITY && offsetX >= FAST_FLICK_MIN_PX));
    const triggeredLeftSwipe =
      canDragLeft &&
      (offsetX <= -thresholdPx ||
        (velX <= -FAST_FLICK_VELOCITY && offsetX <= -FAST_FLICK_MIN_PX));

    if (triggeredRightSwipe && leftAction) {
      haptics.success();
      leftAction.onTrigger();
    } else if (triggeredLeftSwipe && rightAction) {
      haptics.tick();
      rightAction.onTrigger();
    }
  };

  return (
    <div
      onPointerDownCapture={handlePointerDownCapture}
      className={cn("relative overflow-hidden rounded-3xl", className)}
    >
      {/* Left Revealed Tray (Swipe Right) */}
      {leftAction && (
        <m.div
          style={{ opacity: leftOpacity }}
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center justify-start rounded-3xl px-4",
            getToneClasses(leftAction.tone),
          )}
        >
          <m.div
            animate={
              crossedSide === "left"
                ? { scale: 1.18 }
                : { scale: 1 }
            }
            transition={SPRING_TAP}
            className={cn(
              "flex items-center gap-2 rounded-2xl px-2.5 py-1.5 text-xs font-bold",
              crossedSide === "left" && "ring-2 ring-white/80 shadow-md",
            )}
          >
            {leftAction.icon}
            <span className="truncate">{leftAction.label}</span>
          </m.div>
        </m.div>
      )}

      {/* Right Revealed Tray (Swipe Left) */}
      {rightAction && (
        <m.div
          style={{ opacity: rightOpacity }}
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center justify-end rounded-3xl px-4",
            getToneClasses(rightAction.tone),
          )}
        >
          <m.div
            animate={
              crossedSide === "right"
                ? { scale: 1.18 }
                : { scale: 1 }
            }
            transition={SPRING_TAP}
            className={cn(
              "flex items-center gap-2 rounded-2xl px-2.5 py-1.5 text-xs font-bold",
              crossedSide === "right" && "ring-2 ring-white/80 shadow-md",
            )}
          >
            <span className="truncate">{rightAction.label}</span>
            {rightAction.icon}
          </m.div>
        </m.div>
      )}

      {/* Foreground Draggable Card Surface */}
      <m.div
        style={{ x, touchAction: "pan-y" }}
        drag={allowDrag ? "x" : false}
        dragListener={allowDrag}
        dragDirectionLock
        dragElastic={{
          left: canDragLeft ? 0.32 : 0,
          right: canDragRight ? 0.32 : 0,
        }}
        dragConstraints={{
          left: canDragLeft ? -(thresholdPx + 36) : 0,
          right: canDragRight ? thresholdPx + 36 : 0,
        }}
        onDragStart={handleDragStart}
        onDrag={handleDrag}
        onDragEnd={handleDragEnd}
        className="relative z-10"
      >
        {children}
      </m.div>
    </div>
  );
});
