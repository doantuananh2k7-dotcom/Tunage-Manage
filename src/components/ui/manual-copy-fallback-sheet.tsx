import { useEffect, useRef } from "react";
import { Copy } from "lucide-react";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";

export function ManualCopyFallbackSheet() {
  const { manualCopyPayload, closeManualCopyFallback } = useShellPortal();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const open = manualCopyPayload !== null;

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      const node = textareaRef.current;
      if (node) {
        node.focus({ preventScroll: true });
        node.select();
        node.setSelectionRange(0, node.value.length);
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [open, manualCopyPayload?.text]);

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) closeManualCopyFallback();
      }}
      title={manualCopyPayload?.title ?? "Sao chép thủ công"}
      description="Trình duyệt đang chặn chép tự động qua mạng LAN — nhấn giữ vùng văn bản bên dưới để chép."
    >
      <div className="space-y-3">
        <textarea
          ref={textareaRef}
          readOnly
          rows={6}
          value={manualCopyPayload?.text ?? ""}
          onFocus={(e) => {
            e.currentTarget.select();
            e.currentTarget.setSelectionRange(0, e.currentTarget.value.length);
          }}
          className="tanage-selectable w-full rounded-2xl border border-accent-lime/50 bg-canvas p-3 font-mono text-base leading-relaxed text-text-main focus:outline-none"
        />
        <button
          type="button"
          onClick={() => {
            const node = textareaRef.current;
            if (node) {
              node.focus({ preventScroll: true });
              node.select();
              node.setSelectionRange(0, node.value.length);
            }
          }}
          className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-bold text-accent-lime-foreground"
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
          <span>Chọn toàn bộ văn bản</span>
        </button>
      </div>
    </MobileBottomSheet>
  );
}
