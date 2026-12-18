import { CheckCircle2, PlusSquare, Share, Smartphone } from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";

interface IOSInstallDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSnooze: () => void;
}

const IOS_STEPS = [
  {
    step: "01",
    title: "Chạm biểu tượng Chia sẻ",
    description:
      "Nhấn nút Chia sẻ (ô vuông có mũi tên hướng lên) ở thanh công cụ dưới cùng của Safari.",
    Icon: Share,
  },
  {
    step: "02",
    title: 'Cuộn chọn "Thêm vào MH chính"',
    description:
      "Kéo danh sách thao tác xuống và chọn mục Thêm vào Màn hình chính (Add to Home Screen).",
    Icon: PlusSquare,
  },
  {
    step: "03",
    title: 'Bấm "Thêm" để hoàn tất',
    description:
      'Kiểm tra tên rút gọn "Tanage" rồi chạm Thêm ở góc trên phải để mở ứng dụng toàn màn hình.',
    Icon: CheckCircle2,
  },
] as const;

export function IOSInstallDrawer({
  open,
  onOpenChange,
  onSnooze,
}: IOSInstallDrawerProps) {
  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={
        <span className="inline-flex items-center gap-2">
          <Smartphone className="h-4 w-4 text-primary dark:text-accent-lime" />
          <span>Cài Tanage lên iPhone / iPad</span>
        </span>
      }
      description="3 bước mở toàn màn hình, ẩn thanh Safari & chạy ngoại tuyến"
      footer={
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              onSnooze();
              onOpenChange(false);
            }}
            className="tanage-chrome flex min-h-[44px] flex-1 items-center justify-center rounded-2xl border border-border-glass bg-surface-subtle px-4 text-xs font-semibold text-text-muted hover:text-text-main"
          >
            Nhắc lại sau 7 ngày
          </button>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="tanage-chrome flex min-h-[44px] flex-1 items-center justify-center rounded-2xl bg-accent-lime px-4 text-xs font-bold text-accent-lime-foreground"
          >
            Đã hiểu
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        {IOS_STEPS.map(({ step, title, description, Icon }) => (
          <div
            key={step}
            className="tanage-glass-card flex items-start gap-3.5 rounded-2xl p-3.5"
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-lime/15 text-primary dark:text-accent-lime">
              <Icon className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="tanage-tabular rounded-md bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                  BƯỚC {step}
                </span>
                <h3 className="text-xs font-semibold text-text-main">
                  {title}
                </h3>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-text-muted">
                {description}
              </p>
            </div>
          </div>
        ))}
      </div>
    </MobileBottomSheet>
  );
}
