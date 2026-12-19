import { memo } from "react";
import type { ChatMood } from "../../../shared/contracts";
import taBotHeadSrc from "@/assets/ta-bot-head.webp";
import taBotHeroSrc from "@/assets/ta-bot-hero.webp";
import { cn } from "@/lib/cn";

/* ============================================================================
 * Tanage TA-Bot — True 3D Porcelain Robot Mascot (`BotMascot`)
 *
 * - High-resolution studio-rendered 3D porcelain robot assets (alpha-transparent
 *   WebP hashed by Vite & precached offline by SW):
 *     * `header` / `avatar`: close-up 3D portrait (`ta-bot-head.webp`)
 *     * `hero`: full upper-body waving 3D figurine (`ta-bot-hero.webp`)
 * - 100% robot character only (zero background frame, clock, gears, calendar,
 *   stars, or glass schedule tablet).
 * - Multi-axis 60fps pure GPU motion (`transform: translate3d/rotate/scale` +
 *   `opacity` only — zero layout thrash, zero heavy blur filters, respects
 *   `prefers-reduced-motion`).
 * ========================================================================== */

export type BotMascotVariant = "header" | "avatar" | "hero";

export interface BotMascotProps {
  readonly variant?: BotMascotVariant;
  readonly mood?: ChatMood;
  readonly compact?: boolean;
  readonly size?: number;
  readonly className?: string;
}

export const BotMascot = memo(function BotMascot({
  variant = "hero",
  mood = "idle",
  compact = false,
  size,
  className,
}: BotMascotProps) {
  const isHero = variant === "hero";
  const resolvedSize =
    size ??
    (variant === "header"
      ? 38
      : variant === "avatar"
        ? 30
        : compact
          ? 84
          : 124);

  const imgSrc = isHero ? taBotHeroSrc : taBotHeadSrc;

  return (
    <span
      data-bot-mood={mood}
      data-bot-variant={variant}
      className={cn(
        "ta-bot-root relative inline-flex shrink-0 items-center justify-center select-none",
        className,
      )}
      style={{
        width: resolvedSize,
        height: isHero ? Math.round(resolvedSize * 1.06) : resolvedSize,
      }}
      aria-hidden="true"
    >
      {/* Reactive Ambient Halo (pure radial-gradient + GPU transform/opacity) */}
      <span className="ta-bot-aura pointer-events-none absolute inset-[-10%] rounded-full" />

      {/* Synced Dynamic Contact Shadow beneath hovering 3D hero figurine */}
      {isHero && (
        <span className="ta-bot-contact-shadow pointer-events-none absolute bottom-[2%] left-1/2 h-[11%] w-[54%] -translate-x-1/2 rounded-full" />
      )}

      {/* Outer Levitation Layer (smooth cosine float) */}
      <span className="ta-bot-stage relative flex h-full w-full items-center justify-center">
        {/* Inner Attitude / Spring Mood Layer (organic tilt, bounce & sheen) */}
        <span className="ta-bot-body relative flex h-full w-full items-center justify-center">
          <img
            src={imgSrc}
            alt=""
            width={resolvedSize}
            height={resolvedSize}
            draggable={false}
            loading={variant === "header" ? "eager" : "lazy"}
            decoding="async"
            className={cn(
              "pointer-events-none h-full w-full object-contain select-none",
              isHero
                ? "drop-shadow-[0_10px_18px_rgba(6,24,18,0.22)]"
                : "drop-shadow-[0_4px_8px_rgba(6,24,18,0.22)]",
            )}
          />
          {/* Subtle Specular Glint Sweep on thinking / happy states */}
          <span className="ta-bot-sheen pointer-events-none absolute inset-[8%] overflow-hidden rounded-full" />
        </span>
      </span>
    </span>
  );
});
