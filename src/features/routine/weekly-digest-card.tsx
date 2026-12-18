import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  ChevronRight,
  Clock3,
  GraduationCap,
  Loader2,
  Send,
  Sparkles,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import { useAuthSession } from "@/auth/session-coordinator";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { cn } from "@/lib/cn";
import { formatShortVnd, formatVnd } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  fetchServerExecutiveDigest,
  sendWeeklyDigestNow,
} from "@/push/push-manager-client";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { useUIShellStore } from "@/stores/ui-shell-store";

export function WeeklyDigestCard() {
  const authSession = useAuthSession();
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const setPushDrawerOpen = useUIShellStore((s) => s.setPushDrawerOpen);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [isSending, setIsSending] = useState(false);

  const canFetchServer =
    syncTransportMode === "hono_rpc" &&
    (authSession.status === "authenticated_live" ||
      authSession.status === "authenticated_offline_grace");

  const digestQuery = useQuery({
    queryKey: ["tanage", "brain", "digest", authSession.user?.id ?? "guest"],
    queryFn: fetchServerExecutiveDigest,
    enabled: canFetchServer && sheetOpen,
    staleTime: 60_000,
    retry: 1,
  });

  const handleSendNow = useCallback(async () => {
    haptics.threshold();
    setIsSending(true);
    try {
      const res = await sendWeeklyDigestNow();
      if (res.ok) {
        haptics.success();
        toast.success("Đã gửi tổng kết tuần về thông báo máy");
      } else {
        toast.error(res.message);
        if (res.statusCode === 400) {
          setSheetOpen(false);
          setPushDrawerOpen(true);
        }
      }
    } finally {
      setIsSending(false);
    }
  }, [setPushDrawerOpen]);

  if (!canFetchServer) {
    return null;
  }

  const digest = digestQuery.data;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          haptics.tick();
          setSheetOpen(true);
        }}
        className="tanage-glass-card tanage-chrome flex min-h-[52px] w-full items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left active:scale-[0.99]"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-highlight-gold/15 text-highlight-gold">
            <Sparkles className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-[14px] font-bold text-text-main">
              Xem tổng kết tuần
            </p>
            <p className="text-[12px] text-text-muted">
              Chi tiêu, tập trung, học phí và hạn nộp tuần này
            </p>
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
      </button>

      <MobileBottomSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        title="Tổng kết tuần"
        description={digest ? `Tuần ${digest.weekRangeLabel}` : "Số liệu tổng hợp tuần này"}
        contentClassName="space-y-4 pb-6"
      >
        {digestQuery.isLoading && !digest ? (
          <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-text-muted">
            <Loader2 className="h-4 w-4 animate-spin text-highlight-gold" />
            <span>Đang tải tổng kết...</span>
          </div>
        ) : !digest ? (
          <p className="py-6 text-center text-[13px] text-text-muted">
            Không thể tải tổng kết tuần khi đang ngoại tuyến.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-muted">
                  <Wallet className="h-3.5 w-3.5 text-highlight-gold" />
                  <span>Chi tiêu tuần</span>
                </div>
                <p className="tanage-tabular mt-1.5 font-mono text-[15px] font-extrabold text-text-main">
                  {formatVnd(digest.totalSpentWeek)}
                </p>
                <p className="tanage-tabular mt-0.5 text-[12px] text-text-muted">
                  Hôm nay còn{" "}
                  <span
                    className={cn(
                      "font-bold",
                      digest.budgetRemainingToday < 0
                        ? "text-alert-coral"
                        : "text-primary dark:text-accent-lime",
                    )}
                  >
                    {digest.budgetRemainingToday < 0 ? "-" : ""}
                    {formatShortVnd(Math.abs(digest.budgetRemainingToday))}
                  </span>
                </p>
              </div>

              <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-muted">
                  <Clock3 className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
                  <span>Tập trung</span>
                </div>
                <p className="tanage-tabular mt-1.5 font-mono text-[15px] font-extrabold text-text-main">
                  {digest.focusMinutesWeek} phút
                </p>
                <p className="mt-0.5 text-[12px] text-text-muted">
                  Tổng thời gian tuần này
                </p>
              </div>

              <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-muted">
                  <GraduationCap className="h-3.5 w-3.5 text-highlight-gold" />
                  <span>Học phí chờ thu</span>
                </div>
                <p className="tanage-tabular mt-1.5 font-mono text-[15px] font-extrabold text-highlight-gold">
                  {formatVnd(digest.pendingTuitionTotal)}
                </p>
                <p className="mt-0.5 text-[12px] text-text-muted">
                  {digest.dueTuitionClassesCount} lớp đang chờ thu
                </p>
              </div>

              <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-muted">
                  <AlertTriangle className="h-3.5 w-3.5 text-alert-coral" />
                  <span>Cần chú ý 48h</span>
                </div>
                <p className="tanage-tabular mt-1.5 font-mono text-[15px] font-extrabold text-text-main">
                  {digest.upcomingDeadlines48h} hạn · {digest.atRiskCourses.length} môn
                </p>
                <p className="mt-0.5 text-[12px] text-text-muted">
                  Hạn sắp tới &amp; nghỉ học
                </p>
              </div>
            </div>

            {digest.atRiskCourses.length > 0 && (
              <div className="rounded-2xl border border-alert-coral/35 bg-alert-coral/10 px-3.5 py-2.5 text-[13px] text-alert-coral">
                <span className="font-bold">Sát giới hạn nghỉ: </span>
                {digest.atRiskCourses
                  .slice(0, 3)
                  .map((c) => `${c.name} (${c.absentCount}/${c.maxAllowed})`)
                  .join(" · ")}
              </div>
            )}

            <button
              type="button"
              disabled={isSending}
              onClick={() => void handleSendNow()}
              className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-[14px] font-bold text-accent-lime-foreground disabled:opacity-50"
            >
              {isSending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              <span>Gửi thông báo tổng kết về máy</span>
            </button>
          </>
        )}
      </MobileBottomSheet>
    </>
  );
}
