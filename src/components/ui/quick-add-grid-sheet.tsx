import { CalendarDays, GraduationCap, Users, Wallet } from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { haptics } from "@/lib/haptics";
import type { QuickCaptureMode } from "@/types/domain";

export interface QuickAddGridSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectMode: (mode: QuickCaptureMode) => void;
}

const GRID_ITEMS: readonly {
  readonly mode: QuickCaptureMode;
  readonly title: string;
  readonly subtitle: string;
  readonly icon: typeof Wallet;
  readonly accentClass: string;
}[] = [
  {
    mode: "expense",
    title: "Chi tiêu",
    subtitle: "Ghi nhanh khoản chi",
    icon: Wallet,
    accentClass: "bg-accent-lime/20 text-primary dark:text-accent-lime",
  },
  {
    mode: "schedule",
    title: "Lịch trình",
    subtitle: "Thêm khung giờ mới",
    icon: CalendarDays,
    accentClass: "bg-primary/15 text-primary dark:bg-primary/40 dark:text-primary-foreground",
  },
  {
    mode: "academic",
    title: "Học vụ",
    subtitle: "Deadline hoặc lịch thi",
    icon: GraduationCap,
    accentClass: "bg-highlight-gold/20 text-highlight-gold",
  },
  {
    mode: "tutoring",
    title: "Ca dạy",
    subtitle: "Xếp buổi dạy thêm",
    icon: Users,
    accentClass: "bg-alert-coral/15 text-alert-coral",
  },
] as const;

export function QuickAddGridSheet({
  open,
  onOpenChange,
  onSelectMode,
}: QuickAddGridSheetProps) {
  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Thêm mới"
      description="Chọn mục bạn muốn điền ngay"
    >
      <div className="grid grid-cols-2 gap-3 pb-2">
        {GRID_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.mode}
              type="button"
              onClick={() => {
                haptics.tick();
                onOpenChange(false);
                onSelectMode(item.mode);
              }}
              className="tanage-chrome tanage-glass-card flex min-h-[108px] flex-col items-start justify-between rounded-3xl p-4 text-left transition-transform active:scale-97"
            >
              <span
                className={`flex h-11 w-11 items-center justify-center rounded-2xl ${item.accentClass}`}
              >
                <Icon className="h-5 w-5" aria-hidden="true" />
              </span>
              <div className="mt-3">
                <p className="text-[15px] font-bold text-text-main">
                  {item.title}
                </p>
                <p className="mt-0.5 text-[12px] text-text-muted">
                  {item.subtitle}
                </p>
              </div>
            </button>
          );
        })}
      </div>
    </MobileBottomSheet>
  );
}
