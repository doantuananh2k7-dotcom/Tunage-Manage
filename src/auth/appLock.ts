import {
  getLocalAccount,
  hasConfiguredOwner,
  normalizeAccountIdentifier,
} from "./cryptoVault";
import type { StorageLike } from "./cryptoVault";

/* ============================================================================
 * Tanage Local Device Lock, Session Persistence & Privacy Veil Lifecycle
 *
 * STRICT INVARIANTS:
 * 1. Screen Lock (`lockScreenNow` / auto-lock timeout) ONLY sets `MANUAL_LOCK = "1"`.
 *    It NEVER deletes `AuthSession`, NEVER deletes `REMEMBERED_IDENTIFIER`, and
 *    NEVER calls `/api/auth/logout` (Cloud cookie stays intact).
 * 2. Sign Out (`signOutFull`) clears `AuthSession` from BOTH `localStorage` and
 *    `sessionStorage`, clears `REMEMBERED_IDENTIFIER`, clears `LIVE_SESSION_MARKER`,
 *    and calls `POST /api/auth/logout`.
 * 3. Privacy Veil & Auto-Lock listen ONLY to `document.visibilitychange`,
 *    `window.pagehide`, `window.focus`, `window.pageshow`.
 *    STRICTLY NEVER attach `window.blur` (prevents iOS Keychain / Control Center false lock).
 * 4. `filePickerGraceUntil` (90s) suppresses Privacy Veil & auto-lock while the OS
 *    photo/file picker is open, and revokes immediately upon `focus` or `visible`
 *    (including when the user taps Cancel).
 * ========================================================================== */

export const AUTH_SESSION_STORAGE_KEY = "tanage:auth:session" as const;
export const REMEMBERED_IDENTIFIER_KEY =
  "tanage:auth:remembered-identifier" as const;
export const MANUAL_LOCK_STORAGE_KEY = "tanage:auth:manual-lock" as const;
export const LIVE_SESSION_MARKER_KEY =
  "tanage:auth:live-session-marker" as const;
export const LOCK_CONFIG_STORAGE_KEY = "tanage:auth:lock-config" as const;
export const LAST_HIDDEN_AT_STORAGE_KEY = "tanage:auth:last-hidden-at" as const;
export const LAST_ACTIVE_AT_STORAGE_KEY = "tanage:auth:last-active-at" as const;

export const REMEMBER_ME_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const SESSION_ONLY_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
export const FILE_PICKER_GRACE_MS = 90_000; // 90 seconds

/**
 * 4 auto-lock timeout modes:
 * - `0`: Ngay lập tức khi rời app
 * - `1`: Sau 1 phút
 * - `5`: Sau 5 phút (mặc định)
 * - `-1`: Chỉ khóa khi khởi chạy lại app mới (dựa vào `sessionStorage` `LIVE_SESSION_MARKER`)
 */
export type AutoLockTimeoutMin = 0 | 1 | 5 | -1;

export const AUTO_LOCK_TIMEOUT_OPTIONS: ReadonlyArray<{
  readonly value: AutoLockTimeoutMin;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: 0,
    label: "Ngay lập tức",
    description: "Khóa ngay khi ẩn ứng dụng hoặc chuyển app",
  },
  {
    value: 1,
    label: "Sau 1 phút",
    description: "Tự động khóa sau 1 phút ở chế độ nền",
  },
  {
    value: 5,
    label: "Sau 5 phút",
    description: "Cân bằng bảo mật và tiện lợi (mặc định)",
  },
  {
    value: -1,
    label: "Khi mở lại app",
    description: "Chỉ khóa khi khởi chạy lại phiên ứng dụng mới",
  },
] as const;

export interface AppLockConfig {
  readonly enabled: boolean;
  readonly timeoutMin: AutoLockTimeoutMin;
}

export const DEFAULT_APP_LOCK_CONFIG: AppLockConfig = {
  enabled: true,
  timeoutMin: 5,
};

export interface AuthSession {
  readonly accountId: string;
  readonly displayName: string;
  readonly identifier: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly rememberMe: boolean;
}

export interface StorageEnv {
  readonly localStorage: StorageLike | null;
  readonly sessionStorage: StorageLike | null;
}

export interface BootLockEvaluation {
  readonly shouldBeLocked: boolean;
  readonly reason:
    | "unlocked"
    | "setup_required"
    | "no_session"
    | "manual_lock"
    | "timeout_lock";
  readonly session: AuthSession | null;
  readonly config: AppLockConfig;
  readonly ownerConfigured: boolean;
}

function getDefaultStorageEnv(): StorageEnv {
  if (typeof window === "undefined") {
    return { localStorage: null, sessionStorage: null };
  }
  let local: StorageLike | null = null;
  let session: StorageLike | null = null;
  try {
    local = window.localStorage;
  } catch {
    local = null;
  }
  try {
    session = window.sessionStorage;
  } catch {
    session = null;
  }
  return { localStorage: local, sessionStorage: session };
}

function isValidTimeoutMin(value: unknown): value is AutoLockTimeoutMin {
  return value === 0 || value === 1 || value === 5 || value === -1;
}

/* ============================================================================
 * AppLock Config (Enabled + 4 Timeout Modes)
 * ========================================================================== */

const configListeners = new Set<() => void>();

export function subscribeAppLockConfig(listener: () => void): () => void {
  configListeners.add(listener);
  return () => {
    configListeners.delete(listener);
  };
}

function notifyConfigListeners(): void {
  for (const listener of configListeners) {
    listener();
  }
}

export function getAppLockConfig(
  env: StorageEnv = getDefaultStorageEnv(),
): AppLockConfig {
  const storage = env.localStorage;
  if (!storage) return DEFAULT_APP_LOCK_CONFIG;
  try {
    const raw = storage.getItem(LOCK_CONFIG_STORAGE_KEY);
    if (!raw) return DEFAULT_APP_LOCK_CONFIG;
    const parsed = JSON.parse(raw) as Partial<AppLockConfig>;
    return {
      enabled:
        typeof parsed.enabled === "boolean"
          ? parsed.enabled
          : DEFAULT_APP_LOCK_CONFIG.enabled,
      timeoutMin: isValidTimeoutMin(parsed.timeoutMin)
        ? parsed.timeoutMin
        : DEFAULT_APP_LOCK_CONFIG.timeoutMin,
    };
  } catch {
    return DEFAULT_APP_LOCK_CONFIG;
  }
}

export function setAppLockConfig(
  patch: Partial<AppLockConfig>,
  env: StorageEnv = getDefaultStorageEnv(),
): AppLockConfig {
  const prev = getAppLockConfig(env);
  const next: AppLockConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    timeoutMin: isValidTimeoutMin(patch.timeoutMin)
      ? patch.timeoutMin
      : prev.timeoutMin,
  };
  try {
    env.localStorage?.setItem(LOCK_CONFIG_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage write restriction
  }
  notifyConfigListeners();
  return next;
}

/* ============================================================================
 * Session Persistence (localStorage 7d vs sessionStorage 12h + Remembered ID)
 * ========================================================================== */

function parseAuthSession(raw: string | null): AuthSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AuthSession>;
    if (
      typeof parsed.accountId !== "string" ||
      parsed.accountId.length === 0 ||
      typeof parsed.displayName !== "string" ||
      typeof parsed.issuedAt !== "number" ||
      typeof parsed.expiresAt !== "number" ||
      typeof parsed.rememberMe !== "boolean"
    ) {
      return null;
    }
    return {
      accountId: parsed.accountId,
      displayName: parsed.displayName,
      identifier:
        typeof parsed.identifier === "string" ? parsed.identifier : "",
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
      rememberMe: parsed.rememberMe,
    };
  } catch {
    return null;
  }
}

export function persistAuthSession(
  input: {
    readonly accountId: string;
    readonly displayName: string;
    readonly identifier?: string;
    readonly rememberMe: boolean;
  },
  options: {
    readonly now?: number;
    readonly env?: StorageEnv;
  } = {},
): AuthSession {
  const now = options.now ?? Date.now();
  const env = options.env ?? getDefaultStorageEnv();
  const ttlMs = input.rememberMe ? REMEMBER_ME_TTL_MS : SESSION_ONLY_TTL_MS;
  const normalizedId = input.identifier
    ? normalizeAccountIdentifier(input.identifier)
    : "";

  const session: AuthSession = {
    accountId: input.accountId,
    displayName: input.displayName.trim() || "Chủ sở hữu",
    identifier: normalizedId,
    issuedAt: now,
    expiresAt: now + ttlMs,
    rememberMe: input.rememberMe,
  };

  const serialized = JSON.stringify(session);

  if (input.rememberMe) {
    try {
      env.localStorage?.setItem(AUTH_SESSION_STORAGE_KEY, serialized);
      env.sessionStorage?.removeItem(AUTH_SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  } else {
    try {
      env.sessionStorage?.setItem(AUTH_SESSION_STORAGE_KEY, serialized);
      env.localStorage?.removeItem(AUTH_SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  if (normalizedId.length > 0) {
    setRememberedIdentifier(normalizedId, env);
  }

  return session;
}

export function getAuthSession(
  now = Date.now(),
  env: StorageEnv = getDefaultStorageEnv(),
): AuthSession | null {
  // Check sessionStorage first (active non-remembered tab session), then localStorage
  const fromSession = parseAuthSession(
    env.sessionStorage?.getItem(AUTH_SESSION_STORAGE_KEY) ?? null,
  );
  if (fromSession) {
    if (fromSession.expiresAt > now) {
      return fromSession;
    }
    try {
      env.sessionStorage?.removeItem(AUTH_SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  const fromLocal = parseAuthSession(
    env.localStorage?.getItem(AUTH_SESSION_STORAGE_KEY) ?? null,
  );
  if (fromLocal) {
    if (fromLocal.expiresAt > now) {
      return fromLocal;
    }
    try {
      env.localStorage?.removeItem(AUTH_SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  return null;
}

export function getRememberedIdentifier(
  env: StorageEnv = getDefaultStorageEnv(),
): string {
  try {
    return env.localStorage?.getItem(REMEMBERED_IDENTIFIER_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setRememberedIdentifier(
  identifier: string,
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  const normalized = normalizeAccountIdentifier(identifier);
  try {
    if (normalized.length > 0) {
      env.localStorage?.setItem(REMEMBERED_IDENTIFIER_KEY, normalized);
    } else {
      env.localStorage?.removeItem(REMEMBERED_IDENTIFIER_KEY);
    }
  } catch {
    // Ignore
  }
}

export function clearRememberedIdentifier(
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  try {
    env.localStorage?.removeItem(REMEMBERED_IDENTIFIER_KEY);
  } catch {
    // Ignore
  }
}

/* ============================================================================
 * Manual Lock, Live Session Marker & Auto-Lock Timeout Evaluation
 * ========================================================================== */

export function isManualLockActive(
  env: StorageEnv = getDefaultStorageEnv(),
): boolean {
  try {
    return env.localStorage?.getItem(MANUAL_LOCK_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setManualLockActive(
  active: boolean,
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  try {
    if (active) {
      env.localStorage?.setItem(MANUAL_LOCK_STORAGE_KEY, "1");
    } else {
      env.localStorage?.removeItem(MANUAL_LOCK_STORAGE_KEY);
    }
  } catch {
    // Ignore
  }
}

export function hasLiveSessionMarker(
  env: StorageEnv = getDefaultStorageEnv(),
): boolean {
  try {
    return env.sessionStorage?.getItem(LIVE_SESSION_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

export function markLiveSessionActive(
  now = Date.now(),
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  try {
    env.sessionStorage?.setItem(LIVE_SESSION_MARKER_KEY, "1");
    env.localStorage?.removeItem(MANUAL_LOCK_STORAGE_KEY);
    env.localStorage?.removeItem(LAST_HIDDEN_AT_STORAGE_KEY);
    env.localStorage?.setItem(LAST_ACTIVE_AT_STORAGE_KEY, String(Math.floor(now)));
  } catch {
    // Ignore
  }
}

export function recordAppHidden(
  now = Date.now(),
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  try {
    const existing = getLastHiddenAt(env);
    // Preserve earliest hidden timestamp while app remains continuously hidden
    if (existing === null) {
      env.localStorage?.setItem(
        LAST_HIDDEN_AT_STORAGE_KEY,
        String(Math.floor(now)),
      );
    }
    env.localStorage?.setItem(LAST_ACTIVE_AT_STORAGE_KEY, String(Math.floor(now)));
  } catch {
    // Ignore
  }
}

export function clearAppHidden(env: StorageEnv = getDefaultStorageEnv()): void {
  try {
    env.localStorage?.removeItem(LAST_HIDDEN_AT_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function touchAppActivity(
  now = Date.now(),
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  try {
    env.localStorage?.setItem(LAST_ACTIVE_AT_STORAGE_KEY, String(Math.floor(now)));
  } catch {
    // Ignore
  }
}

function parseTimestamp(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function getLastHiddenAt(
  env: StorageEnv = getDefaultStorageEnv(),
): number | null {
  try {
    return parseTimestamp(
      env.localStorage?.getItem(LAST_HIDDEN_AT_STORAGE_KEY) ?? null,
    );
  } catch {
    return null;
  }
}

export function getLastActiveAt(
  env: StorageEnv = getDefaultStorageEnv(),
): number | null {
  try {
    return parseTimestamp(
      env.localStorage?.getItem(LAST_ACTIVE_AT_STORAGE_KEY) ?? null,
    );
  } catch {
    return null;
  }
}

/**
 * Evaluates whether the screen MUST be locked right now according to:
 * - `MANUAL_LOCK = '1'`
 * - `timeoutMin = -1`: lock ONLY on fresh app launch (missing `LIVE_SESSION_MARKER` in sessionStorage)
 * - `timeoutMin = 0`: lock immediately upon backgrounding (`lastHiddenAt !== null`) or fresh launch
 * - `timeoutMin = 1 | 5`: lock if background duration / elapsed time >= `timeoutMin * 60_000`
 */
export function shouldLockScreenNow(
  timeoutMin: AutoLockTimeoutMin,
  now = Date.now(),
  env: StorageEnv = getDefaultStorageEnv(),
): boolean {
  if (isManualLockActive(env)) {
    return true;
  }

  const hasMarker = hasLiveSessionMarker(env);

  if (timeoutMin === -1) {
    return !hasMarker;
  }

  const lastHiddenAt = getLastHiddenAt(env);

  if (timeoutMin === 0) {
    if (!hasMarker) return true;
    if (lastHiddenAt !== null) return true;
    return false;
  }

  const thresholdMs = timeoutMin * 60_000;

  if (lastHiddenAt !== null) {
    return now - lastHiddenAt >= thresholdMs;
  }

  if (!hasMarker) {
    const lastActiveAt = getLastActiveAt(env);
    if (lastActiveAt === null) {
      return true;
    }
    return now - lastActiveAt >= thresholdMs;
  }

  return false;
}

/**
 * Synchronous 1-shot boot evaluator called before first render (`bootEvaluatedRef`)
 * so inner AppShell UI NEVER flashes before locking.
 */
export function evaluateInitialBootLock(
  now = Date.now(),
  env: StorageEnv = getDefaultStorageEnv(),
): BootLockEvaluation {
  const ownerConfigured = hasConfiguredOwner(env.localStorage);
  const config = getAppLockConfig(env);
  const session = getAuthSession(now, env);

  if (!session) {
    return {
      shouldBeLocked: true,
      reason: ownerConfigured ? "no_session" : "setup_required",
      session: null,
      config,
      ownerConfigured,
    };
  }

  if (isManualLockActive(env)) {
    return {
      shouldBeLocked: true,
      reason: "manual_lock",
      session,
      config,
      ownerConfigured,
    };
  }

  if (config.enabled && shouldLockScreenNow(config.timeoutMin, now, env)) {
    setManualLockActive(true, env);
    return {
      shouldBeLocked: true,
      reason: "timeout_lock",
      session,
      config,
      ownerConfigured,
    };
  }

  // Unlocked cleanly on boot
  markLiveSessionActive(now, env);
  return {
    shouldBeLocked: false,
    reason: "unlocked",
    session,
    config,
    ownerConfigured,
  };
}

/* ============================================================================
 * Strict Separation: Screen Lock (`lockScreenNow`) vs Full Sign Out (`signOutFull`)
 * ========================================================================== */

/**
 * Screen Lock ONLY:
 * - Sets `MANUAL_LOCK = '1'`
 * - NEVER clears `AuthSession`
 * - NEVER clears `REMEMBERED_IDENTIFIER`
 * - NEVER clears Cloud HttpOnly cookie
 */
export function lockScreenNow(env: StorageEnv = getDefaultStorageEnv()): void {
  setManualLockActive(true, env);
}

/**
 * Full Sign Out:
 * - Clears `AuthSession` from BOTH `localStorage` and `sessionStorage`
 * - Clears `REMEMBERED_IDENTIFIER`
 * - Clears `LIVE_SESSION_MARKER`, `MANUAL_LOCK`, hidden/active timestamps
 * - Calls `POST /api/auth/logout` to revoke Cloud HttpOnly Cookie (best-effort)
 */
export async function signOutFull(
  options: {
    readonly env?: StorageEnv;
    readonly fetchImpl?: typeof fetch;
    readonly skipCloudCall?: boolean;
  } = {},
): Promise<void> {
  const env = options.env ?? getDefaultStorageEnv();
  try {
    env.localStorage?.removeItem(AUTH_SESSION_STORAGE_KEY);
    env.sessionStorage?.removeItem(AUTH_SESSION_STORAGE_KEY);
    env.localStorage?.removeItem(REMEMBERED_IDENTIFIER_KEY);
    env.sessionStorage?.removeItem(LIVE_SESSION_MARKER_KEY);
    env.localStorage?.removeItem(MANUAL_LOCK_STORAGE_KEY);
    env.localStorage?.removeItem(LAST_HIDDEN_AT_STORAGE_KEY);
    env.localStorage?.removeItem(LAST_ACTIVE_AT_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions
  }

  if (options.skipCloudCall) return;

  const fetchFn =
    options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchFn) return;

  try {
    await fetchFn("/api/auth/logout", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  } catch {
    // Offline or no cloud backend configured — local sign-out already complete
  }
}

export function resolveActiveDisplayName(
  env: StorageEnv = getDefaultStorageEnv(),
): string {
  const session = getAuthSession(Date.now(), env);
  if (session?.displayName) return session.displayName;
  const localAccount = getLocalAccount(env.localStorage);
  if (localAccount?.displayName) return localAccount.displayName;
  return "Bạn";
}

/* ============================================================================
 * File Picker Grace (90s) & Privacy Veil Lifecycle Controller
 *
 * Listens STRICTLY to:
 *  - document: `visibilitychange`
 *  - window:   `pagehide`, `focus`, `pageshow`
 * STRICTLY NEVER listens to `window.blur`!
 * ========================================================================== */

let globalFilePickerGraceUntil = 0;

export function grantFilePickerGrace(
  now = Date.now(),
  durationMs = FILE_PICKER_GRACE_MS,
): number {
  globalFilePickerGraceUntil = now + Math.max(0, durationMs);
  return globalFilePickerGraceUntil;
}

export function revokeFilePickerGrace(): void {
  globalFilePickerGraceUntil = 0;
}

export function getFilePickerGraceUntil(): number {
  return globalFilePickerGraceUntil;
}

export function isFilePickerGraceActive(now = Date.now()): boolean {
  return globalFilePickerGraceUntil > now;
}

export interface LifecycleWindowLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface LifecycleDocumentLike {
  readonly visibilityState: string;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface AppLockLifecycleOptions {
  readonly isUnlocked: () => boolean;
  readonly getConfig?: () => AppLockConfig;
  readonly onVeilChange: (active: boolean) => void;
  readonly onLockRequired: () => void;
  readonly env?: StorageEnv;
  readonly now?: () => number;
}

export interface AppLockLifecycleController {
  readonly attach: (
    win: LifecycleWindowLike,
    doc: LifecycleDocumentLike,
  ) => () => void;
  readonly grantFilePickerGrace: (durationMs?: number) => number;
  readonly revokeFilePickerGrace: () => void;
  readonly isFilePickerGraceActive: () => boolean;
  readonly getFilePickerGraceUntil: () => number;
  readonly handleHidden: () => void;
  readonly handleVisibleOrFocus: () => void;
}

export function createAppLockLifecycleController(
  options: AppLockLifecycleOptions,
): AppLockLifecycleController {
  const env = options.env ?? getDefaultStorageEnv();
  const nowFn = options.now ?? (() => Date.now());
  const getConfig = options.getConfig ?? (() => getAppLockConfig(env));

  let localGraceUntil = 0;

  const isGraceActive = (now: number): boolean =>
    localGraceUntil > now || globalFilePickerGraceUntil > now;

  const revokeGrace = (): void => {
    localGraceUntil = 0;
    globalFilePickerGraceUntil = 0;
  };

  const grantGrace = (durationMs = FILE_PICKER_GRACE_MS): number => {
    const until = nowFn() + Math.max(0, durationMs);
    localGraceUntil = until;
    globalFilePickerGraceUntil = until;
    return until;
  };

  const handleHidden = (): void => {
    const now = nowFn();
    if (!options.isUnlocked()) return;

    // Respect 90s OS file/photo picker grace window — skip Privacy Veil & auto-lock
    if (isGraceActive(now)) {
      return;
    }

    options.onVeilChange(true);
    recordAppHidden(now, env);

    const cfg = getConfig();
    if (cfg.enabled && cfg.timeoutMin === 0) {
      lockScreenNow(env);
      options.onLockRequired();
      options.onVeilChange(false);
    }
  };

  const handleVisibleOrFocus = (): void => {
    const now = nowFn();
    // Always revoke file picker grace immediately on return (even if user pressed Cancel)
    revokeGrace();

    if (!options.isUnlocked()) {
      options.onVeilChange(false);
      return;
    }

    const cfg = getConfig();
    if (cfg.enabled && shouldLockScreenNow(cfg.timeoutMin, now, env)) {
      lockScreenNow(env);
      options.onLockRequired();
      options.onVeilChange(false);
      return;
    }

    clearAppHidden(env);
    touchAppActivity(now, env);
    options.onVeilChange(false);
  };

  const attach = (
    win: LifecycleWindowLike,
    doc: LifecycleDocumentLike,
  ): (() => void) => {
    const onVisibilityChange = () => {
      if (doc.visibilityState === "hidden") {
        handleHidden();
      } else if (doc.visibilityState === "visible") {
        handleVisibleOrFocus();
      }
    };

    const onPageHide = () => {
      handleHidden();
    };

    const onFocus = () => {
      handleVisibleOrFocus();
    };

    const onPageShow = () => {
      handleVisibleOrFocus();
    };

    // STRICTLY ONLY these 4 events — NEVER `window.blur`!
    doc.addEventListener("visibilitychange", onVisibilityChange);
    win.addEventListener("pagehide", onPageHide);
    win.addEventListener("focus", onFocus);
    win.addEventListener("pageshow", onPageShow);

    return () => {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("pagehide", onPageHide);
      win.removeEventListener("focus", onFocus);
      win.removeEventListener("pageshow", onPageShow);
    };
  };

  return {
    attach,
    grantFilePickerGrace: grantGrace,
    revokeFilePickerGrace: revokeGrace,
    isFilePickerGraceActive: () => isGraceActive(nowFn()),
    getFilePickerGraceUntil: () =>
      Math.max(localGraceUntil, globalFilePickerGraceUntil),
    handleHidden,
    handleVisibleOrFocus,
  };
}

/* ============================================================================
 * Optional Cloud Owner Auth API Bridge (Non-blocking on Offline / Local Mode)
 * ========================================================================== */

export interface CloudOwnerSessionStatus {
  readonly available: boolean;
  readonly authenticated: boolean;
  readonly sub?: string;
  readonly expiresAt?: number;
}

export async function fetchCloudOwnerSession(
  fetchImpl: typeof fetch = fetch,
): Promise<CloudOwnerSessionStatus> {
  try {
    const res = await fetchImpl("/api/auth/session", {
      method: "GET",
      credentials: "include",
    });
    if (!res.ok) {
      return { available: false, authenticated: false };
    }
    const data = (await res.json()) as {
      readonly authenticated?: boolean;
      readonly sub?: string;
      readonly expiresAt?: number;
    };
    return {
      available: true,
      authenticated: Boolean(data.authenticated),
      sub: data.sub,
      expiresAt: data.expiresAt,
    };
  } catch {
    return { available: false, authenticated: false };
  }
}

export async function loginCloudOwner(
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly message?: string;
}> {
  try {
    const res = await fetchImpl("/api/auth/login", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password }),
    });
    const data = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly error?: string | { readonly message?: string };
    } | null;
    if (res.ok && data?.ok) {
      return { ok: true, status: res.status };
    }
    const message =
      typeof data?.error === "string"
        ? data.error
        : data?.error?.message ?? "Đăng nhập phiên Cloud thất bại.";
    return { ok: false, status: res.status, message };
  } catch {
    return { ok: false, status: 0, message: "Không thể kết nối máy chủ Cloud." };
  }
}
