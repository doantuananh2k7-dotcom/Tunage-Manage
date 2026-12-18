import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { createSafeId } from "@/lib/safe-id";
import type { DeepLinkEntityKind } from "@/stores/ui-shell-store";
import type { DayOfWeek } from "@/types/domain";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "../../shared/contracts";

export const NOTIFICATION_CENTER_STORAGE_KEY = "tanage:v3:notification-center";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 25;

export interface NotificationTargetLink {
  readonly tab: "routine" | "schedule" | "academics" | "tutoring";
  readonly subTab?: string;
  readonly dateKey?: string;
  readonly dayOfWeek?: DayOfWeek;
  readonly entityKind?: DeepLinkEntityKind;
  readonly entityId?: string;
}

export type StoredNotificationCategory =
  | "course"
  | "tutoring"
  | "schedule"
  | "deadline"
  | "tuition"
  | "pomodoro"
  | "system";

export interface StoredLocalNotification {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly category: StoredNotificationCategory;
  readonly createdAtMs: number;
  readonly target?: NotificationTargetLink;
}

export interface NotificationCenterPersistedState {
  readonly localPreferences: NotificationPreferences;
  readonly readIds: Readonly<Record<string, number>>;
  readonly dismissedIds: Readonly<Record<string, number>>;
  readonly firedReminderKeys: Readonly<Record<string, number>>;
  readonly historyLog: readonly StoredLocalNotification[];
  readonly homeBannerDismissedDateKey: string | null;
  readonly homeBannerDismissedSignature: string | null;
}

export interface NotificationCenterStore
  extends NotificationCenterPersistedState {
  readonly updateLocalPreferences: (
    patch: Partial<NotificationPreferences>,
  ) => void;
  readonly markRead: (id: string) => void;
  readonly markManyRead: (ids: readonly string[]) => void;
  readonly dismissNotification: (id: string) => void;
  readonly restoreDismissed: () => void;
  readonly appendHistory: (
    entry: Omit<StoredLocalNotification, "id" | "createdAtMs"> & {
      readonly id?: string;
    },
  ) => string;
  readonly clearHistory: () => void;
  readonly markReminderFired: (dedupeKey: string) => void;
  readonly hasReminderFired: (dedupeKey: string) => boolean;
  readonly dismissHomeBanner: (dateKey: string, signature: string) => void;
  readonly resetForAccountPurge: () => void;
}

function pruneRecordByAge(
  map: Readonly<Record<string, number>>,
  nowMs: number,
  maxAgeMs = RETENTION_MS,
): Record<string, number> {
  const cutoff = nowMs - maxAgeMs;
  const out: Record<string, number> = {};
  for (const [k, ts] of Object.entries(map)) {
    if (typeof ts === "number" && ts >= cutoff) {
      out[k] = ts;
    }
  }
  return out;
}

const DEFAULT_LOCAL_PREFS: NotificationPreferences = {
  ...DEFAULT_NOTIFICATION_PREFERENCES,
  enabled: false,
  quietHours: { ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours },
};

const INITIAL_STATE: NotificationCenterPersistedState = {
  localPreferences: DEFAULT_LOCAL_PREFS,
  readIds: {},
  dismissedIds: {},
  firedReminderKeys: {},
  historyLog: [],
  homeBannerDismissedDateKey: null,
  homeBannerDismissedSignature: null,
};

export const useNotificationCenterStore = create<NotificationCenterStore>()(
  persist(
    (set, get) => ({
      ...INITIAL_STATE,

      updateLocalPreferences: (patch) =>
        set((state) => ({
          localPreferences: {
            ...state.localPreferences,
            ...patch,
            quietHours: {
              ...state.localPreferences.quietHours,
              ...(patch.quietHours ?? {}),
            },
          },
        })),

      markRead: (id) =>
        set((state) => {
          if (state.readIds[id] !== undefined) return state;
          const nowMs = Date.now();
          return {
            readIds: {
              ...pruneRecordByAge(state.readIds, nowMs),
              [id]: nowMs,
            },
          };
        }),

      markManyRead: (ids) =>
        set((state) => {
          if (ids.length === 0) return state;
          const nowMs = Date.now();
          const next = pruneRecordByAge(state.readIds, nowMs);
          for (const id of ids) {
            next[id] = nowMs;
          }
          return { readIds: next };
        }),

      dismissNotification: (id) =>
        set((state) => {
          const nowMs = Date.now();
          return {
            dismissedIds: {
              ...pruneRecordByAge(state.dismissedIds, nowMs),
              [id]: nowMs,
            },
            readIds: {
              ...pruneRecordByAge(state.readIds, nowMs),
              [id]: nowMs,
            },
          };
        }),

      restoreDismissed: () => set({ dismissedIds: {} }),

      appendHistory: (entry) => {
        const nowMs = Date.now();
        const id = entry.id ?? createSafeId("notif");
        const nextItem: StoredLocalNotification = {
          id,
          title: entry.title,
          body: entry.body,
          category: entry.category,
          createdAtMs: nowMs,
          target: entry.target,
        };
        set((state) => ({
          historyLog: [
            nextItem,
            ...state.historyLog.filter((item) => item.id !== id),
          ].slice(0, MAX_HISTORY_ENTRIES),
        }));
        return id;
      },

      clearHistory: () => set({ historyLog: [] }),

      markReminderFired: (dedupeKey) =>
        set((state) => {
          const nowMs = Date.now();
          return {
            firedReminderKeys: {
              ...pruneRecordByAge(state.firedReminderKeys, nowMs, 3 * 86_400_000),
              [dedupeKey]: nowMs,
            },
          };
        }),

      hasReminderFired: (dedupeKey) =>
        get().firedReminderKeys[dedupeKey] !== undefined,

      dismissHomeBanner: (dateKey, signature) =>
        set({
          homeBannerDismissedDateKey: dateKey,
          homeBannerDismissedSignature: signature,
        }),

      resetForAccountPurge: () => {
        set({ ...INITIAL_STATE });
        if (typeof window !== "undefined") {
          try {
            window.localStorage.removeItem(NOTIFICATION_CENTER_STORAGE_KEY);
          } catch {
            // Ignore storage restriction
          }
        }
      },
    }),
    {
      name: NOTIFICATION_CENTER_STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state): NotificationCenterPersistedState => ({
        localPreferences: state.localPreferences,
        readIds: state.readIds,
        dismissedIds: state.dismissedIds,
        firedReminderKeys: state.firedReminderKeys,
        historyLog: state.historyLog,
        homeBannerDismissedDateKey: state.homeBannerDismissedDateKey,
        homeBannerDismissedSignature: state.homeBannerDismissedSignature,
      }),
    },
  ),
);
