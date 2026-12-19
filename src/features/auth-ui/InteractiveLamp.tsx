import { memo, useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { haptics } from "@/lib/haptics";

/* ============================================================================
 * Interactive Banker/Desk Lamp (`React.memo`, 0 React re-renders at 60fps)
 *
 * PERFORMANCE & UX GUARANTEES:
 * 1. Wrapped in `React.memo` taking ONLY `{ isLit, onToggle }`: typing in the
 *    login form NEVER re-renders this SVG.
 * 2. Pull-cord drag (`pointerdown/move/up` + `setPointerCapture`) and spring
 *    bounce (`requestAnimationFrame`) mutate SVG DOM refs (`y2`, `transform`)
 *    directly -> strictly ZERO React re-renders at 60fps.
 * 3. Tapping the lamp shade OR quick-tapping / pulling the cord toggles light
 *    immediately (0ms delay) with a soft mechanical click synthesized on a
 *    SINGLETON `AudioContext` (never creating a new AudioContext per tap).
 * ========================================================================== */

let singletonAudioCtx: AudioContext | null = null;

function getSingletonAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (singletonAudioCtx) {
    if (singletonAudioCtx.state === "suspended") {
      void singletonAudioCtx.resume().catch(() => undefined);
    }
    return singletonAudioCtx;
  }
  const AudioCtxCtor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (typeof AudioCtxCtor !== "function") return null;
  try {
    singletonAudioCtx = new AudioCtxCtor();
    return singletonAudioCtx;
  } catch {
    return null;
  }
}

function playLampSwitchClick(nextLit: boolean): void {
  const ctx = getSingletonAudioContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(nextLit ? 920 : 640, now);
    osc.frequency.exponentialRampToValueAtTime(nextLit ? 260 : 180, now + 0.032);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.09, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.042);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 0.045);
  } catch {
    // Ignore restricted audio playback policy errors
  }
}

const CORD_ANCHOR_Y = 92;
const CORD_REST_Y = 136;
const CORD_MAX_PULL_PX = 42;
const CORD_TRIGGER_PULL_PX = 18;

export interface InteractiveLampProps {
  readonly isLit: boolean;
  readonly onToggle: () => void;
}

export const InteractiveLamp = memo(function InteractiveLamp({
  isLit,
  onToggle,
}: InteractiveLampProps) {
  const cordLineRef = useRef<SVGLineElement | null>(null);
  const beadGroupRef = useRef<SVGGElement | null>(null);

  const isLitRef = useRef(isLit);
  isLitRef.current = isLit;

  const dragStateRef = useRef({
    dragging: false,
    pointerId: -1,
    startY: 0,
    pullOffset: 0,
    velocity: 0,
    toggledDuringDrag: false,
    maxMovedPx: 0,
    rafId: 0,
  });

  const applyCordOffsetToDom = useCallback((offsetPx: number) => {
    const clamped = Math.max(-10, Math.min(CORD_MAX_PULL_PX, offsetPx));
    if (cordLineRef.current) {
      cordLineRef.current.setAttribute(
        "y2",
        String((CORD_REST_Y + clamped).toFixed(2)),
      );
    }
    if (beadGroupRef.current) {
      beadGroupRef.current.setAttribute(
        "transform",
        `translate(0 ${clamped.toFixed(2)})`,
      );
    }
  }, []);

  const stopSpringLoop = useCallback(() => {
    const state = dragStateRef.current;
    if (state.rafId !== 0) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }, []);

  const startSpringBounce = useCallback(
    (initialVelocity = 0) => {
      stopSpringLoop();
      const state = dragStateRef.current;
      state.velocity = initialVelocity;

      const step = () => {
        const stiffness = 0.24;
        const damping = 0.72;
        const force = -stiffness * state.pullOffset;
        state.velocity = (state.velocity + force) * damping;
        state.pullOffset += state.velocity;

        if (
          Math.abs(state.pullOffset) < 0.15 &&
          Math.abs(state.velocity) < 0.15
        ) {
          state.pullOffset = 0;
          state.velocity = 0;
          state.rafId = 0;
          applyCordOffsetToDom(0);
          return;
        }

        applyCordOffsetToDom(state.pullOffset);
        state.rafId = window.requestAnimationFrame(step);
      };

      state.rafId = window.requestAnimationFrame(step);
    },
    [applyCordOffsetToDom, stopSpringLoop],
  );

  useEffect(() => {
    return () => {
      stopSpringLoop();
    };
  }, [stopSpringLoop]);

  const fireImmediateToggle = useCallback(() => {
    const nextLit = !isLitRef.current;
    playLampSwitchClick(nextLit);
    haptics.tick();
    onToggle();
  }, [onToggle]);

  const handleShadeClick = useCallback(() => {
    fireImmediateToggle();
    // Subtle sympathetic cord bounce when tapping the shade
    dragStateRef.current.pullOffset = 5;
    applyCordOffsetToDom(5);
    startSpringBounce(1.5);
  }, [applyCordOffsetToDom, fireImmediateToggle, startSpringBounce]);

  const handleCordPointerDown = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      event.stopPropagation();
      stopSpringLoop();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if pointer capture unavailable in synthetic events
      }
      const state = dragStateRef.current;
      state.dragging = true;
      state.pointerId = event.pointerId;
      state.startY = event.clientY;
      state.toggledDuringDrag = false;
      state.maxMovedPx = 0;
    },
    [stopSpringLoop],
  );

  const handleCordPointerMove = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      const state = dragStateRef.current;
      if (!state.dragging || state.pointerId !== event.pointerId) return;

      const deltaY = event.clientY - state.startY;
      state.maxMovedPx = Math.max(state.maxMovedPx, Math.abs(deltaY));
      // Soft resistance curve for natural pull-chain feel
      const pull =
        deltaY <= 0
          ? Math.max(-4, deltaY * 0.25)
          : Math.min(CORD_MAX_PULL_PX, deltaY * 0.85);
      state.pullOffset = pull;
      applyCordOffsetToDom(pull);

      if (!state.toggledDuringDrag && pull >= CORD_TRIGGER_PULL_PX) {
        state.toggledDuringDrag = true;
        fireImmediateToggle();
      }
    },
    [applyCordOffsetToDom, fireImmediateToggle],
  );

  const handleCordPointerRelease = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      const state = dragStateRef.current;
      if (!state.dragging || state.pointerId !== event.pointerId) return;

      state.dragging = false;
      state.pointerId = -1;
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore
      }

      // Quick tap on cord toggles immediately with 0ms delay
      if (!state.toggledDuringDrag && state.maxMovedPx < 10) {
        fireImmediateToggle();
        state.pullOffset = 9;
        applyCordOffsetToDom(9);
        startSpringBounce(2.8);
        return;
      }

      startSpringBounce(0);
    },
    [applyCordOffsetToDom, fireImmediateToggle, startSpringBounce],
  );

  return (
    <div className="relative flex flex-col items-center select-none">
      {/* Ambient Radial Bloom behind the desk lamp (pure GPU opacity transition) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-6 h-48 w-64 rounded-full transition-opacity duration-300"
        style={{
          opacity: isLit ? 1 : 0.14,
          background: isLit
            ? "radial-gradient(ellipse at 50% 42%, rgba(198,244,50,0.26) 0%, rgba(236,201,107,0.18) 38%, rgba(22,74,56,0.0) 74%)"
            : "radial-gradient(ellipse at 50% 42%, rgba(31,99,75,0.22) 0%, rgba(10,19,16,0) 72%)",
        }}
      />

      <svg
        viewBox="0 0 240 198"
        width="208"
        height="172"
        className="relative z-10 overflow-visible"
        role="group"
        aria-label={
          isLit
            ? "Đèn bàn Tanage đang bật — chạm đèn hoặc kéo dây để tắt"
            : "Đèn bàn Tanage đang tắt — chạm đèn hoặc kéo dây để bật"
        }
      >
        <defs>
          <linearGradient id="tanage-lamp-cone" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stopColor="#F5EEB0" stopOpacity="0.46" />
            <stop offset="45%" stopColor="#C6F432" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#C6F432" stopOpacity="0" />
          </linearGradient>

          <linearGradient id="tanage-lamp-shade-lit" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#2A7A5E" />
            <stop offset="52%" stopColor="#174D3A" />
            <stop offset="100%" stopColor="#0E2E23" />
          </linearGradient>

          <linearGradient id="tanage-lamp-shade-off" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#1B3A2F" />
            <stop offset="100%" stopColor="#0D1F18" />
          </linearGradient>

          <linearGradient id="tanage-lamp-brass" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#B89038" />
            <stop offset="45%" stopColor="#F3DC96" />
            <stop offset="100%" stopColor="#9A7222" />
          </linearGradient>

          <radialGradient id="tanage-bulb-glow" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0%" stopColor="#FFFDF0" />
            <stop offset="55%" stopColor="#F3E58D" />
            <stop offset="100%" stopColor="#C6F432" stopOpacity="0.2" />
          </radialGradient>
        </defs>

        {/* Warm Light Cone */}
        <polygon
          points="78,90 162,90 218,196 22,196"
          fill="url(#tanage-lamp-cone)"
          style={{
            opacity: isLit ? 1 : 0,
            transition: "opacity 220ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        />

        {/* Subtle Desk Surface Reflection */}
        <ellipse
          cx="120"
          cy="182"
          rx="74"
          ry="8"
          fill={isLit ? "#C6F432" : "#1F634B"}
          style={{
            opacity: isLit ? 0.18 : 0.08,
            transition: "opacity 220ms ease",
          }}
        />

        {/* Lamp Stem & Sculpted Base (clickable to toggle lamp) */}
        <g
          onClick={handleShadeClick}
          className="cursor-pointer"
          role="button"
          tabIndex={0}
          aria-label="Bật hoặc tắt đèn bàn"
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleShadeClick();
            }
          }}
        >
          {/* Brass Neck & Pillar */}
          <rect
            x="116"
            y="88"
            width="8"
            height="84"
            rx="4"
            fill="url(#tanage-lamp-brass)"
          />
          <rect
            x="112"
            y="24"
            width="16"
            height="12"
            rx="5"
            fill="url(#tanage-lamp-brass)"
          />
          {/* Base Pedestal */}
          <path
            d="M84 176 C84 166, 98 164, 120 164 C142 164, 156 166, 156 176 L160 181 C160 183, 158 184, 154 184 L86 184 C82 184, 80 183, 80 181 Z"
            fill="url(#tanage-lamp-brass)"
          />
          <rect
            x="88"
            y="178"
            width="64"
            height="2.5"
            rx="1.25"
            fill="#FFF3C8"
            opacity="0.45"
          />

          {/* Glowing Bulb Under Shade */}
          <ellipse
            cx="120"
            cy="92"
            rx="16"
            ry="9"
            fill={isLit ? "url(#tanage-bulb-glow)" : "#233A31"}
            opacity={isLit ? 1 : 0.6}
          />

          {/* Emerald Banker Lamp Shade */}
          <path
            d="M88 34 L152 34 C156 34, 160 37, 162 42 L176 86 C177 90, 174 93, 170 93 L70 93 C66 93, 63 90, 64 86 L78 42 C80 37, 84 34, 88 34 Z"
            fill={
              isLit
                ? "url(#tanage-lamp-shade-lit)"
                : "url(#tanage-lamp-shade-off)"
            }
            stroke={isLit ? "#C6F432" : "#2D5A48"}
            strokeOpacity={isLit ? 0.55 : 0.45}
            strokeWidth="1.5"
          />

          {/* Specular Glass Highlight on Shade */}
          <path
            d="M89 41 L101 41 L90 83 L77 83 Z"
            fill="#FFFFFF"
            opacity={isLit ? 0.16 : 0.06}
          />

          {/* Inner Rim Glow */}
          <line
            x1="71"
            y1="91.5"
            x2="169"
            y2="91.5"
            stroke={isLit ? "#F6EA9F" : "#2C4D40"}
            strokeWidth="2.5"
            strokeLinecap="round"
            opacity={isLit ? 0.92 : 0.45}
          />
        </g>

        {/* Interactive Pull Cord (Zero-React-Rerender Direct DOM Mutation via Refs) */}
        <g
          onPointerDown={handleCordPointerDown}
          onPointerMove={handleCordPointerMove}
          onPointerUp={handleCordPointerRelease}
          onPointerCancel={handleCordPointerRelease}
          style={{ touchAction: "none" }}
          className="cursor-grab active:cursor-grabbing"
          role="button"
          tabIndex={0}
          aria-label="Kéo dây để bật hoặc tắt đèn bàn"
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              fireImmediateToggle();
              dragStateRef.current.pullOffset = 10;
              applyCordOffsetToDom(10);
              startSpringBounce(2.5);
            }
          }}
        >
          {/* Generous invisible hit area for effortless thumb pull on mobile */}
          <rect x="136" y="90" width="38" height="80" fill="transparent" />

          {/* Cord Line */}
          <line
            ref={cordLineRef}
            x1="154"
            y1={CORD_ANCHOR_Y}
            x2="154"
            y2={CORD_REST_Y}
            stroke="#DFC16E"
            strokeWidth="2"
            strokeLinecap="round"
          />

          {/* Pull Tassel Bead */}
          <g ref={beadGroupRef} transform="translate(0 0)">
            <circle
              cx="154"
              cy={CORD_REST_Y + 5}
              r="6.5"
              fill="url(#tanage-lamp-brass)"
              stroke={isLit ? "#C6F432" : "#6D8F81"}
              strokeWidth="1.2"
            />
            <circle
              cx="152"
              cy={CORD_REST_Y + 3}
              r="1.8"
              fill="#FFF9E0"
              opacity="0.85"
            />
          </g>
        </g>
      </svg>

      <p className="mt-0.5 text-[11px] font-medium tracking-wide text-text-muted/80">
        {isLit ? "Kéo dây hoặc chạm đèn" : "Chạm đèn hoặc kéo dây để bật sáng"}
      </p>
    </div>
  );
});
