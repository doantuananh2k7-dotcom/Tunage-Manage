import type {
  ClientErrorKind,
  ClientErrorReport,
} from "../../shared/contracts";
import {
  detectPwaDisplayMode,
  detectUserAgentFamily,
  scrubClientRoutePath,
  scrubClientSensitiveText,
} from "./url-scrubber";

/* ============================================================================
 * Tanage Layer 8 — First-Party PWA Blackbox, iOS SW Chunk Recovery & Lazy Sentry
 * - Uses `fetch(..., { method: "POST", keepalive: true, credentials: "same-origin" })`
 *   with `Content-Type: application/json` (NEVER `sendBeacon` default `text/plain`)
 * - Offline queue capped strictly at 5 recent crash reports in `localStorage`
 * - Post-deploy iOS Safari / WebKit chunk mismatch recovery: dispatches draft flush
 *   signal -> `reg.update()` -> awaits `reg.installing` -> `SKIP_WAITING` -> awaits
 *   `controllerchange` (3s safety timeout) -> reloads at most once per 60 seconds
 * - Lazy-loads `@sentry/react` in a separate async chunk ONLY when `VITE_SENTRY_DSN`
 *   is configured and the browser is idle (zero initial bundle cost)
 * ========================================================================== */

const TELEMETRY_ENDPOINT = "/api/v1/telemetry/client-error";
const OFFLINE_QUEUE_KEY = "tanage:telemetry:offline-queue:v1";
const CHUNK_RELOAD_LOCK_KEY = "tanage:chunk-reload-lock-ms:v1";
const MAX_OFFLINE_QUEUE_SIZE = 5;
const CHUNK_RELOAD_COOLDOWN_MS = 60_000;
const SW_ACTIVATION_TIMEOUT_MS = 3_000;
const ERROR_DEDUPE_WINDOW_MS = 10_000;

export const TANAGE_FLUSH_DRAFTS_EVENT = "tanage:flush-drafts";

const CHUNK_MISMATCH_PATTERNS: readonly RegExp[] = [
  /importing a module script failed/i,
  /failed to fetch dynamically imported module/i,
  /unable to preload css/i,
  /error loading dynamically imported module/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
];

interface LoadedSentryClient {
  captureException(error: unknown, hint?: unknown): void;
}

let initialized = false;
let flushingQueue = false;
let recoveryInFlight = false;
let sentryBootScheduled = false;
let loadedSentry: LoadedSentryClient | null = null;
const recentFingerprints = new Map<string, number>();

export function getClientBuildSha(): string {
  try {
    if (
      typeof __TANAGE_BUILD_SHA__ === "string" &&
      __TANAGE_BUILD_SHA__.trim().length > 0
    ) {
      return __TANAGE_BUILD_SHA__.trim().slice(0, 64);
    }
  } catch {
    // Fallback when constant is absent in isolated unit tests
  }
  return "local-dev";
}

export function getClientBuildTime(): string {
  try {
    if (
      typeof __TANAGE_BUILD_TIME__ === "string" &&
      __TANAGE_BUILD_TIME__.trim().length > 0
    ) {
      return __TANAGE_BUILD_TIME__.trim();
    }
  } catch {
    // Fallback
  }
  return "";
}

export function isChunkMismatchError(errorOrMessage: unknown): boolean {
  const text = extractErrorMessage(errorOrMessage);
  if (!text) return false;
  return CHUNK_MISMATCH_PATTERNS.some((pattern) => pattern.test(text));
}

function extractErrorName(input: unknown): string {
  if (input instanceof Error && input.name) {
    return input.name;
  }
  if (
    input &&
    typeof input === "object" &&
    "name" in input &&
    typeof (input as { name?: unknown }).name === "string"
  ) {
    return (input as { name: string }).name;
  }
  return "Error";
}

function extractErrorMessage(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof Error) return input.message || input.name;
  if (
    input &&
    typeof input === "object" &&
    "message" in input &&
    typeof (input as { message?: unknown }).message === "string"
  ) {
    return (input as { message: string }).message;
  }
  try {
    return String(input);
  } catch {
    return "Unknown client error";
  }
}

function extractErrorStack(input: unknown): string | undefined {
  if (input instanceof Error && typeof input.stack === "string") {
    return input.stack;
  }
  if (
    input &&
    typeof input === "object" &&
    "stack" in input &&
    typeof (input as { stack?: unknown }).stack === "string"
  ) {
    return (input as { stack: string }).stack;
  }
  return undefined;
}

function readOfflineQueue(): ClientErrorReport[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(OFFLINE_QUEUE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(-MAX_OFFLINE_QUEUE_SIZE) as ClientErrorReport[];
  } catch {
    return [];
  }
}

function writeOfflineQueue(queue: readonly ClientErrorReport[]): void {
  if (typeof window === "undefined") return;
  try {
    if (queue.length === 0) {
      window.localStorage.removeItem(OFFLINE_QUEUE_KEY);
      return;
    }
    window.localStorage.setItem(
      OFFLINE_QUEUE_KEY,
      JSON.stringify(queue.slice(-MAX_OFFLINE_QUEUE_SIZE)),
    );
  } catch {
    // Ignore quota/private-mode storage failures
  }
}

function enqueueOfflineReport(report: ClientErrorReport): void {
  const existing = readOfflineQueue();
  existing.push(report);
  writeOfflineQueue(existing.slice(-MAX_OFFLINE_QUEUE_SIZE));
}

async function sendTelemetryPayload(
  payload: ClientErrorReport,
): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  try {
    const res = await fetch(TELEMETRY_ENDPOINT, {
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    // Treat 2xx and 422/429 as terminal so bad/rate-limited events don't loop infinitely
    return res.ok || res.status === 422 || res.status === 429;
  } catch {
    return false;
  }
}

export async function flushOfflineTelemetryQueue(): Promise<number> {
  if (typeof window === "undefined" || flushingQueue) return 0;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return 0;

  const queue = readOfflineQueue();
  if (queue.length === 0) return 0;

  flushingQueue = true;
  let flushedCount = 0;
  const remaining: ClientErrorReport[] = [];

  try {
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i]!;
      const delivered = await sendTelemetryPayload(item);
      if (delivered) {
        flushedCount += 1;
      } else {
        remaining.push(...queue.slice(i));
        break;
      }
    }
    writeOfflineQueue(remaining);
  } finally {
    flushingQueue = false;
  }

  return flushedCount;
}

export interface ReportClientErrorInput {
  readonly kind: ClientErrorKind;
  readonly error?: unknown;
  readonly name?: string;
  readonly message?: string;
  readonly stack?: string;
  readonly routePath?: string;
}

export function reportClientError(input: ReportClientErrorInput): string {
  const rawName = input.name ?? extractErrorName(input.error);
  const rawMessage =
    input.message ?? extractErrorMessage(input.error ?? "Client runtime error");
  const rawStack = input.stack ?? extractErrorStack(input.error);
  const rawRoute =
    input.routePath ??
    (typeof window !== "undefined" ? window.location.pathname : "/");

  const safeName = scrubClientSensitiveText(rawName).slice(0, 120) || "Error";
  const safeMessage =
    scrubClientSensitiveText(rawMessage).slice(0, 1000) ||
    "Unhandled client error";
  const safeStack = rawStack
    ? scrubClientSensitiveText(rawStack).slice(0, 4000)
    : undefined;
  const safeRoutePath = scrubClientRoutePath(rawRoute);

  const incidentCode = `TNG-${getClientBuildSha().slice(0, 7)}-${Date.now().toString(36).toUpperCase()}`;

  const nowMs = Date.now();
  const fingerprint = `${input.kind}:${safeName}:${safeMessage.slice(0, 160)}`;
  const lastSeen = recentFingerprints.get(fingerprint);
  if (lastSeen !== undefined && nowMs - lastSeen < ERROR_DEDUPE_WINDOW_MS) {
    return incidentCode;
  }
  recentFingerprints.set(fingerprint, nowMs);
  if (recentFingerprints.size > 40) {
    const oldestKey = recentFingerprints.keys().next().value;
    if (oldestKey) recentFingerprints.delete(oldestKey);
  }

  const report: ClientErrorReport = {
    kind: input.kind,
    name: safeName,
    message: safeMessage,
    ...(safeStack ? { stack: safeStack } : {}),
    routePath: safeRoutePath,
    buildSha: getClientBuildSha(),
    pwaDisplayMode: detectPwaDisplayMode(),
    userAgentFamily: detectUserAgentFamily(),
    occurredAtMs: nowMs,
  };

  if (loadedSentry) {
    const scrubbedErr = new Error(safeMessage);
    scrubbedErr.name = safeName;
    if (safeStack) scrubbedErr.stack = safeStack;
    loadedSentry.captureException(scrubbedErr);
  }

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    enqueueOfflineReport(report);
    return incidentCode;
  }

  void sendTelemetryPayload(report).then((delivered) => {
    if (!delivered) {
      enqueueOfflineReport(report);
    }
  });

  return incidentCode;
}

function waitForWorkerInstalled(
  worker: ServiceWorker,
  timeoutMs: number,
): Promise<void> {
  if (
    worker.state === "installed" ||
    worker.state === "activated" ||
    worker.state === "redundant"
  ) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      worker.removeEventListener("statechange", onStateChange);
      resolve();
    };

    const onStateChange = () => {
      if (
        worker.state === "installed" ||
        worker.state === "activated" ||
        worker.state === "redundant"
      ) {
        finish();
      }
    };

    const timer = window.setTimeout(finish, timeoutMs);
    worker.addEventListener("statechange", onStateChange);
  });
}

function waitForControllerChangeAndSkipWaiting(
  waitingWorker: ServiceWorker,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (changed: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        onControllerChange,
      );
      resolve(changed);
    };

    const onControllerChange = () => finish(true);
    const timer = window.setTimeout(() => finish(false), timeoutMs);

    navigator.serviceWorker.addEventListener(
      "controllerchange",
      onControllerChange,
      { once: true },
    );

    try {
      waitingWorker.postMessage({ type: "SKIP_WAITING" });
    } catch {
      finish(false);
    }
  });
}

export type ServiceWorkerCheckOutcome =
  | "activated_update"
  | "up_to_date"
  | "unsupported"
  | "failed";

/**
 * Forces a Service Worker check -> waits for any installing worker -> triggers
 * `SKIP_WAITING` on a waiting worker -> waits for `controllerchange` (3s max).
 */
export async function checkAndActivateServiceWorkerUpdate(
  timeoutMs = SW_ACTIVATION_TIMEOUT_MS,
): Promise<ServiceWorkerCheckOutcome> {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return "unsupported";
  }

  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) {
      return "up_to_date";
    }

    await registration.update().catch(() => undefined);

    if (registration.installing) {
      await waitForWorkerInstalled(registration.installing, timeoutMs);
    }

    if (registration.waiting) {
      await waitForControllerChangeAndSkipWaiting(
        registration.waiting,
        timeoutMs,
      );
      return "activated_update";
    }

    return "up_to_date";
  } catch (error) {
    reportClientError({
      kind: "sw_update_error",
      error,
    });
    return "failed";
  }
}

/**
 * Automatic recovery for post-deploy chunk mismatch crashes on iOS Standalone PWA:
 * 1. Guards against reload loops with a strict 60s `sessionStorage` lock
 * 2. Dispatches `tanage:flush-drafts` so unsaved editors can persist drafts
 * 3. Updates Service Worker (`reg.update` -> `installing` -> `SKIP_WAITING` -> `controllerchange`)
 * 4. Reloads cleanly onto the latest asset graph
 */
export async function recoverFromChunkMismatch(
  reason: string,
): Promise<boolean> {
  if (typeof window === "undefined" || recoveryInFlight) return false;

  const nowMs = Date.now();
  try {
    const lastLockRaw = window.sessionStorage.getItem(CHUNK_RELOAD_LOCK_KEY);
    if (lastLockRaw) {
      const lastLockMs = Number.parseInt(lastLockRaw, 10);
      if (
        Number.isFinite(lastLockMs) &&
        nowMs - lastLockMs < CHUNK_RELOAD_COOLDOWN_MS
      ) {
        return false;
      }
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_LOCK_KEY, String(nowMs));
  } catch {
    // Proceed even if sessionStorage is restricted
  }

  recoveryInFlight = true;

  try {
    window.dispatchEvent(
      new CustomEvent(TANAGE_FLUSH_DRAFTS_EVENT, {
        detail: {
          reason: scrubClientSensitiveText(reason).slice(0, 240),
          timestampMs: nowMs,
        },
      }),
    );
  } catch {
    // Non-fatal
  }

  await checkAndActivateServiceWorkerUpdate(SW_ACTIVATION_TIMEOUT_MS);
  window.location.reload();
  return true;
}

/**
 * Lazily loads `@sentry/react` into its own isolated async chunk ONLY when a valid
 * `VITE_SENTRY_DSN` is configured. Strictly Zero-PII (`dataCollection` disabled + scrubbing).
 */
export async function loadLazySentrySdk(dsn: string): Promise<boolean> {
  const cleanDsn = dsn.trim();
  if (!cleanDsn) return false;
  if (loadedSentry) return true;

  const { initLazySentryClient } = await import("./sentry-lazy-adapter");
  const environment =
    (import.meta.env.VITE_SENTRY_ENVIRONMENT ?? "").trim() ||
    (import.meta.env.PROD ? "production" : "development");

  loadedSentry = initLazySentryClient({
    dsn: cleanDsn,
    release: `tanage@${getClientBuildSha()}`,
    environment,
  });
  return true;
}

function scheduleLazySentryBoot(): void {
  if (sentryBootScheduled || typeof window === "undefined") return;
  const dsn = (import.meta.env.VITE_SENTRY_DSN ?? "").trim();
  if (!dsn) return;

  sentryBootScheduled = true;
  const run = () => {
    void loadLazySentrySdk(dsn).catch(() => undefined);
  };

  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 4_000 });
  } else {
    window.setTimeout(run, 1_500);
  }
}

export function initClientObservability(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener("error", (event) => {
    const errObj = event.error ?? event.message;
    const isChunk = isChunkMismatchError(errObj);

    reportClientError({
      kind: isChunk ? "chunk_load_error" : "runtime_error",
      error: errObj,
      message: event.message || undefined,
    });

    if (isChunk) {
      void recoverFromChunkMismatch(event.message || "window.error chunk mismatch");
    }
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const isChunk = isChunkMismatchError(reason);

    reportClientError({
      kind: isChunk ? "chunk_load_error" : "unhandled_rejection",
      error: reason,
    });

    if (isChunk) {
      void recoverFromChunkMismatch(
        extractErrorMessage(reason) || "unhandledrejection chunk mismatch",
      );
    }
  });

  window.addEventListener("vite:preloadError", (event) => {
    const preloadEvent = event as Event & { payload?: unknown };
    const payload = preloadEvent.payload ?? "Unable to preload CSS or module chunk";
    event.preventDefault();

    reportClientError({
      kind: "chunk_load_error",
      error: payload,
      name: "VitePreloadError",
    });

    void recoverFromChunkMismatch("vite:preloadError");
  });

  window.addEventListener("online", () => {
    void flushOfflineTelemetryQueue();
  });

  if (typeof navigator === "undefined" || navigator.onLine !== false) {
    void flushOfflineTelemetryQueue();
  }

  scheduleLazySentryBoot();
}
