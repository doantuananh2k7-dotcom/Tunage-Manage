import { useCallback, useEffect, useRef, useState } from "react";
import {
  detectCapability,
  invalidateCapabilityCache,
  verifyFaceIdPasskeyDetailed,
} from "./biometricService";
import type {
  BiometricCapability,
  StoredWebAuthnCredential,
  VerifyFaceIdDetailedOptions,
  VerifyFaceIdDetailedResult,
} from "./biometricService";
import type { StorageEnv } from "./appLock";

/* ============================================================================
 * Fintech-Grade Face ID Security State Machine (`useAuthStateMachine`)
 *
 * 6 States:
 *   'IDLE' | 'SCANNING' | 'SUCCESS' | 'NOT_ENROLLED' | 'FAILED_RETRY' | 'LOCKED_PASSWORD_ONLY'
 *
 * STRICT INVARIANTS:
 * 1. Failure count is persisted in BOTH `localStorage` AND `sessionStorage`
 *    (reading `Math.max(...)`) so F5 reload cannot reset the 5-attempt lockout.
 * 2. `NOT_ENROLLED` NEVER increments the failure counter.
 * 3. Reaching 5/5 failures calls `enforceFiveAttemptLockout()`:
 *    aborts active scan, closes modal, transitions to `LOCKED_PASSWORD_ONLY`,
 *    disables Face ID button with lock badge, shows red warning banner, and
 *    focuses the password input inside `requestAnimationFrame(...)`.
 * 4. Dev simulation helpers are gated strictly by `if (import.meta.env.DEV)`
 *    so Vite dead-code-eliminates them completely from production bundles.
 * ========================================================================== */

export type FaceIdAuthState =
  | "IDLE"
  | "SCANNING"
  | "SUCCESS"
  | "NOT_ENROLLED"
  | "FAILED_RETRY"
  | "LOCKED_PASSWORD_ONLY";

export const MAX_FACE_ID_ATTEMPTS = 5 as const;
export const FACE_ID_FAILURES_STORAGE_KEY = "tanage:auth:faceid-failures" as const;

export interface FaceIdStateSnapshot {
  readonly state: FaceIdAuthState;
  readonly modalOpen: boolean;
  readonly failedAttempts: number;
  readonly maxAttempts: number;
  readonly isFaceIdDisabled: boolean;
  readonly warningMessage: string | null;
  readonly statusMessage: string | null;
  readonly capability: BiometricCapability | null;
}

export interface FaceIdMachineCallbacks {
  readonly onAuthenticated: (credential?: StoredWebAuthnCredential) => void;
  readonly focusPasswordField: () => void;
  readonly verifyFn?: (
    options?: VerifyFaceIdDetailedOptions,
  ) => Promise<VerifyFaceIdDetailedResult>;
  readonly detectCapabilityFn?: () => Promise<BiometricCapability>;
  readonly env?: StorageEnv;
  readonly scheduleFrame?: (cb: () => void) => void;
}

function getDefaultStorageEnv(): StorageEnv {
  if (typeof window === "undefined") {
    return { localStorage: null, sessionStorage: null };
  }
  let local = null;
  let session = null;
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

function parseFailureCount(raw: string | null): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_FACE_ID_ATTEMPTS, n) : 0;
}

export function readPersistedFaceIdFailures(
  env: StorageEnv = getDefaultStorageEnv(),
): number {
  const fromLocal = parseFailureCount(
    env.localStorage?.getItem(FACE_ID_FAILURES_STORAGE_KEY) ?? null,
  );
  const fromSession = parseFailureCount(
    env.sessionStorage?.getItem(FACE_ID_FAILURES_STORAGE_KEY) ?? null,
  );
  const effective = Math.max(fromLocal, fromSession);
  // Keep both storages synchronized if one was cleared
  if (effective > 0 && (fromLocal !== effective || fromSession !== effective)) {
    writePersistedFaceIdFailures(effective, env);
  }
  return effective;
}

export function writePersistedFaceIdFailures(
  count: number,
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  const clamped = Math.max(0, Math.min(MAX_FACE_ID_ATTEMPTS, Math.floor(count)));
  try {
    if (clamped === 0) {
      env.localStorage?.removeItem(FACE_ID_FAILURES_STORAGE_KEY);
      env.sessionStorage?.removeItem(FACE_ID_FAILURES_STORAGE_KEY);
    } else {
      const value = String(clamped);
      env.localStorage?.setItem(FACE_ID_FAILURES_STORAGE_KEY, value);
      env.sessionStorage?.setItem(FACE_ID_FAILURES_STORAGE_KEY, value);
    }
  } catch {
    // Ignore storage restriction
  }
}

export function clearPersistedFaceIdFailures(
  env: StorageEnv = getDefaultStorageEnv(),
): void {
  writePersistedFaceIdFailures(0, env);
}

const LOCKED_PASSWORD_ONLY_WARNING =
  "Face ID đã tạm khóa sau 5 lần thử không thành công. Vui lòng nhập mật khẩu để mở khóa.";

export interface FaceIdStateMachineController {
  readonly getSnapshot: () => FaceIdStateSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refreshCapability: (force?: boolean) => Promise<BiometricCapability>;
  readonly startScan: () => Promise<void>;
  readonly cancelScanAndUsePassword: () => void;
  readonly dismissModal: () => void;
  readonly enforceFiveAttemptLockout: () => void;
  readonly resetAfterPasswordSuccess: () => void;
  readonly simulateDevOutcome?: (outcome: "pass" | "fail") => void;
  readonly destroy: () => void;
}

/**
 * Pure, framework-agnostic Fintech Face ID State Machine core.
 * Used directly by `useAuthStateMachine` and unit-tested deterministically.
 */
export function createFaceIdStateMachine(
  callbacks: FaceIdMachineCallbacks,
): FaceIdStateMachineController {
  const env = callbacks.env ?? getDefaultStorageEnv();
  const verifyFn = callbacks.verifyFn ?? verifyFaceIdPasskeyDetailed;
  const detectFn = callbacks.detectCapabilityFn ?? (() => detectCapability());
  const scheduleFrame =
    callbacks.scheduleFrame ??
    ((cb: () => void) => {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => cb());
      } else {
        cb();
      }
    });

  const initialFailures = readPersistedFaceIdFailures(env);
  const initiallyLocked = initialFailures >= MAX_FACE_ID_ATTEMPTS;

  let snapshot: FaceIdStateSnapshot = {
    state: initiallyLocked ? "LOCKED_PASSWORD_ONLY" : "IDLE",
    modalOpen: false,
    failedAttempts: initialFailures,
    maxAttempts: MAX_FACE_ID_ATTEMPTS,
    isFaceIdDisabled: initiallyLocked,
    warningMessage: initiallyLocked ? LOCKED_PASSWORD_ONLY_WARNING : null,
    statusMessage: null,
    capability: null,
  };

  let activeAbortController: AbortController | null = null;
  const listeners = new Set<() => void>();

  const emit = (patch: Partial<FaceIdStateSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener();
    }
  };

  const abortActiveScan = () => {
    if (activeAbortController) {
      try {
        activeAbortController.abort();
      } catch {
        // Ignore
      }
      activeAbortController = null;
    }
  };

  const enforceFiveAttemptLockout = () => {
    abortActiveScan();
    writePersistedFaceIdFailures(MAX_FACE_ID_ATTEMPTS, env);
    emit({
      state: "LOCKED_PASSWORD_ONLY",
      modalOpen: false,
      failedAttempts: MAX_FACE_ID_ATTEMPTS,
      isFaceIdDisabled: true,
      warningMessage: LOCKED_PASSWORD_ONLY_WARNING,
      statusMessage: null,
    });
    scheduleFrame(() => {
      callbacks.focusPasswordField();
    });
  };

  const handleScanFailure = (reason?: string) => {
    const nextAttempts = Math.min(
      MAX_FACE_ID_ATTEMPTS,
      readPersistedFaceIdFailures(env) + 1,
    );
    writePersistedFaceIdFailures(nextAttempts, env);

    if (nextAttempts >= MAX_FACE_ID_ATTEMPTS) {
      enforceFiveAttemptLockout();
      return;
    }

    const remaining = MAX_FACE_ID_ATTEMPTS - nextAttempts;
    emit({
      state: "FAILED_RETRY",
      modalOpen: true,
      failedAttempts: nextAttempts,
      isFaceIdDisabled: false,
      warningMessage: null,
      statusMessage:
        reason ??
        `Không nhận diện được sinh trắc học. Còn ${remaining} lần thử trước khi chuyển sang mật khẩu.`,
    });
  };

  const handleScanSuccess = (credential?: StoredWebAuthnCredential) => {
    abortActiveScan();
    clearPersistedFaceIdFailures(env);
    emit({
      state: "SUCCESS",
      modalOpen: false,
      failedAttempts: 0,
      isFaceIdDisabled: false,
      warningMessage: null,
      statusMessage: "Xác thực sinh trắc học thành công!",
    });
    callbacks.onAuthenticated(credential);
  };

  const refreshCapability = async (force = false): Promise<BiometricCapability> => {
    if (force) {
      invalidateCapabilityCache();
    }
    const cap = await detectFn();
    emit({ capability: cap });
    return cap;
  };

  const startScan = async (): Promise<void> => {
    const persistedFailures = readPersistedFaceIdFailures(env);
    if (persistedFailures >= MAX_FACE_ID_ATTEMPTS) {
      enforceFiveAttemptLockout();
      return;
    }

    abortActiveScan();
    const controller = new AbortController();
    activeAbortController = controller;

    emit({
      state: "SCANNING",
      modalOpen: true,
      failedAttempts: persistedFailures,
      isFaceIdDisabled: false,
      warningMessage: null,
      statusMessage: "Đang chờ xác thực sinh trắc học phần cứng...",
    });

    const result = await verifyFn({
      signal: controller.signal,
      storage: env.localStorage,
    });

    // If this scan was aborted programmatically (e.g., user chose password or locked out)
    if (result.aborted || controller.signal.aborted) {
      return;
    }

    activeAbortController = null;

    if (result.ok) {
      handleScanSuccess(result.credential);
      return;
    }

    // STRICT INVARIANT: NOT_ENROLLED NEVER penalizes the failure counter
    if (result.notEnrolled) {
      emit({
        state: "NOT_ENROLLED",
        modalOpen: true,
        failedAttempts: persistedFailures,
        isFaceIdDisabled: false,
        warningMessage: null,
        statusMessage:
          result.reason ??
          "Thiết bị hỗ trợ Face ID nhưng chưa kích hoạt cho Tanage. Hãy đăng nhập bằng mật khẩu rồi vào Cài đặt → Bảo mật để bật.",
      });
      return;
    }

    if (result.unsupported) {
      emit({
        state: "NOT_ENROLLED",
        modalOpen: true,
        failedAttempts: persistedFailures,
        isFaceIdDisabled: false,
        warningMessage: null,
        statusMessage:
          result.reason ??
          "Trình duyệt hoặc kết nối hiện tại không hỗ trợ WebAuthn Face ID.",
      });
      return;
    }

    handleScanFailure(result.reason);
  };

  const cancelScanAndUsePassword = () => {
    abortActiveScan();
    const locked = readPersistedFaceIdFailures(env) >= MAX_FACE_ID_ATTEMPTS;
    emit({
      state: locked ? "LOCKED_PASSWORD_ONLY" : "IDLE",
      modalOpen: false,
      isFaceIdDisabled: locked,
      statusMessage: null,
    });
    scheduleFrame(() => {
      callbacks.focusPasswordField();
    });
  };

  const dismissModal = () => {
    abortActiveScan();
    const locked = readPersistedFaceIdFailures(env) >= MAX_FACE_ID_ATTEMPTS;
    emit({
      state: locked ? "LOCKED_PASSWORD_ONLY" : "IDLE",
      modalOpen: false,
      isFaceIdDisabled: locked,
      statusMessage: null,
    });
  };

  const resetAfterPasswordSuccess = () => {
    abortActiveScan();
    clearPersistedFaceIdFailures(env);
    emit({
      state: "IDLE",
      modalOpen: false,
      failedAttempts: 0,
      isFaceIdDisabled: false,
      warningMessage: null,
      statusMessage: null,
    });
  };

  const simulateDevOutcome = (outcome: "pass" | "fail") => {
    // Strictly stripped by Vite in production builds
    if (import.meta.env && import.meta.env.DEV) {
      abortActiveScan();
      if (outcome === "pass") {
        handleScanSuccess(undefined);
      } else {
        handleScanFailure("Giả lập quét Face ID thất bại (DEV).");
      }
    }
  };

  const destroy = () => {
    abortActiveScan();
    listeners.clear();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshCapability,
    startScan,
    cancelScanAndUsePassword,
    dismissModal,
    enforceFiveAttemptLockout,
    resetAfterPasswordSuccess,
    ...(import.meta.env && import.meta.env.DEV ? { simulateDevOutcome } : {}),
    destroy,
  };
}

export interface UseAuthStateMachineOptions {
  readonly onAuthenticated: (credential?: StoredWebAuthnCredential) => void;
  readonly focusPasswordField: () => void;
}

export function useAuthStateMachine(options: UseAuthStateMachineOptions) {
  const onAuthRef = useRef(options.onAuthenticated);
  const focusPwRef = useRef(options.focusPasswordField);

  useEffect(() => {
    onAuthRef.current = options.onAuthenticated;
  }, [options.onAuthenticated]);

  useEffect(() => {
    focusPwRef.current = options.focusPasswordField;
  }, [options.focusPasswordField]);

  const machineRef = useRef<FaceIdStateMachineController | null>(null);
  if (machineRef.current === null) {
    machineRef.current = createFaceIdStateMachine({
      onAuthenticated: (cred) => onAuthRef.current(cred),
      focusPasswordField: () => focusPwRef.current(),
    });
  }

  const [snapshot, setSnapshot] = useState<FaceIdStateSnapshot>(() =>
    machineRef.current!.getSnapshot(),
  );

  useEffect(() => {
    const machine = machineRef.current!;
    const unsub = machine.subscribe(() => {
      setSnapshot(machine.getSnapshot());
    });
    void machine.refreshCapability(false);
    return () => {
      unsub();
      machine.destroy();
    };
  }, []);

  const startScan = useCallback(() => {
    void machineRef.current?.startScan();
  }, []);

  const cancelScanAndUsePassword = useCallback(() => {
    machineRef.current?.cancelScanAndUsePassword();
  }, []);

  const dismissModal = useCallback(() => {
    machineRef.current?.dismissModal();
  }, []);

  const enforceFiveAttemptLockout = useCallback(() => {
    machineRef.current?.enforceFiveAttemptLockout();
  }, []);

  const resetAfterPasswordSuccess = useCallback(() => {
    machineRef.current?.resetAfterPasswordSuccess();
  }, []);

  const refreshCapability = useCallback((force = true) => {
    return machineRef.current!.refreshCapability(force);
  }, []);

  const simulateDevOutcome = useCallback((outcome: "pass" | "fail") => {
    if (import.meta.env && import.meta.env.DEV) {
      machineRef.current?.simulateDevOutcome?.(outcome);
    }
  }, []);

  return {
    ...snapshot,
    startScan,
    cancelScanAndUsePassword,
    dismissModal,
    enforceFiveAttemptLockout,
    resetAfterPasswordSuccess,
    refreshCapability,
    ...(import.meta.env && import.meta.env.DEV ? { simulateDevOutcome } : {}),
  };
}
