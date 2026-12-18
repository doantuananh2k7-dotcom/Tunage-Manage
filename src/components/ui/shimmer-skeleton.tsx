import { cn } from "@/lib/cn";

export interface ShimmerSkeletonProps {
  readonly className?: string;
  readonly rows?: number;
}

export function ShimmerSkeleton({
  className,
  rows = 3,
}: ShimmerSkeletonProps) {
  return (
    <div
      aria-busy="true"
      aria-label="Đang nạp dữ liệu Tanage"
      className={cn("space-y-4 py-1", className)}
    >
      {/* Hero Emerald Shimmer Card */}
      <div className="tanage-glass-card tanage-skeleton-shimmer rounded-3xl p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="h-4 w-28 rounded-full bg-surface-subtle" />
          <div className="h-6 w-16 rounded-full bg-surface-subtle" />
        </div>
        <div className="mt-3.5 h-7 w-44 rounded-xl bg-surface-subtle" />
        <div className="mt-2 h-3.5 w-56 rounded-lg bg-surface-subtle" />
        <div className="mt-4 grid grid-cols-3 gap-2">
          <div className="h-14 rounded-2xl bg-surface-subtle" />
          <div className="h-14 rounded-2xl bg-surface-subtle" />
          <div className="h-14 rounded-2xl bg-surface-subtle" />
        </div>
      </div>

      {/* Horizontal pill strip skeleton */}
      <div className="flex items-center gap-2 overflow-hidden">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className="tanage-skeleton-shimmer h-10 w-20 shrink-0 rounded-2xl border border-border-glass bg-surface-glass"
          />
        ))}
      </div>

      {/* Stacked mobile action cards */}
      <div className="space-y-2.5">
        {Array.from({ length: rows }, (_, index) => (
          <div
            key={index}
            className="tanage-glass-card tanage-skeleton-shimmer flex items-center gap-3 rounded-3xl p-3.5"
          >
            <div className="h-11 w-11 shrink-0 rounded-2xl bg-surface-subtle" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-4 w-3/4 rounded-lg bg-surface-subtle" />
              <div className="h-3 w-1/2 rounded-lg bg-surface-subtle" />
            </div>
            <div className="h-7 w-14 shrink-0 rounded-full bg-surface-subtle" />
          </div>
        ))}
      </div>
    </div>
  );
}
