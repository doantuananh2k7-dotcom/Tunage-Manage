import { useEffect, useRef } from "react";
import { haptics } from "@/lib/haptics";

/* ============================================================================
 * Post-Login 60fps Pure-GPU Welcome Transition (`PostLoginWelcomeOverlay`)
 * - Renders sculpted 3D brand icon (`/pwa-512x512.png`, preloaded at Login)
 * - Displays `Xin chào {displayName}`
 * - Duration: ~2.8s (shortened to ~850ms under `prefers-reduced-motion: reduce`)
 * - Tap / click / keypress skips immediately into the app
 * ========================================================================== */

export const WELCOME_DURATION_NORMAL_MS = 2800 as const;
export const WELCOME_DURATION_REDUCED_MS = 850 as const;

export interface PostLoginWelcomeOverlayProps {
  readonly visible: boolean;
  readonly displayName: string;
  readonly onComplete: () => void;
}

export function PostLoginWelcomeOverlay({
  visible,
  displayName,
  onComplete,
}: PostLoginWelcomeOverlayProps) {
  const completedRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    if (!visible) {
      completedRef.current = false;
      return undefined;
    }

    completedRef.current = false;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const durationMs = prefersReducedMotion
      ? WELCOME_DURATION_REDUCED_MS
      : WELCOME_DURATION_NORMAL_MS;

    const timer = window.setTimeout(() => {
      if (!completedRef.current) {
        completedRef.current = true;
        onCompleteRef.current();
      }
    }, durationMs);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Enter" ||
        event.key === " " ||
        event.key === "Escape"
      ) {
        event.preventDefault();
        if (!completedRef.current) {
          completedRef.current = true;
          onCompleteRef.current();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [visible]);

  if (!visible) return null;

  const handleSkip = () => {
    if (completedRef.current) return;
    completedRef.current = true;
    haptics.tick();
    onCompleteRef.current();
  };

  return (
    <div
      role="status"
      aria-live="polite"
      onClick={handleSkip}
      className="fixed inset-0 z-100 flex cursor-pointer flex-col items-center justify-center overflow-hidden bg-canvas px-6 text-center text-text-main select-none"
    >
      {/* Ambient Emerald-Lime Glow */}
      <div
        aria-hidden="true"
        className="tanage-welcome-aura pointer-events-none absolute h-80 w-80 rounded-full"
        style={{
          background:
            "radial-gradient(circle, rgba(198,244,50,0.22) 0%, rgba(22,74,56,0.34) 44%, rgba(10,19,16,0) 74%)",
        }}
      />

      {/* 3D Sculpted Brand Icon Emblem */}
      <div className="tanage-welcome-emblem relative flex items-center justify-center">
        <div className="relative h-28 w-28 overflow-hidden rounded-[30px] border border-accent-lime/55 bg-primary shadow-[0_24px_60px_rgba(16,185,129,0.35)]">
          <img
            src="/pwa-512x512.png"
            alt="Tanage"
            width={112}
            height={112}
            decoding="async"
            className="h-full w-full object-cover"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[30px] ring-1 ring-inset ring-white/20"
          />
        </div>
      </div>

      {/* Greeting Copy */}
      <div className="tanage-welcome-text relative mt-6 max-w-[320px] space-y-1.5">
        <p className="font-mono text-[11px] font-bold tracking-[0.2em] text-primary uppercase dark:text-accent-lime">
          TANAGE PERSONAL OS
        </p>
        <h2 className="text-2xl font-extrabold tracking-tight text-text-main">
          Xin chào {displayName || "Bạn"}
        </h2>
        <p className="pt-2 text-[12px] font-medium text-text-muted/80">
          Chạm nhẹ để vào ứng dụng ngay
        </p>
      </div>
    </div>
  );
}
