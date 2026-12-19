import { create } from "zustand";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import type { DayOfWeek, PillarTabId, QuickCaptureMode } from "@/types/domain";

export interface QuickCaptureUIState {
  readonly open: boolean;
  readonly mode: QuickCaptureMode;
}

export type DeepLinkEntityKind =
  | "timeBlock"
  | "expense"
  | "course"
  | "deadline"
  | "tutoringClass"
  | "tutoringSession";

export interface PendingDeepLink {
  readonly nonce: number;
  readonly tab: "routine" | "schedule" | "academics" | "tutoring";
  readonly subTab?: string;
  readonly dateKey?: string;
  readonly dayOfWeek?: DayOfWeek;
  readonly entityKind: DeepLinkEntityKind;
  readonly entityId: string;
}

export type SettingsSectionId =
  | "profile"
  | "appearance"
  | "notifications"
  | "sync"
  | "backup"
  | "app";

export interface UIShellState {
  readonly activeSubTabs: Record<PillarTabId, string>;
  readonly selectedRoutineDateKey: string;
  readonly selectedTutoringClassId: string | null;
  readonly spotlightOpen: boolean;
  readonly spotlightQuery: string;
  readonly spotlightChip: string;
  readonly quickAddGridOpen: boolean;
  readonly quickCaptureState: QuickCaptureUIState;
  readonly pendingDeepLink: PendingDeepLink | null;
  readonly activeClassSheetId: string | null;
  readonly sheetSnapPoint: number | string | null;
  readonly settingsDrawerOpen: boolean;
  readonly settingsInitialSection: SettingsSectionId | null;
  readonly pushDrawerOpen: boolean;
  readonly iosGuideOpen: boolean;
  readonly chatSheetOpen: boolean;
  readonly createClassSignal: number;
  readonly draftResetNonce: number;
  readonly filterChips: Record<string, string>;

  readonly setSubTab: (pillar: PillarTabId, subTab: string) => void;
  readonly setSelectedRoutineDateKey: (dateKey: string) => void;
  readonly setSelectedTutoringClassId: (classId: string | null) => void;
  readonly setSpotlightOpen: (open: boolean) => void;
  readonly setSpotlightQuery: (query: string) => void;
  readonly setSpotlightChip: (chip: string) => void;
  readonly setQuickAddGridOpen: (open: boolean) => void;
  readonly openQuickCapture: (mode: QuickCaptureMode) => void;
  readonly setQuickCaptureOpen: (open: boolean) => void;
  readonly setQuickCaptureMode: (mode: QuickCaptureMode) => void;
  readonly triggerDeepLink: (link: Omit<PendingDeepLink, "nonce">) => void;
  readonly clearDeepLink: (nonce?: number) => void;
  readonly openClassSheet: (
    classId: string,
    snapPoint?: number | string | null,
  ) => void;
  readonly closeClassSheet: () => void;
  readonly setSheetSnapPoint: (snapPoint: number | string | null) => void;
  readonly setSettingsDrawerOpen: (
    open: boolean,
    initialSection?: SettingsSectionId | null,
  ) => void;
  readonly setPushDrawerOpen: (open: boolean) => void;
  readonly setIosGuideOpen: (open: boolean) => void;
  readonly setChatSheetOpen: (open: boolean) => void;
  readonly triggerCreateClassSignal: () => void;
  readonly setFilterChip: (scope: string, value: string) => void;
  readonly resetForAccountPurge: () => void;
}

/**
 * Zustand Store 1/3: Transient UI Shell & Navigation State ONLY.
 * Strictly zero domain lists and zero persistence.
 */
export const useUIShellStore = create<UIShellState>((set) => ({
  activeSubTabs: {
    routine: "overview",
    schedule: "day",
    academics: "schedule",
    codelab: "day",
    tutoring: "schedule",
  },
  selectedRoutineDateKey: getTodayDateKeyVN(),
  selectedTutoringClassId: null,
  spotlightOpen: false,
  spotlightQuery: "",
  spotlightChip: "all",
  quickAddGridOpen: false,
  quickCaptureState: {
    open: false,
    mode: "expense",
  },
  pendingDeepLink: null,
  activeClassSheetId: null,
  sheetSnapPoint: null,
  settingsDrawerOpen: false,
  settingsInitialSection: null,
  pushDrawerOpen: false,
  iosGuideOpen: false,
  chatSheetOpen: false,
  createClassSignal: 0,
  draftResetNonce: 0,
  filterChips: {},

  setSubTab: (pillar, subTab) =>
    set((state) => ({
      activeSubTabs: {
        ...state.activeSubTabs,
        [pillar]: subTab,
      },
    })),

  setSelectedRoutineDateKey: (dateKey) =>
    set({ selectedRoutineDateKey: dateKey }),

  setSelectedTutoringClassId: (classId) =>
    set({ selectedTutoringClassId: classId }),

  setSpotlightOpen: (open) =>
    set((state) => ({
      spotlightOpen: open,
      spotlightQuery: open ? state.spotlightQuery : "",
    })),

  setSpotlightQuery: (query) => set({ spotlightQuery: query }),

  setSpotlightChip: (chip) => set({ spotlightChip: chip }),

  setQuickAddGridOpen: (open) => set({ quickAddGridOpen: open }),

  openQuickCapture: (mode) =>
    set({
      quickAddGridOpen: false,
      quickCaptureState: { open: true, mode },
    }),

  setQuickCaptureOpen: (open) =>
    set((state) => ({
      quickCaptureState: { ...state.quickCaptureState, open },
    })),

  setQuickCaptureMode: (mode) =>
    set((state) => ({
      quickCaptureState: { ...state.quickCaptureState, mode },
    })),

  triggerDeepLink: (link) =>
    set((state) => ({
      pendingDeepLink: {
        ...link,
        nonce: (state.pendingDeepLink?.nonce ?? 0) + 1,
      },
      ...(link.dateKey ? { selectedRoutineDateKey: link.dateKey } : {}),
      ...(link.subTab
        ? {
            activeSubTabs: {
              ...state.activeSubTabs,
              [link.tab]: link.subTab,
            },
          }
        : {}),
    })),

  clearDeepLink: (nonce) =>
    set((state) => {
      if (nonce !== undefined && state.pendingDeepLink?.nonce !== nonce) {
        return state;
      }
      return { pendingDeepLink: null };
    }),

  openClassSheet: (classId, snapPoint = 0.72) =>
    set({
      activeClassSheetId: classId,
      sheetSnapPoint: snapPoint,
    }),

  closeClassSheet: () =>
    set({
      activeClassSheetId: null,
      sheetSnapPoint: null,
    }),

  setSheetSnapPoint: (snapPoint) => set({ sheetSnapPoint: snapPoint }),

  setSettingsDrawerOpen: (open, initialSection = null) =>
    set({
      settingsDrawerOpen: open,
      settingsInitialSection: open ? initialSection : null,
    }),

  setPushDrawerOpen: (open) => set({ pushDrawerOpen: open }),

  setIosGuideOpen: (open) => set({ iosGuideOpen: open }),

  setChatSheetOpen: (open) => set({ chatSheetOpen: open }),

  triggerCreateClassSignal: () =>
    set((state) => ({ createClassSignal: state.createClassSignal + 1 })),

  setFilterChip: (scope, value) =>
    set((state) => ({
      filterChips: {
        ...state.filterChips,
        [scope]: value,
      },
    })),

  resetForAccountPurge: () =>
    set((state) => ({
      activeSubTabs: {
        routine: "overview",
        schedule: "day",
        academics: "schedule",
        codelab: "day",
        tutoring: "schedule",
      },
      selectedRoutineDateKey: getTodayDateKeyVN(),
      selectedTutoringClassId: null,
      spotlightOpen: false,
      spotlightQuery: "",
      spotlightChip: "all",
      quickAddGridOpen: false,
      quickCaptureState: {
        open: false,
        mode: "expense",
      },
      pendingDeepLink: null,
      activeClassSheetId: null,
      sheetSnapPoint: null,
      settingsDrawerOpen: false,
      settingsInitialSection: null,
      pushDrawerOpen: false,
      iosGuideOpen: false,
      chatSheetOpen: false,
      createClassSignal: 0,
      draftResetNonce: state.draftResetNonce + 1,
      filterChips: {},
    })),
}));
