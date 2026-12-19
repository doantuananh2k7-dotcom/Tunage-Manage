import { useRef, useState } from "react";
import {
  AlertTriangle,
  BellRing,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  HardDrive,
  Sparkles,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { copyTextSafe } from "@/lib/safe-clipboard";
import { tanageQueryClient } from "@/queries/query-client";
import { tanageKeys } from "@/queries/query-keys";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { tutoringRepo } from "@/repositories/tutoring-repo";
import type {
  BriefingActionKind,
  ProactiveBriefingCard,
} from "./proactive-briefing";
import { maskSensitiveChatText } from "./privacy-mask";

/* ============================================================================
 * Tanage TA-Bot — 0ms Offline Proactive Briefing Panel
 * - Mode `"full"` (welcome screen): top 3 priority cards with 1-tap offline ops
 *   (guarded by Set ref-lock against double clicks) & 1-tap "Hỏi AI" prompts.
 * - Mode `"collapsed-bar"` (active chat): compact 1-line expandable banner;
 *   automatically collapses when virtual keyboard opens or textarea focuses.
 * ========================================================================== */

export interface ProactiveBriefingPanelProps {
  readonly cards: readonly ProactiveBriefingCard[];
  readonly mode: "full" | "collapsed-bar";
  readonly forceCollapsed?: boolean;
  readonly privacyMode?: boolean;
  readonly onAskAi: (prompt: string) => void;
  readonly onOpenSettingsSection: (section: "backup" | "sync") => void;
  readonly onMutated?: () => void;
}

export function ProactiveBriefingPanel({
  cards,
  mode,
  forceCollapsed = false,
  privacyMode = false,
  onAskAi,
  onOpenSettingsSection,
  onMutated,
}: ProactiveBriefingPanelProps) {
  const { openManualCopyFallback } = useShellPortal();
  const undoMutation = useUndoMutation();

  const [barExpanded, setBarExpanded] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Synchronous Set ref-lock prevents double execution on rapid mobile taps
  const busyLockRef = useRef<Set<string>>(new Set());

  if (cards.length === 0) return null;

  const isExpanded = mode === "full" || (barExpanded && !forceCollapsed);
  const visibleCards = mode === "full" ? cards.slice(0, 3) : cards.slice(0, 3);
  const urgentCount = cards.filter((c) => c.severity === "urgent").length;

  const executeAction = async (cardId: string, action: BriefingActionKind) => {
    const lockKey = `${cardId}:${action.type}`;
    if (busyLockRef.current.has(lockKey)) return;

    if (action.type === "ask_ai") {
      haptics.tick();
      setBarExpanded(false);
      onAskAi(action.prompt);
      return;
    }

    if (action.type === "open_settings_section") {
      haptics.tick();
      setBarExpanded(false);
      onOpenSettingsSection(action.section);
      return;
    }

    busyLockRef.current.add(lockKey);
    setBusyIds(new Set(busyLockRef.current));

    try {
      if (action.type === "copy_zalo_tuition") {
        haptics.tick();
        const copied = await copyTextSafe(action.reportText);
        if (copied) {
          toast.success("Đã chép báo cáo học phí chuẩn Zalo!", {
            duration: 2400,
          });
        } else {
          openManualCopyFallback(
            action.reportText,
            "Chép báo cáo học phí Zalo",
          );
        }
        return;
      }

      if (action.type === "complete_tutoring_session") {
        haptics.success();
        const res = await tutoringRepo.completeTutoringSession(
          action.sessionId,
        );
        if (res) {
          await tanageQueryClient.invalidateQueries({
            queryKey: tanageKeys.tutoring.all,
          });
          showOptimisticUndoToast(
            `Đã chốt ca dạy: ${res.data.tutoringClass.studentName}`,
            res.undoId,
            (id) => undoMutation.mutate(id),
          );
          onMutated?.();
        } else {
          toast.info("Ca dạy này đã được chốt trước đó.");
        }
        return;
      }

      if (action.type === "collect_tuition") {
        haptics.success();
        const res = await tutoringRepo.collectTuitionForClass(
          action.classId,
          action.monthKey,
        );
        if (res) {
          await tanageQueryClient.invalidateQueries({
            queryKey: tanageKeys.tutoring.all,
          });
          showOptimisticUndoToast(
            `Đã gạch nợ học phí: ${res.data.studentName}`,
            res.undoId,
            (id) => undoMutation.mutate(id),
          );
          onMutated?.();
        } else {
          toast.info("Lớp này không còn học phí chờ thu.");
        }
      }
    } finally {
      busyLockRef.current.delete(lockKey);
      setBusyIds(new Set(busyLockRef.current));
    }
  };

  const renderCardIcon = (card: ProactiveBriefingCard) => {
    switch (card.category) {
      case "tutoring_upcoming":
        return <BellRing className="h-3.5 w-3.5" aria-hidden="true" />;
      case "tutoring_tuition":
        return <Wallet className="h-3.5 w-3.5" aria-hidden="true" />;
      case "academics_urgent":
        return <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />;
      case "budget_data_safety":
        return <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />;
    }
  };

  const renderActionButton = (
    card: ProactiveBriefingCard,
    action: BriefingActionKind,
    variant: "primary" | "secondary",
  ) => {
    const lockKey = `${card.id}:${action.type}`;
    const isBusy = busyIds.has(lockKey);
    const Icon =
      action.type === "ask_ai"
        ? Sparkles
        : action.type === "copy_zalo_tuition"
          ? Copy
          : action.type === "complete_tutoring_session" ||
              action.type === "collect_tuition"
            ? Check
            : HardDrive;

    return (
      <button
        key={lockKey}
        type="button"
        disabled={isBusy}
        onClick={() => void executeAction(card.id, action)}
        className={cn(
          "tanage-chrome inline-flex min-h-[32px] items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11.5px] font-bold transition-transform active:scale-96 disabled:opacity-50",
          variant === "primary"
            ? "bg-accent-lime text-accent-lime-foreground"
            : "border border-border-glass bg-surface-solid text-text-main hover:bg-surface-subtle",
        )}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{isBusy ? "Đang xử lý..." : action.label}</span>
      </button>
    );
  };

  if (mode === "collapsed-bar") {
    const topCard = cards[0]!;
    return (
      <div className="shrink-0 border-b border-border-glass/80 bg-surface-subtle/70 px-3 py-1.5">
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            setBarExpanded((v) => !v);
          }}
          aria-expanded={isExpanded}
          className="tanage-chrome flex min-h-[32px] w-full items-center justify-between gap-2 text-left"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase",
                urgentCount > 0
                  ? "bg-alert-coral/15 text-alert-coral"
                  : "bg-highlight-gold/15 text-highlight-gold",
              )}
            >
              {urgentCount > 0 ? `${urgentCount} khẩn` : `${cards.length} tin`}
            </span>
            <span className="truncate text-[12px] font-semibold text-text-main">
              {maskSensitiveChatText(topCard.title, privacyMode)}
            </span>
          </div>
          {isExpanded ? (
            <ChevronUp className="h-4 w-4 shrink-0 text-text-muted" />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" />
          )}
        </button>

        {isExpanded && (
          <div className="mt-2 space-y-2 pb-1">
            {visibleCards.map((card) => (
              <div
                key={card.id}
                className="rounded-2xl border border-border-glass bg-surface-solid p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-extrabold",
                      card.severity === "urgent"
                        ? "bg-alert-coral/15 text-alert-coral"
                        : card.severity === "warning"
                          ? "bg-highlight-gold/15 text-highlight-gold"
                          : "bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime",
                    )}
                  >
                    {renderCardIcon(card)}
                    <span>{card.badge}</span>
                  </span>
                </div>
                <p className="mt-1 text-[12.5px] font-bold text-text-main">
                  {maskSensitiveChatText(card.title, privacyMode)}
                </p>
                <p className="mt-0.5 text-[11.5px] leading-snug text-text-muted">
                  {maskSensitiveChatText(card.detail, privacyMode)}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {renderActionButton(card, card.primaryAction, "primary")}
                  {card.secondaryAction &&
                    renderActionButton(card, card.secondaryAction, "secondary")}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      aria-label="Bản tin chủ động offline"
      className="space-y-2"
    >
      <div className="flex items-center justify-between px-0.5">
        <span className="text-[11px] font-extrabold tracking-wide text-text-muted uppercase">
          Bản tin chủ động · 0ms offline
        </span>
        <span className="rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-[10px] font-bold text-text-muted">
          {visibleCards.length}/{cards.length}
        </span>
      </div>

      <div className="space-y-2">
        {visibleCards.map((card) => (
          <article
            key={card.id}
            className={cn(
              "rounded-2xl border p-3 transition-colors",
              card.severity === "urgent"
                ? "border-alert-coral/35 bg-alert-coral/8"
                : card.severity === "warning"
                  ? "border-highlight-gold/40 bg-highlight-gold/8"
                  : "border-border-glass bg-surface-subtle/60",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-extrabold",
                  card.severity === "urgent"
                    ? "bg-alert-coral/18 text-alert-coral"
                    : card.severity === "warning"
                      ? "bg-highlight-gold/20 text-highlight-gold"
                      : "bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime",
                )}
              >
                {renderCardIcon(card)}
                <span>{card.badge}</span>
              </span>
            </div>

            <p className="mt-1.5 text-[13px] leading-snug font-bold text-text-main">
              {maskSensitiveChatText(card.title, privacyMode)}
            </p>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-text-muted">
              {maskSensitiveChatText(card.detail, privacyMode)}
            </p>

            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {renderActionButton(card, card.primaryAction, "primary")}
              {card.secondaryAction &&
                renderActionButton(card, card.secondaryAction, "secondary")}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
