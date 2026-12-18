import { useId } from "react";
import { m } from "motion/react";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { SPRING_MORPH } from "@/lib/motion-springs";

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly badge?: number;
}

export interface SegmentedControlProps<T extends string> {
  readonly options: readonly SegmentedOption<T>[];
  readonly value: T;
  readonly onChange: (next: T) => void;
  readonly ariaLabel: string;
  readonly className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  const layoutGroupId = useId();

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-base-ui-swipe-ignore=""
      className={cn(
        "tanage-chrome flex w-full items-center gap-1 rounded-2xl border border-border-glass bg-surface-subtle p-1",
        className,
      )}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => {
              if (!selected) {
                haptics.tick();
                onChange(opt.value);
              }
            }}
            className={cn(
              "relative flex min-h-[44px] min-w-0 flex-1 items-center justify-center gap-1 rounded-xl px-2 text-xs font-semibold transition-colors",
              selected
                ? "text-accent-lime-foreground"
                : "text-text-muted hover:text-text-main",
            )}
          >
            {selected && (
              <m.span
                layoutId={`seg-pill-${layoutGroupId}`}
                transition={SPRING_MORPH}
                className="absolute inset-0 rounded-xl bg-accent-lime shadow-sm"
              />
            )}
            <span className="relative z-10 min-w-0 truncate">{opt.label}</span>
            {opt.badge !== undefined && opt.badge > 0 && (
              <span
                className={cn(
                  "tanage-tabular relative z-10 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none",
                  selected
                    ? "bg-accent-lime-foreground/15 text-accent-lime-foreground"
                    : "bg-surface-solid text-text-muted",
                )}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
