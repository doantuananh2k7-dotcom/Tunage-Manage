let hapticsEnabledFlag = true;

export function setHapticsEnabled(enabled: boolean): void {
  hapticsEnabledFlag = enabled;
}

export function isHapticsEnabled(): boolean {
  return hapticsEnabledFlag;
}

function vibratePattern(pattern: number | readonly number[]): void {
  if (!hapticsEnabledFlag) return;
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") {
    return;
  }
  try {
    navigator.vibrate(
      typeof pattern === "number" ? pattern : [...pattern],
    );
  } catch {
    // Ignore vibration denial in unsupported or locked browsers
  }
}

export const haptics = {
  tick: (): void => vibratePattern(8),
  threshold: (): void => vibratePattern(14),
  success: (): void => vibratePattern([12, 28, 18]),
  warning: (): void => vibratePattern([22, 36, 22]),
} as const;
