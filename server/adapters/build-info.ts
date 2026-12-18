/* ============================================================================
 * Tanage Layer 8 — Server Build Metadata Helper (Outside Hexagonal Core)
 * Reads runtime env overrides first, falling back to build-time injected constants
 * from `scripts/build-server.ts` (`__TANAGE_SERVER_BUILD_SHA__` / `..._TIME__`).
 * ========================================================================== */

declare const __TANAGE_SERVER_BUILD_SHA__: string | undefined;
declare const __TANAGE_SERVER_BUILD_TIME__: string | undefined;

export function resolveServerBuildSha(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const fromEnv = env.TANAGE_BUILD_SHA?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv.slice(0, 64);
  }
  if (
    typeof __TANAGE_SERVER_BUILD_SHA__ === "string" &&
    __TANAGE_SERVER_BUILD_SHA__.trim().length > 0
  ) {
    return __TANAGE_SERVER_BUILD_SHA__.trim().slice(0, 64);
  }
  return "local-dev";
}

export function resolveServerBuildTime(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const fromEnv = env.TANAGE_BUILD_TIME?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  if (
    typeof __TANAGE_SERVER_BUILD_TIME__ === "string" &&
    __TANAGE_SERVER_BUILD_TIME__.trim().length > 0
  ) {
    return __TANAGE_SERVER_BUILD_TIME__.trim();
  }
  return new Date(0).toISOString();
}
