import { useCallback, useState } from "react";
import { Check, Copy, ExternalLink, X } from "lucide-react";

interface InAppBrowserBannerProps {
  readonly appName: string;
}

export function InAppBrowserBanner({ appName }: InAppBrowserBannerProps) {
  const [dismissed, setDismissed] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopyLink = useCallback(async () => {
    const currentUrl = window.location.href;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(currentUrl);
      } else {
        const helper = document.createElement("textarea");
        helper.value = currentUrl;
        helper.setAttribute("readonly", "true");
        helper.style.position = "fixed";
        helper.style.opacity = "0";
        document.body.appendChild(helper);
        helper.select();
        document.execCommand("copy");
        document.body.removeChild(helper);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_200);
    } catch {
      // Silently ignore clipboard restrictions inside locked WebViews
    }
  }, []);

  if (dismissed) {
    return null;
  }

  return (
    <aside
      role="status"
      aria-label="Hướng dẫn thoát trình duyệt nhúng"
      className="tanage-chrome mx-3 mt-2 rounded-2xl border border-highlight-gold/40 bg-surface-solid px-3.5 py-2.5 shadow-sm"
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-highlight-gold/15 text-highlight-gold">
          <ExternalLink className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-text-main">
            Đang mở trong {appName}
          </p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">
            Chạm menu góc phải chọn{" "}
            <strong className="font-semibold text-text-main">
              &ldquo;Mở bằng Safari / Trình duyệt Chrome&rdquo;
            </strong>{" "}
            để cài đặt Tanage chuẩn toàn màn hình.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyLink()}
              className="tanage-chrome inline-flex min-h-[36px] items-center gap-1.5 rounded-xl bg-accent-lime px-3 py-1.5 text-[11px] font-semibold text-accent-lime-foreground transition-transform active:scale-[0.97]"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Đã sao chép link</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Sao chép liên kết</span>
                </>
              )}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Đóng thông báo trình duyệt nhúng"
          className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-text-muted hover:bg-surface-subtle hover:text-text-main"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
