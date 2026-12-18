import { useState } from "react";
import { RefreshCw, Sparkles, X } from "lucide-react";

interface UpdateToastProps {
  readonly visible: boolean;
  readonly onApply: () => Promise<void>;
  readonly onDismiss: () => void;
}

export function UpdateToast({
  visible,
  onApply,
  onDismiss,
}: UpdateToastProps) {
  const [isApplying, setIsApplying] = useState(false);

  if (!visible) {
    return null;
  }

  const handleConfirm = async () => {
    setIsApplying(true);
    try {
      await onApply();
    } finally {
      setIsApplying(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none absolute inset-x-3 z-30"
      style={{ bottom: "calc(82px + var(--sab))" }}
    >
      <div className="tanage-glass-chrome pointer-events-auto flex items-center gap-3 rounded-2xl border border-accent-lime/40 px-3.5 py-2.5 shadow-lg">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-lime/20 text-primary dark:text-accent-lime">
          <Sparkles className="h-4 w-4" aria-hidden="true" />
        </div>
        <button
          type="button"
          disabled={isApplying}
          onClick={() => void handleConfirm()}
          className="tanage-chrome min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-accent-lime"
        >
          <p className="text-xs font-semibold text-text-main">
            Tanage đã có bản cập nhật mới
          </p>
          <p className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-primary dark:text-accent-lime">
            <RefreshCw
              className={isApplying ? "h-3 w-3 animate-spin" : "h-3 w-3"}
              aria-hidden="true"
            />
            <span>
              {isApplying ? "Đang áp dụng phiên bản mới..." : "Chạm để áp dụng"}
            </span>
          </p>
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Để sau"
          className="tanage-chrome flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-text-muted hover:bg-surface-subtle hover:text-text-main"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
