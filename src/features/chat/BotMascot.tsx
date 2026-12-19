import { memo, useId } from "react";
import type { ChatMood } from "../../../shared/contracts";
import { cn } from "@/lib/cn";

/* ============================================================================
 * Tanage TA-Bot — 3D Sculpted Porcelain Robot Mascot (`BotMascot`)
 *
 * STRICT CHARACTER FIDELITY (ROBOT ONLY — 0% EXTRA PROPS OR BACKGROUNDS):
 * - Glossy pearl-white porcelain head & body with ice-silver blue forehead,
 *   neck, and shoulder accent panels.
 * - Tilted dark slate-navy graduation cap with Champagne Gold tassel hanging
 *   to the side (independent pivot joint).
 * - Round gold-rimmed glasses framing deep 3D glowing cyan eyes with 2 crisp
 *   white specular highlights each.
 * - Cyan-LED-rimmed headphones with vertical antenna topped by a gold sphere
 *   and sleek curved microphone boom toward the mouth.
 * - Embossed Champagne Gold chest shield engraved with bold `"TA"`.
 * - Articulated robot arms with gold wrist rings:
 *     * Right arm hanging relaxed naturally at side (EMPTY — holds nothing).
 *     * Left arm raised waving hello (independent spring pivot joint).
 * - ZERO background frame, ZERO clocks/gears, ZERO spiral calendar, ZERO stars,
 *   ZERO floating glass schedule board.
 * - 60fps pure GPU (`transform` + `opacity` only, NO WebGL, NO `filter: blur`),
 *   honors `prefers-reduced-motion`.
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
  const uid = useId().replace(/:/g, "");
  const isHeadCloseUp = variant === "header" || variant === "avatar";

  const resolvedSize =
    size ??
    (variant === "header"
      ? 34
      : variant === "avatar"
        ? 28
        : compact
          ? 74
          : 112);

  const isAlert = mood === "alert";
  const isHappy = mood === "happy";
  const isThinking = mood === "thinking";
  const isListening = mood === "listening";

  const ledPrimary = isAlert ? "#FF8A5B" : isHappy ? "#FFE27A" : "#3AF2FF";
  const ledSecondary = isAlert ? "#E54B24" : isHappy ? "#E8B93C" : "#0099C8";

  // Head close-up crops sharply onto the head, tilted graduation cap, gold glasses & cyan eyes
  const viewBox = isHeadCloseUp ? "20 2 160 132" : "4 0 192 208";

  return (
    <span
      data-bot-mood={mood}
      data-bot-variant={variant}
      className={cn(
        "ta-bot-root inline-flex shrink-0 items-center justify-center select-none",
        className,
      )}
      style={{
        width: resolvedSize,
        height: isHeadCloseUp
          ? resolvedSize
          : Math.round(resolvedSize * 1.04),
      }}
      aria-hidden="true"
    >
      <svg
        viewBox={viewBox}
        width="100%"
        height="100%"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="overflow-visible"
      >
        <defs>
          {/* Pearl-white 3D Porcelain Surface */}
          <radialGradient
            id={`${uid}-porcelain`}
            cx="36%"
            cy="26%"
            r="72%"
            fx="32%"
            fy="20%"
          >
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="48%" stopColor="#F3F8FC" />
            <stop offset="82%" stopColor="#D6E4F0" />
            <stop offset="100%" stopColor="#B1C7DA" />
          </radialGradient>

          {/* Torso 3D Pearl-white Shading */}
          <radialGradient
            id={`${uid}-torso`}
            cx="38%"
            cy="24%"
            r="75%"
            fx="34%"
            fy="18%"
          >
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="45%" stopColor="#EDF5FB" />
            <stop offset="82%" stopColor="#C9DCEA" />
            <stop offset="100%" stopColor="#9AB6CE" />
          </radialGradient>

          {/* Ice-Silver Blue Metallic Accent (Forehead, Neck, Shoulders) */}
          <linearGradient
            id={`${uid}-iceblue`}
            x1="15%"
            y1="0%"
            x2="85%"
            y2="100%"
          >
            <stop offset="0%" stopColor="#E4F2FC" />
            <stop offset="45%" stopColor="#A9C9E3" />
            <stop offset="100%" stopColor="#6D95B8" />
          </linearGradient>

          {/* Deep Visor Faceplate Behind Glasses */}
          <radialGradient
            id={`${uid}-visor`}
            cx="50%"
            cy="35%"
            r="68%"
          >
            <stop offset="0%" stopColor="#16293B" />
            <stop offset="65%" stopColor="#0A1724" />
            <stop offset="100%" stopColor="#050C14" />
          </radialGradient>

          {/* Deep 3D Glowing Cyan Iris */}
          <radialGradient
            id={`${uid}-cyan-eye`}
            cx="42%"
            cy="34%"
            r="60%"
          >
            <stop offset="0%" stopColor="#B8FFFF" />
            <stop offset="32%" stopColor="#3EF4FF" />
            <stop offset="72%" stopColor="#009BC4" />
            <stop offset="100%" stopColor="#023A54" />
          </radialGradient>

          {/* Champagne Gold Metallic (Glasses, Tassel, Wrist Rings, Shield, Antenna Orb) */}
          <linearGradient
            id={`${uid}-gold`}
            x1="0%"
            y1="0%"
            x2="100%"
            y2="100%"
          >
            <stop offset="0%" stopColor="#FFF2BF" />
            <stop offset="35%" stopColor="#F0CE70" />
            <stop offset="72%" stopColor="#CE9933" />
            <stop offset="100%" stopColor="#8F6314" />
          </linearGradient>

          {/* Gold Sphere Radial Shading */}
          <radialGradient
            id={`${uid}-gold-orb`}
            cx="32%"
            cy="28%"
            r="70%"
          >
            <stop offset="0%" stopColor="#FFF8D8" />
            <stop offset="45%" stopColor="#F3CE68" />
            <stop offset="85%" stopColor="#C48B22" />
            <stop offset="100%" stopColor="#7C510B" />
          </radialGradient>

          {/* Dark Slate-Navy Graduation Cap */}
          <linearGradient
            id={`${uid}-cap`}
            x1="12%"
            y1="0%"
            x2="88%"
            y2="100%"
          >
            <stop offset="0%" stopColor="#364C63" />
            <stop offset="45%" stopColor="#1C2C3D" />
            <stop offset="100%" stopColor="#0D1622" />
          </linearGradient>

          {/* Headphone Shell */}
          <linearGradient
            id={`${uid}-headset`}
            x1="0%"
            y1="0%"
            x2="100%"
            y2="100%"
          >
            <stop offset="0%" stopColor="#F8FBFE" />
            <stop offset="55%" stopColor="#B7CEE2" />
            <stop offset="100%" stopColor="#6D8CA8" />
          </linearGradient>

          {/* LED Accent Ring Gradient */}
          <linearGradient id={`${uid}-led`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={ledPrimary} />
            <stop offset="100%" stopColor={ledSecondary} />
          </linearGradient>

          {/* Lens Gloss Reflection */}
          <linearGradient
            id={`${uid}-lens-glass`}
            x1="0%"
            y1="0%"
            x2="100%"
            y2="100%"
          >
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.46" />
            <stop offset="45%" stopColor="#A9F6FF" stopOpacity="0.12" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.03" />
          </linearGradient>

          {/* Soft Ground Contact Shadow (Hero only — zero filter: blur) */}
          <radialGradient id={`${uid}-shadow`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#071915" stopOpacity="0.34" />
            <stop offset="68%" stopColor="#071915" stopOpacity="0.12" />
            <stop offset="100%" stopColor="#071915" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Soft floating shadow underneath torso (hero only) */}
        {!isHeadCloseUp && (
          <ellipse
            cx="100"
            cy="200"
            rx="44"
            ry="6.5"
            fill={`url(#${uid}-shadow)`}
            className="ta-bot-shadow"
          />
        )}

        {/* Whole floating body group */}
        <g className="ta-bot-float">
          {/* ==============================================================
           * LOWER TORSO, ARMS & GOLD "TA" SHIELD (Rendered in hero variant)
           * ============================================================== */}
          {!isHeadCloseUp && (
            <g className="ta-bot-body">
              {/* Right Arm (viewer's left) — Hanging Naturally Relaxed, EMPTY */}
              <g className="ta-bot-arm-right">
                {/* Shoulder joint */}
                <circle
                  cx="56"
                  cy="144"
                  r="11.5"
                  fill={`url(#${uid}-iceblue)`}
                />
                {/* Upper arm + forearm capsule */}
                <path
                  d="M49 147 C43 158, 41 171, 45 182 C47 187, 54 188, 58 184 C61 180, 62 167, 61 153 Z"
                  fill={`url(#${uid}-porcelain)`}
                />
                {/* Specular highlight on right arm */}
                <path
                  d="M48 153 C45.5 161, 45 169, 47 176"
                  stroke="#FFFFFF"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  opacity="0.72"
                />
                {/* Gold wrist ring */}
                <ellipse
                  cx="51.5"
                  cy="177"
                  rx="7.5"
                  ry="2.6"
                  transform="rotate(-10 51.5 177)"
                  fill={`url(#${uid}-gold)`}
                />
                {/* Relaxed rounded robot hand (empty) */}
                <circle
                  cx="52.5"
                  cy="185"
                  r="7.2"
                  fill={`url(#${uid}-porcelain)`}
                />
                <circle cx="50.5" cy="183" r="2.1" fill="#FFFFFF" opacity="0.7" />
              </g>

              {/* Left Arm (viewer's right) — Raised Waving Hello! */}
              <g className="ta-bot-arm-left">
                {/* Shoulder joint */}
                <circle
                  cx="144"
                  cy="144"
                  r="11.5"
                  fill={`url(#${uid}-iceblue)`}
                />
                {/* Raised curved arm */}
                <path
                  d="M148 148 C159 144, 169 133, 174 119 C177 111, 169 104, 162 110 C157 116, 151 127, 142 135 Z"
                  fill={`url(#${uid}-porcelain)`}
                />
                <path
                  d="M153 137 C160 131, 165 123, 168 115"
                  stroke="#FFFFFF"
                  strokeWidth="2.3"
                  strokeLinecap="round"
                  opacity="0.72"
                />
                {/* Gold wrist ring */}
                <ellipse
                  cx="168.5"
                  cy="115"
                  rx="7.6"
                  ry="2.6"
                  transform="rotate(26 168.5 115)"
                  fill={`url(#${uid}-gold)`}
                />
                {/* Friendly waving palm + thumb */}
                <circle
                  cx="173"
                  cy="105"
                  r="8.8"
                  fill={`url(#${uid}-porcelain)`}
                />
                <ellipse
                  cx="164.5"
                  cy="104.5"
                  rx="3.2"
                  ry="4.8"
                  transform="rotate(-28 164.5 104.5)"
                  fill={`url(#${uid}-porcelain)`}
                />
                {/* Subtle palm highlight */}
                <circle
                  cx="174.5"
                  cy="103"
                  r="3.2"
                  fill="#E4F5FF"
                  opacity="0.85"
                />
              </g>

              {/* Ice-blue metallic neck collar */}
              <path
                d="M82 124 L118 124 L124 137 C110 142, 90 142, 76 137 Z"
                fill={`url(#${uid}-iceblue)`}
              />

              {/* Rounded Porcelain Torso */}
              <path
                d="M62 140 C62 132, 76 128, 100 128 C124 128, 138 132, 138 140 L135 178 C134 190, 120 195, 100 195 C80 195, 66 190, 65 178 Z"
                fill={`url(#${uid}-torso)`}
              />
              {/* Ice-blue upper chest yoke contour */}
              <path
                d="M64 139 C75 147, 125 147, 136 139 C134 132, 120 128, 100 128 C80 128, 66 132, 64 139 Z"
                fill={`url(#${uid}-iceblue)`}
                opacity="0.82"
              />
              {/* Glossy porcelain chest specular arc */}
              <path
                d="M72 150 C70 163, 71 174, 75 182"
                stroke="#FFFFFF"
                strokeWidth="3.2"
                strokeLinecap="round"
                opacity="0.7"
              />

              {/* Embossed Champagne Gold Chest Shield with "TA" */}
              <g className="ta-bot-shield">
                {/* Outer bevel */}
                <path
                  d="M100 146 L120 152 L117.5 172 C116.5 180.5, 108.5 186.5, 100 190 C91.5 186.5, 83.5 180.5, 82.5 172 L80 152 Z"
                  fill={`url(#${uid}-gold)`}
                  stroke="#FFF5CC"
                  strokeWidth="1.2"
                />
                {/* Inner recessed emerald-gold shield plate */}
                <path
                  d="M100 149.5 L116.5 154.5 L114.5 171 C113.7 177.8, 107.2 182.8, 100 185.8 C92.8 182.8, 86.3 177.8, 85.5 171 L83.5 154.5 Z"
                  fill="#153E31"
                  stroke="#F3D478"
                  strokeWidth="1"
                />
                {/* Embossed "TA" monogram */}
                <text
                  x="100"
                  y="173.5"
                  textAnchor="middle"
                  fill="#FBE49A"
                  fontSize="14.5"
                  fontWeight="800"
                  letterSpacing="0.6"
                  style={{ fontFamily: "var(--font-sans)" }}
                >
                  TA
                </text>
              </g>
            </g>
          )}

          {/* ==============================================================
           * ARTICULATED HEAD GROUP (Cap, Glasses, Cyan Eyes, Headset, Mic)
           * ============================================================== */}
          <g className="ta-bot-head">
            {/* Vertical Antenna + Champagne Gold Orb (left-rear of headset) */}
            <g className="ta-bot-antenna">
              <path
                d="M153 68 L158 29"
                stroke={`url(#${uid}-iceblue)`}
                strokeWidth="4.2"
                strokeLinecap="round"
              />
              <path
                d="M154 64 L157.5 34"
                stroke="#FFFFFF"
                strokeWidth="1.2"
                strokeLinecap="round"
                opacity="0.7"
              />
              {/* Pulsing halo ring around antenna sphere */}
              <circle
                cx="158.5"
                cy="26"
                r="10.5"
                fill={ledPrimary}
                opacity={isThinking || isAlert || isListening ? "0.28" : "0.14"}
                className="ta-bot-led-pulse"
              />
              {/* Gold antenna tip orb */}
              <circle
                cx="158.5"
                cy="26"
                r="6.8"
                fill={isAlert ? "#FF7B4A" : `url(#${uid}-gold-orb)`}
                stroke="#FFF6D1"
                strokeWidth="1"
              />
              <circle cx="156.2" cy="23.5" r="2" fill="#FFFFFF" opacity="0.88" />
            </g>

            {/* Left & Right Cyan-LED Headphones */}
            <g className="ta-bot-headphones">
              {/* Left ear cup (viewer's left) */}
              <rect
                x="30"
                y="62"
                width="16"
                height="38"
                rx="8"
                fill={`url(#${uid}-headset)`}
                stroke="#85A7C4"
                strokeWidth="1.2"
              />
              <rect
                x="33.5"
                y="68"
                width="5"
                height="26"
                rx="2.5"
                fill={`url(#${uid}-led)`}
                className="ta-bot-led-pulse"
              />

              {/* Right ear cup (viewer's right) */}
              <rect
                x="154"
                y="62"
                width="16"
                height="38"
                rx="8"
                fill={`url(#${uid}-headset)`}
                stroke="#85A7C4"
                strokeWidth="1.2"
              />
              <rect
                x="161.5"
                y="68"
                width="5"
                height="26"
                rx="2.5"
                fill={`url(#${uid}-led)`}
                className="ta-bot-led-pulse"
              />
            </g>

            {/* Main Sculpted Pearl-White Porcelain Head Shell */}
            <rect
              x="42"
              y="36"
              width="116"
              height="92"
              rx="42"
              fill={`url(#${uid}-porcelain)`}
            />

            {/* Ice-Silver Blue Forehead Accent Band */}
            <path
              d="M64 40 C78 35, 122 35, 136 40 C131 50, 118 54, 100 54 C82 54, 69 50, 64 40 Z"
              fill={`url(#${uid}-iceblue)`}
              opacity="0.88"
            />
            {/* Top porcelain gloss highlight */}
            <path
              d="M63 45 C78 39, 108 38, 126 42"
              stroke="#FFFFFF"
              strokeWidth="3.2"
              strokeLinecap="round"
              opacity="0.82"
            />

            {/* Deep Curved Dark Visor Face Screen */}
            <rect
              x="52"
              y="55"
              width="96"
              height="62"
              rx="28"
              fill={`url(#${uid}-visor)`}
              stroke="#BBD4E8"
              strokeWidth="2.2"
            />

            {/* Expressive Eyebrows inside Visor */}
            <g className="ta-bot-brows">
              {isAlert ? (
                <>
                  <path
                    d="M68 65 L86 70"
                    stroke="#FF9A6A"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                  <path
                    d="M132 65 L114 70"
                    stroke="#FF9A6A"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                </>
              ) : isListening ? (
                <>
                  <path
                    d="M68 65 Q78 60 88 64"
                    stroke="#7CEEFF"
                    strokeWidth="2.6"
                    strokeLinecap="round"
                  />
                  <path
                    d="M112 64 Q122 60 132 65"
                    stroke="#7CEEFF"
                    strokeWidth="2.6"
                    strokeLinecap="round"
                  />
                </>
              ) : null}
            </g>

            {/* 3D Glowing Cyan Eyes + Blinking Eyelids + Scanning Pupils */}
            <g className="ta-bot-eyes">
              {isHappy ? (
                /* Happy Curved Joyous Eyes */
                <>
                  <path
                    d="M66 86 Q78 73 90 86"
                    stroke="#53F5FF"
                    strokeWidth="5.2"
                    strokeLinecap="round"
                    fill="none"
                  />
                  <path
                    d="M110 86 Q122 73 134 86"
                    stroke="#53F5FF"
                    strokeWidth="5.2"
                    strokeLinecap="round"
                    fill="none"
                  />
                  <circle cx="71" cy="79" r="2.2" fill="#FFFFFF" opacity="0.9" />
                  <circle cx="115" cy="79" r="2.2" fill="#FFFFFF" opacity="0.9" />
                </>
              ) : (
                <g className="ta-bot-eye-blink">
                  {/* Left 3D Cyan Eye */}
                  <circle cx="78" cy="83" r="14.5" fill={`url(#${uid}-cyan-eye)`} />
                  {/* Right 3D Cyan Eye */}
                  <circle cx="122" cy="83" r="14.5" fill={`url(#${uid}-cyan-eye)`} />

                  {/* Pupils + 2 Specular Reflection Dots per eye (move during thinking) */}
                  <g className="ta-bot-pupils">
                    <circle cx="78" cy="83" r="7" fill="#042233" />
                    <circle cx="73.5" cy="78" r="3.6" fill="#FFFFFF" />
                    <circle cx="83" cy="87.5" r="1.9" fill="#E3FFFF" />

                    <circle cx="122" cy="83" r="7" fill="#042233" />
                    <circle cx="117.5" cy="78" r="3.6" fill="#FFFFFF" />
                    <circle cx="127" cy="87.5" r="1.9" fill="#E3FFFF" />
                  </g>
                </g>
              )}
            </g>

            {/* Expressive Mouth */}
            <g className="ta-bot-mouth">
              {isHappy ? (
                <path
                  d="M90 103 Q100 113 110 103"
                  stroke="#7BF7FF"
                  strokeWidth="3.2"
                  strokeLinecap="round"
                  fill="none"
                />
              ) : isAlert ? (
                <path
                  d="M92 108 Q100 102 108 108"
                  stroke="#FF9666"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  fill="none"
                />
              ) : isThinking ? (
                <circle cx="100" cy="106" r="3.2" fill="#63F2FF" />
              ) : (
                <path
                  d="M92 104 Q100 109.5 108 104"
                  stroke="#63F2FF"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  fill="none"
                />
              )}
            </g>

            {/* Round Champagne-Gold-Rimmed Glasses */}
            <g className="ta-bot-glasses">
              {/* Left & right glass lenses */}
              <circle
                cx="78"
                cy="83"
                r="18.2"
                fill={`url(#${uid}-lens-glass)`}
                stroke={`url(#${uid}-gold)`}
                strokeWidth="3.4"
              />
              <circle
                cx="122"
                cy="83"
                r="18.2"
                fill={`url(#${uid}-lens-glass)`}
                stroke={`url(#${uid}-gold)`}
                strokeWidth="3.4"
              />
              {/* Gold bridge between lenses */}
              <path
                d="M96.2 82.5 Q100 79.5 103.8 82.5"
                stroke={`url(#${uid}-gold)`}
                strokeWidth="3.2"
                strokeLinecap="round"
                fill="none"
              />
              {/* Temple arms joining headset */}
              <path
                d="M59.8 81 L46 79"
                stroke={`url(#${uid}-gold)`}
                strokeWidth="2.6"
                strokeLinecap="round"
              />
              <path
                d="M140.2 81 L154 79"
                stroke={`url(#${uid}-gold)`}
                strokeWidth="2.6"
                strokeLinecap="round"
              />
              {/* Thinking lens specular glint sweep */}
              {isThinking && (
                <g className="ta-bot-lens-glint">
                  <path
                    d="M68 72 L86 94"
                    stroke="#FFFFFF"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                    opacity="0.55"
                  />
                  <path
                    d="M112 72 L130 94"
                    stroke="#FFFFFF"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                    opacity="0.55"
                  />
                </g>
              )}
            </g>

            {/* Curved Sleek Microphone Boom from Right Headset Toward Mouth */}
            <g className="ta-bot-mic">
              <path
                d="M157 93 C152 108, 134 113, 114 109"
                stroke="#324B61"
                strokeWidth="3.2"
                strokeLinecap="round"
                fill="none"
              />
              <ellipse
                cx="111.5"
                cy="108.5"
                rx="4.6"
                ry="3.1"
                transform="rotate(8 111.5 108.5)"
                fill="#182B3B"
                stroke={ledPrimary}
                strokeWidth="1.2"
                className={isThinking || isListening ? "ta-bot-led-pulse" : undefined}
              />
            </g>

            {/* Tilted Dark Slate-Navy Graduation Cap + Champagne Gold Tassel */}
            <g transform="rotate(-8 100 36)">
              {/* Skullcap base sitting snugly on head */}
              <path
                d="M66 36 C74 26, 126 26, 134 36 L128 45 C116 40, 84 40, 72 45 Z"
                fill={`url(#${uid}-cap)`}
              />
              {/* Tilted diamond mortarboard */}
              <polygon
                points="100,10 148,25 100,40 52,25"
                fill={`url(#${uid}-cap)`}
                stroke="#4D6883"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              {/* Crisp top specular edge */}
              <path
                d="M57 25 L100 12 L143 25"
                stroke="#8FB0CE"
                strokeWidth="1.1"
                opacity="0.65"
                fill="none"
              />
              {/* Gold center cap button */}
              <circle cx="100" cy="24.5" r="3.4" fill={`url(#${uid}-gold)`} />

              {/* Champagne Gold Tassel hanging to viewer's left (independent inertial sway) */}
              <g className="ta-bot-tassel">
                <path
                  d="M100 24.5 C83 25, 68 29, 59 35 C56 38, 55 44, 55 50"
                  stroke={`url(#${uid}-gold)`}
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  fill="none"
                />
                {/* Tassel knot & silky gold tuft */}
                <circle cx="55" cy="51.5" r="2.8" fill={`url(#${uid}-gold)`} />
                <path
                  d="M52 54 L58 54 L60 66 C57 68, 53 68, 50 66 Z"
                  fill={`url(#${uid}-gold)`}
                />
              </g>
            </g>
          </g>
        </g>
      </svg>
    </span>
  );
});
