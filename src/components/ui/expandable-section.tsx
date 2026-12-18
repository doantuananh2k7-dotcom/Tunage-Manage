import { useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

export interface ExpandableSectionProps {
  readonly label?: string;
  readonly summary?: string;
  readonly defaultOpen?: boolean;
  readonly children: ReactNode;
  readonly className?: string;
}

export function ExpandableSection({
  label = "Chi tiết thêm",
  summary,
  defaultOpen = false,
  children,
  className,
}: ExpandableSectionProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div
      className={cn(
        "rounded-2xl border border-border-glass bg-surface-subtle/50",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => {
          haptics.tick();
          setOpen((prev) => !prev);
        }}
        aria-expanded={open}
        className="tanage-chrome flex min-h-[46px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left"
      >
        <div className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-text-main">
            {label}
          </span>
          {!open && summary && (
            <span className="mt-0.5 block truncate text-[12px] text-text-muted">
              {summary}
            </span>
          )}
        </div>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-text-muted transition-transform duration-200",
            open && "rotate-180 text-primary dark:text-accent-lime",
          )}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div className="space-y-3 border-t border-border-glass/70 px-3.5 pt-3 pb-3.5">
          {children}
        </div>
      )}
    </div>
  );
}
