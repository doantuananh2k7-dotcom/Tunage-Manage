import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import type { ReactNode, RefObject } from "react";

export interface ManualCopyPayload {
  readonly title: string;
  readonly text: string;
}

export interface ShellPortalContextValue {
  readonly portalContainer: RefObject<HTMLDivElement | null>;
  readonly isOverlayOpen: boolean;
  readonly activeOverlayCount: number;
  readonly isKeyboardOpen: boolean;
  readonly registerOverlay: (id: string) => void;
  readonly unregisterOverlay: (id: string) => void;
  readonly manualCopyPayload: ManualCopyPayload | null;
  readonly openManualCopyFallback: (text: string, title?: string) => void;
  readonly closeManualCopyFallback: () => void;
}

const ShellPortalContext = createContext<ShellPortalContextValue | null>(null);

interface ShellPortalProviderProps {
  readonly portalContainer: RefObject<HTMLDivElement | null>;
  readonly isKeyboardOpen: boolean;
  readonly externalOverlayOpen?: boolean;
  readonly children: ReactNode;
}

export function ShellPortalProvider({
  portalContainer,
  isKeyboardOpen,
  externalOverlayOpen = false,
  children,
}: ShellPortalProviderProps) {
  const [overlayIds, setOverlayIds] = useState<readonly string[]>([]);
  const [manualCopyPayload, setManualCopyPayload] =
    useState<ManualCopyPayload | null>(null);

  const registerOverlay = useCallback((id: string) => {
    setOverlayIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, []);

  const unregisterOverlay = useCallback((id: string) => {
    setOverlayIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : prev,
    );
  }, []);

  const openManualCopyFallback = useCallback(
    (text: string, title = "Sao chép thủ công") => {
      setManualCopyPayload({ text, title });
    },
    [],
  );

  const closeManualCopyFallback = useCallback(() => {
    setManualCopyPayload(null);
  }, []);

  const activeOverlayCount =
    overlayIds.length + (externalOverlayOpen ? 1 : 0);

  const value = useMemo<ShellPortalContextValue>(
    () => ({
      portalContainer,
      isOverlayOpen: activeOverlayCount > 0,
      activeOverlayCount,
      isKeyboardOpen,
      registerOverlay,
      unregisterOverlay,
      manualCopyPayload,
      openManualCopyFallback,
      closeManualCopyFallback,
    }),
    [
      portalContainer,
      activeOverlayCount,
      isKeyboardOpen,
      registerOverlay,
      unregisterOverlay,
      manualCopyPayload,
      openManualCopyFallback,
      closeManualCopyFallback,
    ],
  );

  return (
    <ShellPortalContext.Provider value={value}>
      {children}
    </ShellPortalContext.Provider>
  );
}

export function useShellPortal(): ShellPortalContextValue {
  const ctx = useContext(ShellPortalContext);
  if (!ctx) {
    throw new Error("useShellPortal must be used inside ShellPortalProvider");
  }
  return ctx;
}
