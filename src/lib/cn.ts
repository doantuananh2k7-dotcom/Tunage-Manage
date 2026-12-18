import { cva } from "class-variance-authority";
import { clsx } from "clsx";
import type { ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export const shellIconButtonVariants = cva(
  "tanage-chrome inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-2xl border transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-lime active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      tone: {
        glass:
          "border-border-glass bg-surface-glass text-text-main hover:bg-surface-subtle",
        primary:
          "border-primary/40 bg-primary text-primary-foreground hover:bg-primary/90",
        lime: "border-accent-lime/50 bg-accent-lime text-accent-lime-foreground hover:brightness-95",
        ghost:
          "border-transparent bg-transparent text-text-muted hover:bg-surface-subtle hover:text-text-main",
      },
    },
    defaultVariants: {
      tone: "glass",
    },
  },
);

export const connectivityPillVariants = cva(
  "tanage-chrome inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold tracking-tight transition-all duration-200",
  {
    variants: {
      status: {
        online:
          "border-border-glass bg-surface-subtle text-primary dark:text-accent-lime",
        degraded_liefi:
          "border-highlight-gold/45 bg-highlight-gold/15 text-text-main",
        offline:
          "border-alert-coral/50 bg-alert-coral/15 text-alert-coral",
      },
    },
    defaultVariants: {
      status: "online",
    },
  },
);

export const tabItemVariants = cva(
  "tanage-chrome relative flex min-h-[48px] min-w-[44px] flex-1 flex-col items-center justify-center gap-1 rounded-2xl px-1 py-1.5 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-lime active:scale-[0.97]",
  {
    variants: {
      active: {
        true: "text-primary dark:text-accent-lime font-semibold",
        false: "text-text-muted hover:text-text-main",
      },
    },
    defaultVariants: {
      active: false,
    },
  },
);
