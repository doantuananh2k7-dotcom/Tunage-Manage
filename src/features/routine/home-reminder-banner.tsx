import {
  AlertTriangle,
  BellRing,
  BookOpen,
  CalendarClock,
  ChevronRight,
  GraduationCap,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  useNotificationCenter,
  type NotificationCenterItem,
} from "@/push/use-notification-center";
import {
  useNotificationCenterStore,
  type NotificationTargetLink,
} from "@/stores/notification-center-store";
import { useUIShellStore } from "@/stores/ui-shell-store";

export interface HomeReminderBannerProps {
  readonly onNavigateTarget?: (target: NotificationTargetLink) => void;
}

function renderBannerIcon(kind: NotificationCenterItem["kind"]) {
  switch (kind) {
    case "course":
      return <BookOpen className="h-4 w-4" aria-hidden="true" />;
    case "tutoring":
      return <GraduationCap className="h-4 w-4" aria-hidden="true" />;
    case "deadline":
      return <AlertTriangle className="h-4 w-4" aria-hidden="true" />;
    default:
      return <CalendarClock className="h-4 w-4" aria-hidden="true" />;
  }
}

/**
 * Compact smart reminder banner on the Home (Routine) screen.
 * Appears ONLY when there is an event starting within 60 minutes (or currently live)
 * or an overdue / due-today deadline. Dismissible cleanly per-day/signature.
 */
export function HomeReminderBanner({
  onNavigateTarget,
}: HomeReminderBannerProps) {
  const today = getTodayDateKeyVN();
  const { urgentBannerItems, markRead } = useNotificationCenter();
  const setPushDrawerOpen = useUIShellStore((s) => s.setPushDrawerOpen);

  const dismissedDateKey = useNotificationCenterStore(
    (s) => s.homeBannerDismissedDateKey,
  );
  const dismissedSignature = useNotificationCenterStore(
    (s) => s.homeBannerDismissedSignature,
  );
  const dismissHomeBanner = useNotificationCenterStore(
    (s) => s.dismissHomeBanner,
  );

  if (urgentBannerItems.length === 0) {
    return null;
  }

  const signature = urgentBannerItems.map((item) => item.id).join("|");
  if (dismissedDateKey === today && dismissedSignature === signature) {
    return null;
  }

  const primary = urgentBannerItems[0]!;
  const extraCount = urgentBannerItems.length - 1;
  const isCritical = primary.tone === "coral";

  return (
    <section
      aria-label="Thông báo cần chú ý trên màn hình chính"
      className={cn(
        "rounded-3xl border p-3.5 transition-colors",
        isCritical
          ? "border-alert-coral/45 bg-alert-coral/10"
          : "border-accent-lime/45 bg-accent-lime/10",
      )}
    >
      {/* Top Bar */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg",
              isCritical
                ? "bg-alert-coral text-white"
                : "bg-accent-lime text-accent-lime-foreground",
            )}
          >
            <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          <span
            className={cn(
              "truncate text-[12px] font-extrabold tracking-tight",
              isCritical
                ? "text-alert-coral"
                : "text-primary dark:text-accent-lime",
            )}
          >
            {isCritical ? "Hạn cần xử lý ngay" : "Sắp diễn ra trong 60 phút"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setPushDrawerOpen(true);
            }}
            className="tanage-chrome rounded-lg px-2 py-1 text-[11px] font-bold text-text-main hover:bg-surface-solid/60"
          >
            Xem tất cả
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              dismissHomeBanner(today, signature);
            }}
            aria-label="Ẩn nhắc nhở này"
            className="tanage-chrome flex h-7 w-7 items-center justify-center rounded-lg text-text-muted hover:bg-surface-solid/60 hover:text-text-main"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Primary Urgent Item -> 1-tap Deep Link */}
      <button
        type="button"
        onClick={() => {
          haptics.tick();
          markRead(primary.id);
          if (primary.target && onNavigateTarget) {
            onNavigateTarget(primary.target);
          } else {
            setPushDrawerOpen(true);
          }
        }}
        className="tanage-chrome mt-2.5 flex w-full items-center gap-3 rounded-2xl bg-surface-solid/90 p-2.5 text-left shadow-xs active:scale-[0.99]"
      >
        <span
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
            isCritical
              ? "bg-alert-coral/15 text-alert-coral"
              : "bg-accent-lime/20 text-primary dark:text-accent-lime",
          )}
        >
          {renderBannerIcon(primary.kind)}
        </span>
        <div className="min-w-0 flex-1">
          <p
            className={cn(
              "tanage-tabular truncate font-mono text-[11px] font-bold",
              isCritical
                ? "text-alert-coral"
                : "text-primary dark:text-accent-lime",
            )}
          >
            {primary.timeLabel}
          </p>
          <p className="truncate text-[14px] font-bold text-text-main">
            {primary.title}
          </p>
          {primary.subtitle && (
            <p className="truncate text-[12px] text-text-muted">
              {primary.subtitle}
            </p>
          )}
        </div>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-text-muted"
          aria-hidden="true"
        />
      </button>

      {extraCount > 0 && (
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            setPushDrawerOpen(true);
          }}
          className="tanage-chrome mt-2 flex w-full items-center justify-between px-1 text-[12px] font-semibold text-text-muted hover:text-text-main"
        >
          <span>
            + {extraCount} thông báo cần chú ý khác
          </span>
          <span className="font-bold text-primary dark:text-accent-lime">
            Mở Chuông →
          </span>
        </button>
      )}
    </section>
  );
}
