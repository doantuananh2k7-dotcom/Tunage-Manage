import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  BookOpen,
  CalendarClock,
  CheckCheck,
  ChevronRight,
  GraduationCap,
  RotateCcw,
  SlidersHorizontal,
  Timer,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { NotificationSettingsPanel } from "@/features/push-ui/notification-settings-panel";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  useNotificationCenter,
  type NotificationCenterItem,
  type NotificationItemKind,
} from "@/push/use-notification-center";
import type { NotificationTargetLink } from "@/stores/notification-center-store";

export interface PushNotificationDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenIOSGuide: () => void;
  readonly onOpenSyncSettings?: () => void;
  readonly onNavigateTarget?: (target: NotificationTargetLink) => void;
}

type DrawerTab = "inbox" | "settings";
type InboxFilter = "all" | "unread";

function renderKindIcon(kind: NotificationItemKind) {
  switch (kind) {
    case "course":
      return <BookOpen className="h-4 w-4" aria-hidden="true" />;
    case "tutoring":
      return <GraduationCap className="h-4 w-4" aria-hidden="true" />;
    case "deadline":
      return <AlertTriangle className="h-4 w-4" aria-hidden="true" />;
    case "tuition":
      return <Wallet className="h-4 w-4" aria-hidden="true" />;
    case "absence":
      return <AlertTriangle className="h-4 w-4" aria-hidden="true" />;
    case "pomodoro":
      return <Timer className="h-4 w-4" aria-hidden="true" />;
    case "system":
      return <Bell className="h-4 w-4" aria-hidden="true" />;
    default:
      return <CalendarClock className="h-4 w-4" aria-hidden="true" />;
  }
}

function getToneIconClass(tone: NotificationCenterItem["tone"]): string {
  switch (tone) {
    case "coral":
      return "bg-alert-coral/15 text-alert-coral";
    case "gold":
      return "bg-highlight-gold/15 text-highlight-gold";
    case "lime":
      return "bg-accent-lime/20 text-primary dark:text-accent-lime";
    default:
      return "bg-surface-subtle text-primary dark:text-accent-lime";
  }
}

interface NotificationCardRowProps {
  readonly item: NotificationCenterItem;
  readonly onPress: (item: NotificationCenterItem) => void;
  readonly onDismiss: (id: string) => void;
}

function NotificationCardRow({
  item,
  onPress,
  onDismiss,
}: NotificationCardRowProps) {
  return (
    <div
      className={cn(
        "tanage-glass-card relative flex items-stretch gap-1 rounded-2xl transition-colors",
        !item.isRead && "border-accent-lime/45 bg-surface-solid",
      )}
    >
      <button
        type="button"
        onClick={() => onPress(item)}
        className="tanage-chrome flex min-w-0 flex-1 items-start gap-3 rounded-2xl p-3 text-left active:scale-[0.99]"
      >
        <span
          className={cn(
            "relative mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
            getToneIconClass(item.tone),
          )}
        >
          {renderKindIcon(item.kind)}
          {!item.isRead && (
            <span
              aria-label="Chưa đọc"
              className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-alert-coral ring-2 ring-surface-solid"
            />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "tanage-tabular font-mono text-[12px] font-bold",
                item.tone === "coral"
                  ? "text-alert-coral"
                  : item.tone === "gold"
                    ? "text-highlight-gold"
                    : "text-primary dark:text-accent-lime",
              )}
            >
              {item.timeLabel}
            </span>
            <span className="rounded-full bg-surface-subtle px-2 py-0.5 text-[10px] font-bold text-text-muted">
              {item.tag}
            </span>
          </div>
          <p className="mt-1 text-[14px] leading-snug font-bold text-text-main break-words">
            {item.title}
          </p>
          {item.subtitle && (
            <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-text-muted">
              {item.subtitle}
            </p>
          )}
        </div>

        {item.target && (
          <ChevronRight
            className="mt-3 h-4 w-4 shrink-0 text-text-muted/65"
            aria-hidden="true"
          />
        )}
      </button>

      <button
        type="button"
        onClick={() => {
          haptics.tick();
          onDismiss(item.id);
        }}
        aria-label={`Ẩn thông báo ${item.title}`}
        className="tanage-chrome flex w-9 shrink-0 items-center justify-center rounded-r-2xl text-text-muted/60 hover:text-text-main active:scale-90"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export function PushNotificationDrawer({
  open,
  onOpenChange,
  onOpenIOSGuide,
  onOpenSyncSettings,
  onNavigateTarget,
}: PushNotificationDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>("inbox");
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>("all");

  const {
    items,
    urgentItems,
    todayItems,
    activityItems,
    unreadCount,
    dismissedCount,
    hasHistory,
    markRead,
    markAllRead,
    dismissItem,
    restoreDismissed,
    clearHistory,
  } = useNotificationCenter(open);

  useEffect(() => {
    if (open) {
      setActiveTab("inbox");
      setInboxFilter("all");
    }
  }, [open]);

  const handlePressNotification = (item: NotificationCenterItem) => {
    haptics.tick();
    markRead(item.id);
    if (item.target && onNavigateTarget) {
      onOpenChange(false);
      onNavigateTarget(item.target);
    }
  };

  const filterList = (list: readonly NotificationCenterItem[]) =>
    inboxFilter === "unread" ? list.filter((i) => !i.isRead) : list;

  const visibleUrgent = filterList(urgentItems);
  const visibleToday = filterList(todayItems);
  const visibleActivity = filterList(activityItems);
  const visibleTotal =
    visibleUrgent.length + visibleToday.length + visibleActivity.length;

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Trung tâm thông báo"
      description={
        unreadCount > 0
          ? `${unreadCount} thông báo chưa đọc · Chạm vào mục để mở nhanh`
          : "Theo dõi lịch sắp tới, hạn nộp và cài đặt nhắc nhở"
      }
      contentClassName="space-y-4 pb-6"
    >
      {/* Top 2-Tab Switcher */}
      <SegmentedControl<DrawerTab>
        value={activeTab}
        onChange={setActiveTab}
        ariaLabel="Chuyển mục thông báo"
        options={[
          {
            value: "inbox",
            label: unreadCount > 0 ? `Thông báo (${unreadCount})` : "Thông báo",
          },
          { value: "settings", label: "Cài đặt nhắc" },
        ]}
      />

      {activeTab === "inbox" ? (
        <div className="space-y-4">
          {/* Quick Filter & Actions Bar */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setInboxFilter("all");
                }}
                className={cn(
                  "tanage-chrome min-h-[32px] rounded-full border px-3 text-[12px] font-bold transition-colors",
                  inboxFilter === "all"
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle text-text-muted",
                )}
              >
                Tất cả ({items.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setInboxFilter("unread");
                }}
                className={cn(
                  "tanage-chrome min-h-[32px] rounded-full border px-3 text-[12px] font-bold transition-colors",
                  inboxFilter === "unread"
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle text-text-muted",
                )}
              >
                Chưa đọc ({unreadCount})
              </button>
            </div>

            <div className="flex items-center gap-2">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.success();
                    markAllRead();
                  }}
                  className="tanage-chrome inline-flex items-center gap-1 text-[12px] font-bold text-primary dark:text-accent-lime"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  <span>Đọc hết</span>
                </button>
              )}
              {dismissedCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    restoreDismissed();
                  }}
                  aria-label="Hiện lại thông báo đã ẩn"
                  className="tanage-chrome inline-flex items-center gap-1 text-[12px] font-semibold text-text-muted hover:text-text-main"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Hiện lại</span>
                </button>
              )}
            </div>
          </div>

          {visibleTotal === 0 ? (
            <div className="tanage-glass-card space-y-3 rounded-3xl px-4 py-7 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-subtle text-primary dark:text-accent-lime">
                <Bell className="h-6 w-6" aria-hidden="true" />
              </div>
              <div>
                <p className="text-[14px] font-bold text-text-main">
                  {inboxFilter === "unread"
                    ? "Bạn đã xem hết mọi thông báo!"
                    : "Chưa có thông báo nào hôm nay"}
                </p>
                <p className="mt-1 text-[12px] leading-relaxed text-text-muted">
                  Lịch học, ca dạy sắp tới, deadline sắp hạn, học phí chờ thu và
                  cảnh báo chuyên cần sẽ tự động tổng hợp tại đây.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setActiveTab("settings");
                }}
                className="tanage-chrome inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-accent-lime px-4 text-[13px] font-bold text-accent-lime-foreground"
              >
                <SlidersHorizontal className="h-4 w-4" />
                <span>Thiết lập &amp; Thử chuông ngay</span>
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {visibleUrgent.length > 0 && (
                <section className="space-y-2">
                  <h3 className="px-1 text-[12px] font-bold tracking-wide text-alert-coral uppercase">
                    Cần chú ý ngay ({visibleUrgent.length})
                  </h3>
                  <div className="space-y-2">
                    {visibleUrgent.map((item) => (
                      <NotificationCardRow
                        key={item.id}
                        item={item}
                        onPress={handlePressNotification}
                        onDismiss={dismissItem}
                      />
                    ))}
                  </div>
                </section>
              )}

              {visibleToday.length > 0 && (
                <section className="space-y-2">
                  <h3 className="px-1 text-[12px] font-bold tracking-wide text-text-muted uppercase">
                    Lịch hôm nay &amp; sắp hạn ({visibleToday.length})
                  </h3>
                  <div className="space-y-2">
                    {visibleToday.map((item) => (
                      <NotificationCardRow
                        key={item.id}
                        item={item}
                        onPress={handlePressNotification}
                        onDismiss={dismissItem}
                      />
                    ))}
                  </div>
                </section>
              )}

              {visibleActivity.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between px-1">
                    <h3 className="text-[12px] font-bold tracking-wide text-text-muted uppercase">
                      Hoạt động gần đây ({visibleActivity.length})
                    </h3>
                    {hasHistory && (
                      <button
                        type="button"
                        onClick={() => {
                          haptics.tick();
                          clearHistory();
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-text-muted hover:text-alert-coral"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>Xóa lịch sử</span>
                      </button>
                    )}
                  </div>
                  <div className="space-y-2">
                    {visibleActivity.map((item) => (
                      <NotificationCardRow
                        key={item.id}
                        item={item}
                        onPress={handlePressNotification}
                        onDismiss={dismissItem}
                      />
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      ) : (
        <NotificationSettingsPanel
          active={open && activeTab === "settings"}
          onOpenIOSGuide={() => {
            onOpenChange(false);
            onOpenIOSGuide();
          }}
          onOpenSyncSettings={
            onOpenSyncSettings
              ? () => {
                  onOpenChange(false);
                  onOpenSyncSettings();
                }
              : undefined
          }
          onNavigate={
            onNavigateTarget
              ? (target) => {
                  onOpenChange(false);
                  onNavigateTarget(target);
                }
              : undefined
          }
        />
      )}
    </MobileBottomSheet>
  );
}
