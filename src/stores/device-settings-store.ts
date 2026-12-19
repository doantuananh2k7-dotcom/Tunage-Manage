import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  DEFAULT_PIN_HASH_RECORD,
  createPinHashRecord,
  isPinHashRecord,
} from "@/auth/pin-crypto";
import type { PinHashRecord } from "@/auth/pin-crypto";
import { APP_META_KEYS, db } from "@/db/tanage-db";
import { setHapticsEnabled as applyGlobalHapticsFlag } from "@/lib/haptics";
import { createSafeId } from "@/lib/safe-id";
import {
  DEFAULT_DEMO_PIN_HASH,
  DEFAULT_DEMO_PIN_SALT,
  hashPinWithSalt,
} from "@/lib/sha256";

export const DEVICE_SETTINGS_STORAGE_KEY = "tanage:v3:device-settings";
export const PIN_MAX_CONSECUTIVE_FAILURES = 5;
export const PIN_LOCKOUT_DURATION_MS = 30_000;

export type SyncTransportMode = "hono_rpc" | "loopback";

export interface DeviceSettingsData {
  readonly displayName: string;
  readonly waterGoalMl: number;
  readonly hapticsEnabled: boolean;
  readonly gpuSaverMode: boolean;
  readonly privacyMode: boolean;
  readonly showSkeletonPreview: boolean;
  readonly simulatedOffline: boolean;
  readonly syncTransportMode: SyncTransportMode;
  readonly isLocked: boolean;
  readonly customPinEnabled: boolean;
  readonly isDefaultDemoPin: boolean;
  readonly pinSalt: string;
  readonly pinSha256Hex: string;
  readonly lockoutUntilEpochMs: number;
  readonly failedPinAttempts: number;
}

export interface DeviceSettingsStore extends DeviceSettingsData {
  readonly setDisplayName: (name: string) => void;
  readonly setWaterGoalMl: (goalMl: number) => void;
  readonly setHapticsEnabled: (enabled: boolean) => void;
  readonly setGpuSaverMode: (enabled: boolean) => void;
  readonly setPrivacyMode: (enabled: boolean) => void;
  readonly setShowSkeletonPreview: (enabled: boolean) => void;
  readonly setSimulatedOffline: (offline: boolean) => void;
  readonly setSyncTransportMode: (mode: SyncTransportMode) => void;
  readonly setLocked: (locked: boolean) => void;
  readonly updatePinCode: (newPin: string) => boolean;
  readonly updatePinCodeAsync: (newPin: string) => Promise<boolean>;
  readonly disableCustomPin: () => Promise<void>;
  readonly syncPinRecordFromDexie: () => Promise<void>;
  readonly resetPinAndLockForAccountPurge: () => void;
  readonly recordPinFailure: () => {
    readonly failedPinAttempts: number;
    readonly lockoutUntilEpochMs: number;
  };
  readonly clearPinLockout: () => void;
  readonly hydrateFromV2Migration: (
    patch: Partial<DeviceSettingsData>,
  ) => void;
  readonly applySafeBackupDisplaySettings: (patch: {
    readonly hapticsEnabled: boolean;
    readonly gpuSaverMode: boolean;
  }) => void;
}

const INITIAL_SYNC_TRANSPORT_MODE: SyncTransportMode =
  import.meta.env.VITE_DEFAULT_TRANSPORT_MODE === "loopback"
    ? "loopback"
    : "hono_rpc";

const DEFAULT_DEVICE_SETTINGS: DeviceSettingsData = {
  displayName: "Bạn",
  waterGoalMl: 2000,
  hapticsEnabled: true,
  gpuSaverMode: false,
  privacyMode: false,
  showSkeletonPreview: false,
  simulatedOffline: false,
  syncTransportMode: INITIAL_SYNC_TRANSPORT_MODE,
  isLocked: false,
  customPinEnabled: false,
  isDefaultDemoPin: true,
  pinSalt: DEFAULT_DEMO_PIN_SALT,
  pinSha256Hex: DEFAULT_DEMO_PIN_HASH,
  lockoutUntilEpochMs: 0,
  failedPinAttempts: 0,
};

/**
 * Zustand Store 2/3: 0ms Synchronous Device Settings & Lock Security State.
 * Persisted directly in localStorage ("tanage:v3:device-settings").
 * STRICT SECURITY INVARIANT: Plaintext pinCode is NEVER stored.
 */
export const useDeviceSettingsStore = create<DeviceSettingsStore>()(
  persist(
    (set, get) => ({
      ...DEFAULT_DEVICE_SETTINGS,

      setDisplayName: (name) =>
        set({ displayName: name.trim().slice(0, 40) || "Bạn" }),

      setWaterGoalMl: (goalMl) =>
        set({
          waterGoalMl: Math.max(500, Math.min(6000, Math.round(goalMl))),
        }),

      setHapticsEnabled: (enabled) => {
        applyGlobalHapticsFlag(enabled);
        set({ hapticsEnabled: enabled });
      },

      setGpuSaverMode: (enabled) => set({ gpuSaverMode: enabled }),

      setPrivacyMode: (enabled) => set({ privacyMode: enabled }),

      setShowSkeletonPreview: (enabled) => set({ showSkeletonPreview: enabled }),

      setSimulatedOffline: (offline) => set({ simulatedOffline: offline }),

      setSyncTransportMode: (mode) => set({ syncTransportMode: mode }),

      setLocked: (locked) =>
        set((state) => ({
          isLocked: locked && state.customPinEnabled,
        })),

      updatePinCode: (newPin) => {
        if (!/^\d{6}$/.test(newPin)) {
          return false;
        }
        const nextSalt = createSafeId("salt");
        const nextHex = hashPinWithSalt(newPin, nextSalt);
        const record: PinHashRecord = {
          salt: nextSalt,
          hashHex: nextHex,
          isDefaultDemoPin: false,
          updatedAt: Date.now(),
        };
        set({
          pinSalt: nextSalt,
          pinSha256Hex: nextHex,
          customPinEnabled: true,
          isDefaultDemoPin: false,
          failedPinAttempts: 0,
          lockoutUntilEpochMs: 0,
        });
        void db.appMeta
          .put({ key: APP_META_KEYS.PIN_HASH_RECORD, value: record })
          .catch(() => undefined);
        return true;
      },

      updatePinCodeAsync: async (newPin) => {
        if (!/^\d{6}$/.test(newPin)) {
          return false;
        }
        const record = await createPinHashRecord(newPin, false);
        set({
          pinSalt: record.salt,
          pinSha256Hex: record.hashHex,
          customPinEnabled: true,
          isDefaultDemoPin: false,
          failedPinAttempts: 0,
          lockoutUntilEpochMs: 0,
        });
        await db.appMeta
          .put({ key: APP_META_KEYS.PIN_HASH_RECORD, value: record })
          .catch(() => undefined);
        return true;
      },

      disableCustomPin: async () => {
        set({
          isLocked: false,
          customPinEnabled: false,
          isDefaultDemoPin: true,
          pinSalt: DEFAULT_PIN_HASH_RECORD.salt,
          pinSha256Hex: DEFAULT_PIN_HASH_RECORD.hashHex,
          failedPinAttempts: 0,
          lockoutUntilEpochMs: 0,
        });
        await db.appMeta
          .put({
            key: APP_META_KEYS.PIN_HASH_RECORD,
            value: DEFAULT_PIN_HASH_RECORD,
          })
          .catch(() => undefined);
      },

      syncPinRecordFromDexie: async () => {
        try {
          const row = await db.appMeta.get(APP_META_KEYS.PIN_HASH_RECORD);
          const state = get();
          if (isPinHashRecord(row?.value)) {
            const hasCustomPin = !row.value.isDefaultDemoPin;
            if (
              row.value.salt !== state.pinSalt ||
              row.value.hashHex !== state.pinSha256Hex ||
              row.value.isDefaultDemoPin !== state.isDefaultDemoPin ||
              hasCustomPin !== state.customPinEnabled
            ) {
              set({
                pinSalt: row.value.salt,
                pinSha256Hex: row.value.hashHex,
                isDefaultDemoPin: row.value.isDefaultDemoPin,
                customPinEnabled: hasCustomPin,
                isLocked: hasCustomPin ? state.isLocked : false,
              });
            }
          } else {
            const currentRecord: PinHashRecord = {
              salt: state.pinSalt || DEFAULT_PIN_HASH_RECORD.salt,
              hashHex: state.pinSha256Hex || DEFAULT_PIN_HASH_RECORD.hashHex,
              isDefaultDemoPin: state.isDefaultDemoPin,
              updatedAt: Date.now(),
            };
            await db.appMeta.put({
              key: APP_META_KEYS.PIN_HASH_RECORD,
              value: currentRecord,
            });
          }
        } catch {
          // Non-critical if IndexedDB not yet open
        }
      },

      resetPinAndLockForAccountPurge: () => {
        set({
          isLocked: false,
          customPinEnabled: false,
          isDefaultDemoPin: DEFAULT_PIN_HASH_RECORD.isDefaultDemoPin,
          pinSalt: DEFAULT_PIN_HASH_RECORD.salt,
          pinSha256Hex: DEFAULT_PIN_HASH_RECORD.hashHex,
          lockoutUntilEpochMs: 0,
          failedPinAttempts: 0,
        });
      },

      recordPinFailure: () => {
        const nextFails = get().failedPinAttempts + 1;
        const lockoutUntilEpochMs =
          nextFails >= PIN_MAX_CONSECUTIVE_FAILURES
            ? Date.now() + PIN_LOCKOUT_DURATION_MS
            : get().lockoutUntilEpochMs;

        set({
          failedPinAttempts: nextFails,
          lockoutUntilEpochMs,
        });

        return {
          failedPinAttempts: nextFails,
          lockoutUntilEpochMs,
        };
      },

      clearPinLockout: () =>
        set({
          failedPinAttempts: 0,
          lockoutUntilEpochMs: 0,
        }),

      hydrateFromV2Migration: (patch) => {
        if (typeof patch.hapticsEnabled === "boolean") {
          applyGlobalHapticsFlag(patch.hapticsEnabled);
        }
        set((state) => ({
          hapticsEnabled:
            typeof patch.hapticsEnabled === "boolean"
              ? patch.hapticsEnabled
              : state.hapticsEnabled,
          gpuSaverMode:
            typeof patch.gpuSaverMode === "boolean"
              ? patch.gpuSaverMode
              : state.gpuSaverMode,
          showSkeletonPreview:
            typeof patch.showSkeletonPreview === "boolean"
              ? patch.showSkeletonPreview
              : state.showSkeletonPreview,
          isLocked:
            typeof patch.isLocked === "boolean"
              ? patch.isLocked
              : state.isLocked,
          isDefaultDemoPin:
            typeof patch.isDefaultDemoPin === "boolean"
              ? patch.isDefaultDemoPin
              : state.isDefaultDemoPin,
          pinSalt:
            typeof patch.pinSalt === "string" && patch.pinSalt.length > 0
              ? patch.pinSalt
              : state.pinSalt,
          pinSha256Hex:
            typeof patch.pinSha256Hex === "string" &&
            patch.pinSha256Hex.length === 64
              ? patch.pinSha256Hex
              : state.pinSha256Hex,
          lockoutUntilEpochMs:
            typeof patch.lockoutUntilEpochMs === "number" &&
            Number.isFinite(patch.lockoutUntilEpochMs)
              ? Math.max(0, patch.lockoutUntilEpochMs)
              : state.lockoutUntilEpochMs,
          failedPinAttempts:
            typeof patch.failedPinAttempts === "number" &&
            Number.isFinite(patch.failedPinAttempts)
              ? Math.max(0, Math.round(patch.failedPinAttempts))
              : state.failedPinAttempts,
        }));
      },

      applySafeBackupDisplaySettings: (patch) => {
        applyGlobalHapticsFlag(patch.hapticsEnabled);
        set({
          hapticsEnabled: patch.hapticsEnabled,
          gpuSaverMode: patch.gpuSaverMode,
        });
      },
    }),
    {
      name: DEVICE_SETTINGS_STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state): DeviceSettingsData => ({
        displayName: state.displayName,
        waterGoalMl: state.waterGoalMl,
        hapticsEnabled: state.hapticsEnabled,
        gpuSaverMode: false,
        privacyMode: state.privacyMode,
        showSkeletonPreview: false,
        simulatedOffline: false,
        syncTransportMode: state.syncTransportMode,
        isLocked: state.customPinEnabled ? state.isLocked : false,
        customPinEnabled: state.customPinEnabled,
        isDefaultDemoPin: state.isDefaultDemoPin,
        pinSalt: state.pinSalt,
        pinSha256Hex: state.pinSha256Hex,
        lockoutUntilEpochMs: state.lockoutUntilEpochMs,
        failedPinAttempts: state.failedPinAttempts,
      }),
      onRehydrateStorage: () => (rehydrated) => {
        if (rehydrated) {
          applyGlobalHapticsFlag(rehydrated.hapticsEnabled);
          if (rehydrated.simulatedOffline) {
            rehydrated.setSimulatedOffline(false);
          }
          if (rehydrated.gpuSaverMode) {
            rehydrated.setGpuSaverMode(false);
          }
        }
      },
    },
  ),
);
