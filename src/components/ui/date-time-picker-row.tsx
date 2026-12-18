import { Calendar, Clock3 } from "lucide-react";
import { cn } from "@/lib/cn";
import { addDaysToDateKey, getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";

export interface DateQuickChip {
  readonly label: string;
  readonly dateKey: string;
}

export interface DateTimePickerRowProps {
  readonly dateKey?: string;
  readonly onDateKeyChange?: (nextDateKey: string) => void;
  readonly dateLabel?: string;
  readonly dateQuickChips?: readonly DateQuickChip[];
  readonly timeHm?: string;
  readonly onTimeHmChange?: (nextTimeHm: string) => void;
  readonly timeLabel?: string;
  readonly endTimeHm?: string;
  readonly onEndTimeHmChange?: (nextEndTimeHm: string) => void;
  readonly endTimeLabel?: string;
  readonly timeQuickChips?: readonly string[];
  readonly className?: string;
}

export function buildDefaultDateChips(today = getTodayDateKeyVN()): readonly DateQuickChip[] {
  return [
    { label: "Hôm nay", dateKey: today },
    { label: "Ngày mai", dateKey: addDaysToDateKey(today, 1) },
    { label: "+3 ngày", dateKey: addDaysToDateKey(today, 3) },
    { label: "+7 ngày", dateKey: addDaysToDateKey(today, 7) },
  ];
}

export function DateTimePickerRow({
  dateKey,
  onDateKeyChange,
  dateLabel = "Ngày",
  dateQuickChips,
  timeHm,
  onTimeHmChange,
  timeLabel = "Giờ bắt đầu",
  endTimeHm,
  onEndTimeHmChange,
  endTimeLabel = "Giờ kết thúc",
  timeQuickChips,
  className,
}: DateTimePickerRowProps) {
  const showDate = dateKey !== undefined && onDateKeyChange !== undefined;
  const showTime = timeHm !== undefined && onTimeHmChange !== undefined;
  const showEndTime = endTimeHm !== undefined && onEndTimeHmChange !== undefined;

  return (
    <div className={cn("space-y-3", className)}>
      {showDate && (
        <div className="space-y-1.5">
          <label className="flex items-center gap-1.5 text-[13px] font-semibold text-text-main">
            <Calendar className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
            <span>{dateLabel}</span>
          </label>

          {dateQuickChips && dateQuickChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {dateQuickChips.map((chip) => {
                const active = dateKey === chip.dateKey;
                return (
                  <button
                    key={`${chip.label}-${chip.dateKey}`}
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      onDateKeyChange(chip.dateKey);
                    }}
                    className={cn(
                      "tanage-chrome min-h-[34px] rounded-xl border px-3 text-[12px] font-semibold transition-colors active:scale-95",
                      active
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-subtle text-text-main",
                    )}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>
          )}

          <input
            type="date"
            value={dateKey}
            onChange={(e) => {
              if (e.target.value) {
                onDateKeyChange(e.target.value);
              }
            }}
            className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3.5 text-base font-medium text-text-main focus:border-accent-lime focus:outline-none"
          />
        </div>
      )}

      {(showTime || showEndTime) && (
        <div className="space-y-1.5">
          <div
            className={cn(
              "grid gap-2.5",
              showTime && showEndTime ? "grid-cols-2" : "grid-cols-1",
            )}
          >
            {showTime && (
              <div className="min-w-0 space-y-1.5">
                <label className="flex items-center gap-1.5 text-[13px] font-semibold text-text-main">
                  <Clock3 className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
                  <span>{timeLabel}</span>
                </label>
                <input
                  type="time"
                  value={timeHm}
                  onChange={(e) => {
                    if (e.target.value) {
                      onTimeHmChange(e.target.value);
                    }
                  }}
                  className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3 text-base font-medium text-text-main focus:border-accent-lime focus:outline-none"
                />
              </div>
            )}

            {showEndTime && (
              <div className="min-w-0 space-y-1.5">
                <label className="flex items-center gap-1.5 text-[13px] font-semibold text-text-main">
                  <Clock3 className="h-3.5 w-3.5 text-text-muted" />
                  <span>{endTimeLabel}</span>
                </label>
                <input
                  type="time"
                  value={endTimeHm}
                  onChange={(e) => {
                    if (e.target.value) {
                      onEndTimeHmChange(e.target.value);
                    }
                  }}
                  className="tanage-tabular min-h-[46px] w-full rounded-2xl border border-border-glass bg-canvas px-3 text-base font-medium text-text-main focus:border-accent-lime focus:outline-none"
                />
              </div>
            )}
          </div>

          {showTime && timeQuickChips && timeQuickChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {timeQuickChips.map((hm) => {
                const active = timeHm === hm;
                return (
                  <button
                    key={hm}
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      onTimeHmChange(hm);
                    }}
                    className={cn(
                      "tanage-chrome tanage-tabular min-h-[34px] rounded-xl border px-2.5 font-mono text-[12px] font-semibold transition-colors active:scale-95",
                      active
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-subtle text-text-main",
                    )}
                  >
                    {hm}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
