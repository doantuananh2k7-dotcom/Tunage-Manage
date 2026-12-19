import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent } from "react";
import { Drawer } from "vaul";
import {
  Activity,
  AlertTriangle,
  Check,
  ClipboardPaste,
  Eye,
  EyeOff,
  ImagePlus,
  Loader2,
  Lock,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import type {
  ChatMood,
  ChatProviderPingResult,
  ChatStatusResponse,
  PillarTabId,
} from "../../../shared/contracts";
import { CHAT_HISTORY_MAX_MESSAGES } from "../../../shared/contracts";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import { grantFilePickerGrace } from "@/auth/appLock";
import { sessionCoordinator } from "@/auth/session-coordinator";
import { useOptionalAppLock } from "@/features/auth-ui/AppLockGuard";
import { useKeyboardSheet } from "@/hooks/use-keyboard-sheet";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { createSafeId } from "@/lib/safe-id";
import { useSyncTelemetry } from "@/queries/use-sync-telemetry";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import type { SettingsSectionId } from "@/stores/ui-shell-store";
import { buildProposalDraftsWithDedupe } from "./action-dedupe";
import type { DedupeReferenceData } from "./action-dedupe";
import { BotMascot } from "./BotMascot";
import {
  fetchChatStatus,
  pingChatProviders,
  sendChatTurn,
} from "./chat-api";
import { ChatActionPreviewCard } from "./ChatActionPreviewCard";
import {
  applyOfflineFastPathTurn,
  cancelPendingExitOrReset,
  confirmPendingExitOrReset,
  countUnsavedProposalDrafts,
  createInitialChatSessionState,
  markSelectedDraftsSavedInMessages,
  removeDraftFromMessages,
  requestSessionExitOrReset,
  toggleDraftSelectionInMessages,
  updateDraftActionInMessages,
} from "./chat-session-controller";
import type { ChatSessionMessage } from "./chat-session-controller";
import { handoffFromChatToGlobalSheet } from "./chat-sheet-coordinator";
import { getSuggestionChipsForTab } from "./chat-suggestions";
import { commitChatProposalsBatch } from "./commit-proposals";
import { compressImageForChat } from "./image-compress";
import type { CompressedChatImage } from "./image-compress";
import {
  parseOfflineFastPath,
  shouldUseMinimalImageContext,
} from "./offline-fast-path";
import { maskSensitiveChatText } from "./privacy-mask";
import { buildProactiveBriefingCards } from "./proactive-briefing";
import { ProactiveBriefingPanel } from "./ProactiveBriefingPanel";
import {
  buildChatSsotContextFromSnapshot,
  loadLiveChatDataSnapshot,
} from "./ssot-context";
import type { LiveChatDataSnapshot } from "./ssot-context";

/* ============================================================================
 * Tanage TA-Bot — Multimodal AI Assistant Bottom Sheet (`TAChatSheet`)
 *
 * Production Stack:
 * - Vaul `<Drawer.Root repositionInputs={false} dismissible={!hasUnsaved}>`
 * - `useKeyboardSheet(open, { maxHeightPct: 92, fullHeightWhenKeyboardOpen: true })`
 * - Ephemeral per-session conversation + `alertdialog` unsaved-draft guard
 * - 160ms anti-Vaul-deadlock coordinator for switching to global sheets
 * - 3D Porcelain Robot `BotMascot` with 5 reactive moods
 * - 0ms Offline Proactive Briefing (full welcome vs 1-line collapsed-bar)
 * - Multimodal input: Text + iOS-safe Compressed Image + Clipboard Paste +
 *   AppLockGuard 90s File Picker Grace + 0ms Offline Fast-Path + AbortController Stop
 * - Human-in-the-Loop Editable Action Preview Cards + Dedupe + 1-Tap Batch Save + Undo
 * ========================================================================== */

export interface TAChatSheetProps {
  readonly open: boolean;
  readonly activeTab: PillarTabId;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenSettingsSection: (section: SettingsSectionId) => void;
}

const EMPTY_DEDUPE_REF: DedupeReferenceData = {
  timeBlocks: [],
  expenses: [],
  tutoringSessions: [],
  deadlines: [],
  snippets: [],
};

const PING_CODE_STYLE: Readonly<
  Record<
    ChatProviderPingResult["status"],
    { readonly label: string; readonly className: string }
  >
> = {
  OK: {
    label: "OK",
    className: "bg-accent-lime/20 text-primary dark:text-accent-lime",
  },
  INVALID_KEY_401: {
    label: "Sai API Key (401)",
    className: "bg-alert-coral/15 text-alert-coral",
  },
  RATE_LIMITED_429: {
    label: "Quá tải hạn mức (429)",
    className: "bg-highlight-gold/20 text-highlight-gold",
  },
  TIMEOUT: {
    label: "Hết thời gian",
    className: "bg-highlight-gold/20 text-highlight-gold",
  },
  UPSTREAM_5XX: {
    label: "Lỗi máy chủ AI (5xx)",
    className: "bg-alert-coral/15 text-alert-coral",
  },
  NETWORK_ERROR: {
    label: "Lỗi mạng",
    className: "bg-alert-coral/15 text-alert-coral",
  },
};

export function TAChatSheet({
  open,
  activeTab,
  onOpenChange,
  onOpenSettingsSection,
}: TAChatSheetProps) {
  const overlayId = useId();
  const { registerOverlay, unregisterOverlay } = useShellPortal();
  const appLock = useOptionalAppLock();
  const syncTelemetry = useSyncTelemetry();
  const undoMutation = useUndoMutation();

  const privacyMode = useDeviceSettingsStore((s) => s.privacyMode);
  const setPrivacyMode = useDeviceSettingsStore((s) => s.setPrivacyMode);

  const { sheetStyle, isKeyboardOpen, forceSync, onAnimationEnd } =
    useKeyboardSheet(open, {
      maxHeightPct: 92,
      fullHeightWhenKeyboardOpen: true,
    });

  // Ephemeral per-session state
  const [sessionState, setSessionState] = useState(
    createInitialChatSessionState,
  );
  const [inputText, setInputText] = useState("");
  const [attachedImage, setAttachedImage] =
    useState<CompressedChatImage | null>(null);
  const [isCompressingImage, setIsCompressingImage] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [pasteHint, setPasteHint] = useState<string | null>(null);

  const [sending, setSending] = useState(false);
  const [savingMessageId, setSavingMessageId] = useState<string | null>(null);
  const [baseMood, setBaseMood] = useState<ChatMood>("idle");

  // Live SSOT data snapshot + static backend status + optional diagnostic ping panel
  const [snapshot, setSnapshot] = useState<LiveChatDataSnapshot | null>(null);
  const [backendStatus, setBackendStatus] = useState<ChatStatusResponse | null>(
    null,
  );
  const [pingOpen, setPingOpen] = useState(false);
  const [pingLoading, setPingLoading] = useState(false);
  const [pingResults, setPingResults] = useState<
    readonly ChatProviderPingResult[] | null
  >(null);
  const [pingError, setPingError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const messages = sessionState.messages;
  const unsavedCount = useMemo(
    () => countUnsavedProposalDrafts(messages),
    [messages],
  );
  const hasUnsaved = unsavedCount > 0;

  // Register overlay with Tanage ShellPortal so background scales & drops GPU blur cleanly
  useEffect(() => {
    if (open) {
      registerOverlay(overlayId);
      return () => {
        unregisterOverlay(overlayId);
      };
    }
    unregisterOverlay(overlayId);
    return undefined;
  }, [open, overlayId, registerOverlay, unregisterOverlay]);

  const refreshLiveSnapshot = useCallback(async () => {
    try {
      const data = await loadLiveChatDataSnapshot(new Date());
      setSnapshot(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  // Refresh SSOT snapshot + static GET /api/chat status whenever sheet opens
  useEffect(() => {
    if (!open) return undefined;
    const ctrl = new AbortController();
    void refreshLiveSnapshot();
    void fetchChatStatus(ctrl.signal).then((res) => {
      if (res.ok) {
        setBackendStatus(res.data);
      }
    });
    return () => {
      ctrl.abort();
    };
  }, [open, refreshLiveSnapshot]);

  // Cancel any in-flight request if sheet closes cleanly
  useEffect(() => {
    if (!open && abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setSending(false);
    }
  }, [open]);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    if (!open) return;
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, sending, open]);

  // Build SSOT context & dedupe reference data
  const ssotContext = useMemo(() => {
    if (!snapshot) return null;
    return buildChatSsotContextFromSnapshot(snapshot, activeTab, {
      minimalMode: false,
    });
  }, [activeTab, snapshot]);

  const dedupeRef = useMemo<DedupeReferenceData>(() => {
    if (!snapshot) return EMPTY_DEDUPE_REF;
    return {
      timeBlocks: snapshot.timeBlocks,
      expenses: snapshot.expenses,
      tutoringSessions: snapshot.tutoringSessions,
      deadlines: snapshot.deadlines,
      snippets: snapshot.snippets,
    };
  }, [snapshot]);

  // 0ms Offline Proactive Briefing cards
  const briefingCards = useMemo(() => {
    if (!snapshot) return [];
    return buildProactiveBriefingCards({
      snapshot,
      pendingSyncCount: syncTelemetry.totalQueuedCount,
      quarantinedSyncCount: syncTelemetry.quarantinedCount,
    });
  }, [snapshot, syncTelemetry.quarantinedCount, syncTelemetry.totalQueuedCount]);

  // 0ms Offline Fast-Path live detection on inputText
  const fastPathPreviewActions = useMemo(() => {
    if (!ssotContext || inputText.trim().length < 3) return [];
    return parseOfflineFastPath(inputText, ssotContext);
  }, [inputText, ssotContext]);

  const useMinimalForCurrentImage = useMemo(
    () => shouldUseMinimalImageContext(inputText, Boolean(attachedImage)),
    [attachedImage, inputText],
  );

  // Derived active mascot mood
  const effectiveMood: ChatMood = useMemo(() => {
    if (sending) return "thinking";
    if (inputFocused || attachedImage !== null) return "listening";
    if (baseMood !== "idle") return baseMood;
    if (
      messages.length === 0 &&
      briefingCards.some((c) => c.severity === "urgent")
    ) {
      return "alert";
    }
    return "idle";
  }, [
    attachedImage,
    baseMood,
    briefingCards,
    inputFocused,
    messages.length,
    sending,
  ]);

  // Guarded close / new-chat handlers
  const handleAttemptClose = useCallback(() => {
    dismissVirtualKeyboard();
    setSessionState((prev) => {
      const outcome = requestSessionExitOrReset(prev, "close");
      if (outcome.allowedImmediately) {
        onOpenChange(false);
      } else {
        haptics.warning();
      }
      return outcome.nextState;
    });
  }, [onOpenChange]);

  const handleDrawerOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        onOpenChange(true);
        return;
      }
      handleAttemptClose();
    },
    [handleAttemptClose, onOpenChange],
  );

  useOverlayBackBridge(open, handleAttemptClose, false);

  const handleAttemptNewChat = useCallback(() => {
    haptics.tick();
    setSessionState((prev) => {
      const outcome = requestSessionExitOrReset(prev, "new_chat");
      if (outcome.allowedImmediately) {
        setInputText("");
        setAttachedImage(null);
        setBaseMood("idle");
      } else {
        haptics.warning();
      }
      return outcome.nextState;
    });
  }, []);

  const handleConfirmPendingIntent = useCallback(() => {
    haptics.tick();
    setSessionState((prev) => {
      const { nextState, confirmedIntent } = confirmPendingExitOrReset(prev);
      if (confirmedIntent === "close") {
        onOpenChange(false);
      } else if (confirmedIntent === "new_chat") {
        setInputText("");
        setAttachedImage(null);
        setBaseMood("idle");
      }
      return nextState;
    });
  }, [onOpenChange]);

  const handleCancelPendingIntent = useCallback(() => {
    haptics.tick();
    setSessionState((prev) => cancelPendingExitOrReset(prev));
  }, []);

  // Anti-Vaul-Deadlock handoff to Settings or Cloud Login
  const handleSwitchToSettingsSection = useCallback(
    (section: SettingsSectionId) => {
      dismissVirtualKeyboard();
      handoffFromChatToGlobalSheet(
        () => onOpenChange(false),
        () => onOpenSettingsSection(section),
      );
    },
    [onOpenChange, onOpenSettingsSection],
  );

  const handleSwitchToCloudLogin = useCallback(() => {
    dismissVirtualKeyboard();
    handoffFromChatToGlobalSheet(
      () => onOpenChange(false),
      () => sessionCoordinator.setReauthSheetOpen(true),
    );
  }, [onOpenChange]);

  // Image handling with iOS-safe compression + 90s AppLockGuard File Picker Grace
  const handleProcessImageFile = useCallback(async (file: File) => {
    setIsCompressingImage(true);
    setPasteHint(null);
    try {
      const compressed = await compressImageForChat(file);
      setAttachedImage(compressed);
      haptics.tick();
    } catch (err) {
      haptics.warning();
      toast.error(
        err instanceof Error ? err.message : "Không thể nén hình ảnh này.",
        { duration: 3200 },
      );
    } finally {
      setIsCompressingImage(false);
    }
  }, []);

  const handleOpenPhotoPicker = useCallback(() => {
    haptics.tick();
    // Grant 90s grace to AppLockGuard BEFORE launching native iOS/Android photo picker
    if (appLock) {
      appLock.grantFilePickerGrace(90_000);
    } else {
      grantFilePickerGrace(Date.now(), 90_000);
    }
    fileInputRef.current?.click();
  }, [appLock]);

  const handleFileInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) {
        void handleProcessImageFile(file);
      }
    },
    [handleProcessImageFile],
  );

  const handleTextareaPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            void handleProcessImageFile(blob);
            return;
          }
        }
      }
    },
    [handleProcessImageFile],
  );

  const handleOneTapPasteButton = useCallback(async () => {
    haptics.tick();
    setPasteHint(null);
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.read === "function"
      ) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            const file = new File([blob], "clipboard-image.png", {
              type: imgType,
            });
            await handleProcessImageFile(file);
            return;
          }
          if (item.types.includes("text/plain")) {
            const blob = await item.getType("text/plain");
            const text = await blob.text();
            if (text.trim().length > 0) {
              setInputText((prev) =>
                prev.trim().length > 0 ? `${prev}\n${text}` : text,
              );
              textareaRef.current?.focus();
              return;
            }
          }
        }
      }

      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.readText === "function"
      ) {
        const text = await navigator.clipboard.readText();
        if (text.trim().length > 0) {
          setInputText((prev) =>
            prev.trim().length > 0 ? `${prev}\n${text}` : text,
          );
          textareaRef.current?.focus();
          return;
        }
      }

      setPasteHint(
        "Bộ nhớ tạm chưa có ảnh hoặc văn bản. Trên iOS, bạn có thể chạm giữ vào ô nhập rồi chọn Dán.",
      );
    } catch {
      // Graceful iOS Safari permission fallback — NEVER show red error
      setPasteHint(
        "Trình duyệt hạn chế đọc clipboard tự động. Chạm giữ vào ô nhập bên dưới rồi chọn \"Dán\" nhé!",
      );
      textareaRef.current?.focus();
    }
  }, [handleProcessImageFile]);

  // 0ms Offline Fast-Path execution
  const handleRunOfflineFastPath = useCallback(() => {
    if (!ssotContext || inputText.trim().length === 0) return;
    haptics.success();
    setSessionState((prev) => {
      const { nextState, draftsCreated } = applyOfflineFastPathTurn(
        prev,
        inputText,
        ssotContext,
        dedupeRef,
      );
      if (draftsCreated.length > 0) {
        setInputText("");
        setBaseMood(
          draftsCreated.some((d) => d.suspectedDuplicate) ? "alert" : "happy",
        );
      }
      return nextState;
    });
  }, [dedupeRef, inputText, ssotContext]);

  // Stop in-flight AI request cleanly (internal code 499, no error bubble)
  const handleStopSending = useCallback(() => {
    haptics.tick();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setSending(false);
    setBaseMood("idle");
  }, []);

  // Send message to `/api/chat`
  const handleSendMessage = useCallback(
    async (overridePrompt?: string) => {
      if (sending) return;
      const textToSend = (overridePrompt ?? inputText).trim();
      const imageToSend = overridePrompt ? null : attachedImage;
      if (!textToSend && !imageToSend) return;

      haptics.tick();
      setPasteHint(null);
      const userMsg: ChatSessionMessage = {
        id: createSafeId("msg_u"),
        role: "user",
        content: textToSend || "Trích xuất dữ liệu từ hình ảnh đính kèm",
        imagePreviewDataUrl: imageToSend?.dataUrl ?? null,
        createdAt: Date.now(),
      };

      const historyPayload = messages
        .filter((m) => !m.isError && m.content.trim().length > 0)
        .slice(-CHAT_HISTORY_MAX_MESSAGES)
        .map((m) => ({
          role: m.role,
          content: m.content.slice(0, 2_000),
        }));

      setSessionState((prev) => ({
        ...prev,
        messages: [...prev.messages, userMsg],
      }));
      if (!overridePrompt) {
        setInputText("");
        setAttachedImage(null);
      }
      setSending(true);

      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const liveSnap = (await refreshLiveSnapshot()) ?? snapshot;
        if (!liveSnap) {
          throw new Error("Không thể tải dữ liệu hiện tại của Tanage.");
        }

        const minimalMode = shouldUseMinimalImageContext(
          textToSend,
          Boolean(imageToSend),
        );
        const contextPayload = buildChatSsotContextFromSnapshot(
          liveSnap,
          activeTab,
          { minimalMode },
        );

        const res = await sendChatTurn(
          {
            message: textToSend,
            history: minimalMode && imageToSend ? [] : historyPayload,
            image: imageToSend
              ? {
                  mimeType: imageToSend.mimeType,
                  base64Data: imageToSend.base64Data,
                }
              : null,
            minimalMode,
            context: contextPayload,
          },
          controller.signal,
        );

        // User tapped Stop -> internal status 499: exit silently with NO red error bubble
        if (!res.ok && (res.aborted || res.status === 499)) {
          setBaseMood("idle");
          return;
        }

        if (!res.ok) {
          haptics.warning();
          setBaseMood("alert");
          const errorMsg: ChatSessionMessage = {
            id: createSafeId("msg_err"),
            role: "assistant",
            content: res.message,
            mood: "alert",
            isError: true,
            createdAt: Date.now(),
            sourceTag:
              res.status === 401
                ? "Cần đăng nhập Cloud"
                : res.status === 429
                  ? `Giới hạn tốc độ (${res.retryAfterSec ?? 60}s)`
                  : undefined,
          };
          setSessionState((prev) => ({
            ...prev,
            messages: [...prev.messages, errorMsg],
          }));
          return;
        }

        const liveDedupeRef: DedupeReferenceData = {
          timeBlocks: liveSnap.timeBlocks,
          expenses: liveSnap.expenses,
          tutoringSessions: liveSnap.tutoringSessions,
          deadlines: liveSnap.deadlines,
          snippets: liveSnap.snippets,
        };

        const drafts = buildProposalDraftsWithDedupe(
          res.data.proposedActions,
          liveDedupeRef,
        );
        const hasDup = drafts.some((d) => d.suspectedDuplicate);
        const replyMood: ChatMood = hasDup ? "alert" : res.data.mood;

        haptics.tick();
        setBaseMood(replyMood);

        const botMsg: ChatSessionMessage = {
          id: createSafeId("msg_a"),
          role: "assistant",
          content: res.data.reply,
          mood: replyMood,
          drafts,
          followUpChips: res.data.followUpChips,
          sourceTag: `${res.data.providerUsed} · ${res.data.modelUsed}`,
          createdAt: Date.now(),
        };

        setSessionState((prev) => ({
          ...prev,
          messages: [...prev.messages, botMsg],
        }));
      } catch (err) {
        if (!controller.signal.aborted) {
          haptics.warning();
          setBaseMood("alert");
          const botErr: ChatSessionMessage = {
            id: createSafeId("msg_err"),
            role: "assistant",
            content:
              err instanceof Error
                ? err.message
                : "Đã có lỗi xảy ra khi gửi tin nhắn.",
            mood: "alert",
            isError: true,
            createdAt: Date.now(),
          };
          setSessionState((prev) => ({
            ...prev,
            messages: [...prev.messages, botErr],
          }));
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setSending(false);
      }
    },
    [
      activeTab,
      attachedImage,
      inputText,
      messages,
      refreshLiveSnapshot,
      sending,
      snapshot,
    ],
  );

  // Batch save selected action preview cards with 1-tap Undo Toast
  const handleSaveMessageDrafts = useCallback(
    async (messageId: string) => {
      if (savingMessageId) return;
      const targetMsg = messages.find((m) => m.id === messageId);
      if (!targetMsg?.drafts) return;

      const selectedDrafts = targetMsg.drafts.filter(
        (d) => d.selected && !d.saved,
      );
      if (selectedDrafts.length === 0) {
        toast.info("Hãy tick chọn ít nhất 1 thẻ nháp để lưu.");
        return;
      }

      setSavingMessageId(messageId);
      try {
        const result = await commitChatProposalsBatch(
          selectedDrafts.map((d) => d.action),
        );
        if (result.committedCount > 0) {
          haptics.success();
          setBaseMood("happy");
          const savedIdSet = new Set(selectedDrafts.map((d) => d.draftId));
          setSessionState((prev) => ({
            ...prev,
            messages: markSelectedDraftsSavedInMessages(
              prev.messages,
              messageId,
              savedIdSet,
            ),
          }));
          showOptimisticUndoToast(result.summaryLabel, result.undoId, (id) => {
            undoMutation.mutate(id, {
              onSuccess: () => {
                void refreshLiveSnapshot();
              },
            });
          });
          await refreshLiveSnapshot();
        } else {
          haptics.warning();
          toast.error("Không có mục hợp lệ nào được lưu. Vui lòng kiểm tra lại.");
        }
      } catch (err) {
        haptics.warning();
        toast.error(
          err instanceof Error ? err.message : "Lưu đề xuất thất bại.",
        );
      } finally {
        setSavingMessageId(null);
      }
    },
    [messages, refreshLiveSnapshot, savingMessageId, undoMutation],
  );

  // Safe diagnostic ping (`POST /api/chat` `{ action: "ping" }`)
  const handleRunProviderPing = useCallback(async () => {
    haptics.tick();
    setPingOpen(true);
    setPingLoading(true);
    setPingError(null);
    const res = await pingChatProviders();
    setPingLoading(false);
    if (res.ok) {
      setPingResults(res.data.providers);
      if (res.data.healthyCount > 0) {
        setBaseMood("happy");
      }
    } else {
      setPingResults(null);
      setPingError(res.message);
    }
  }, []);

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!sending) {
        void handleSendMessage();
      }
    }
  };

  const tabSuggestions = useMemo(
    () => getSuggestionChipsForTab(activeTab),
    [activeTab],
  );

  const isOffline = !syncTelemetry.isEffectiveOnline;
  const needsCloudAuth =
    backendStatus !== null && !backendStatus.authenticated && !isOffline;

  return (
    <Drawer.Root
      open={open}
      onOpenChange={handleDrawerOpenChange}
      repositionInputs={false}
      dismissible={!hasUnsaved}
    >
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-70 bg-black/62 backdrop-blur-[2px]" />
        <Drawer.Content
          style={sheetStyle}
          onAnimationEnd={onAnimationEnd}
          aria-describedby={undefined}
          className="fixed inset-x-0 z-75 mx-auto flex w-full max-w-[430px] flex-col overflow-hidden rounded-t-[28px] border-t border-border-glass bg-surface-solid text-text-main shadow-2xl focus:outline-none"
        >
          {/* Drag Handle + Header Bar */}
          <div className="tanage-chrome shrink-0 border-b border-border-glass/80 px-4 pt-2 pb-2.5">
            <div
              aria-hidden="true"
              className="mx-auto mb-2 h-1.5 w-11 rounded-full bg-text-muted/25"
            />
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl border border-border-glass bg-surface-subtle">
                  <BotMascot
                    variant="avatar"
                    mood={effectiveMood}
                    size={30}
                  />
                </div>
                <div className="min-w-0">
                  <Drawer.Title className="flex items-center gap-1.5 text-[15px] leading-tight font-extrabold tracking-tight text-text-main">
                    <span>TA-Bot</span>
                    <span className="rounded-full bg-accent-lime/20 px-1.5 py-0.5 font-mono text-[9.5px] font-extrabold text-primary dark:text-accent-lime">
                      AI 3D
                    </span>
                  </Drawer.Title>
                  <p className="truncate text-[11px] font-medium text-text-muted">
                    {isOffline
                      ? "Ngoại tuyến · Tách nhanh 0ms sẵn sàng"
                      : backendStatus?.aiConfigured
                        ? `Kết nối ${backendStatus.primaryProvider ?? "AI"} · ${backendStatus.providerCount} nguồn`
                        : "Điều phối Tanage · Hội thoại theo phiên"}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {/* Privacy Mode Toggle */}
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setPrivacyMode(!privacyMode);
                  }}
                  aria-label={
                    privacyMode
                      ? "Tắt chế độ che số liệu nhạy cảm"
                      : "Bật chế độ che số liệu nhạy cảm"
                  }
                  aria-pressed={privacyMode}
                  className={cn(
                    "tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl transition-colors",
                    privacyMode
                      ? "bg-highlight-gold/20 text-highlight-gold"
                      : "text-text-muted hover:bg-surface-subtle hover:text-text-main",
                  )}
                >
                  {privacyMode ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>

                {/* Safe Provider Diagnostic Ping */}
                <button
                  type="button"
                  onClick={() => void handleRunProviderPing()}
                  aria-label="Kiểm tra kết nối AI"
                  className={cn(
                    "tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl transition-colors",
                    pingOpen
                      ? "bg-accent-lime/20 text-primary dark:text-accent-lime"
                      : "text-text-muted hover:bg-surface-subtle hover:text-text-main",
                  )}
                >
                  <Activity className="h-4 w-4" aria-hidden="true" />
                </button>

                {/* New Conversation (guarded if unsaved proposals exist) */}
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={handleAttemptNewChat}
                    aria-label="Cuộc trò chuyện mới"
                    className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl text-text-muted hover:bg-surface-subtle hover:text-text-main"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}

                {/* Close Sheet (guarded if unsaved proposals exist) */}
                <button
                  type="button"
                  onClick={handleAttemptClose}
                  aria-label="Đóng TA-Bot"
                  className="tanage-chrome flex h-9 w-9 items-center justify-center rounded-xl text-text-muted hover:bg-surface-subtle hover:text-text-main"
                >
                  <X className="h-4.5 w-4.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Optional Provider Diagnostic Ping Strip */}
            {pingOpen && (
              <div className="mt-2 rounded-2xl border border-border-glass bg-canvas p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-text-main">
                    Chẩn đoán nhà cung cấp AI
                  </span>
                  <button
                    type="button"
                    onClick={() => setPingOpen(false)}
                    className="text-[11px] font-semibold text-text-muted hover:text-text-main"
                  >
                    Ẩn
                  </button>
                </div>
                {pingLoading ? (
                  <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-text-muted">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Đang kiểm tra song song...</span>
                  </div>
                ) : pingError ? (
                  <p className="mt-1 text-[11.5px] text-alert-coral">
                    {pingError}
                  </p>
                ) : pingResults && pingResults.length > 0 ? (
                  <div className="mt-1.5 space-y-1">
                    {pingResults.map((p) => {
                      const badge = PING_CODE_STYLE[p.status];
                      return (
                        <div
                          key={p.name}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="truncate font-semibold text-text-main">
                            {p.name}{" "}
                            <span className="font-mono text-[10px] text-text-muted">
                              ({p.model})
                            </span>
                          </span>
                          <span
                            className={cn(
                              "tanage-tabular shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-bold",
                              badge.className,
                            )}
                          >
                            {badge.label} · {p.latencyMs}ms
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="mt-1 text-[11.5px] text-text-muted">
                    Chưa cấu hình API Key trên máy chủ.
                  </p>
                )}
              </div>
            )}

            {/* Auth / Offline Quick Banner (with 160ms deadlock-free handoff) */}
            {needsCloudAuth && (
              <div className="mt-2 flex items-center justify-between gap-2 rounded-2xl border border-highlight-gold/45 bg-highlight-gold/12 px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 shrink-0 text-highlight-gold" />
                  <span className="truncate text-[11.5px] font-semibold text-text-main">
                    Đăng nhập Cloud để gọi AI (vẫn dùng được Tách nhanh 0ms)
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleSwitchToCloudLogin}
                  className="shrink-0 rounded-xl bg-accent-lime px-2.5 py-1 text-[11px] font-extrabold text-accent-lime-foreground"
                >
                  Đăng nhập
                </button>
              </div>
            )}
          </div>

          {/* Collapsed 1-Line Proactive Briefing Bar during active chat */}
          {messages.length > 0 && briefingCards.length > 0 && (
            <ProactiveBriefingPanel
              cards={briefingCards}
              mode="collapsed-bar"
              forceCollapsed={isKeyboardOpen || inputFocused}
              privacyMode={privacyMode}
              onAskAi={(prompt) => void handleSendMessage(prompt)}
              onOpenSettingsSection={handleSwitchToSettingsSection}
              onMutated={() => void refreshLiveSnapshot()}
            />
          )}

          {/* Main Scrollable Thread / Welcome Screen */}
          <div
            data-tanage-scroll="true"
            className="tanage-scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
          >
            {messages.length === 0 ? (
              <div className="space-y-4 pb-2">
                {/* 3D Robot Hero Welcome (auto-compacts when Proactive Briefing exists) */}
                <div
                  className={cn(
                    "flex items-center gap-3 rounded-3xl border border-border-glass bg-surface-subtle/60 px-3.5",
                    briefingCards.length > 0 ? "py-2.5" : "flex-col py-4 text-center",
                  )}
                >
                  <BotMascot
                    variant="hero"
                    mood={effectiveMood}
                    compact={briefingCards.length > 0}
                  />
                  <div className="min-w-0">
                    <h2 className="text-[15px] font-extrabold tracking-tight text-text-main">
                      Xin chào! Mình là TA-Bot
                    </h2>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-text-muted">
                      Gõ tự nhiên, dán lịch/hóa đơn hoặc gửi ảnh — mình sẽ kiểm
                      tra dữ liệu thật của Tanage và soạn thẻ nháp để bạn duyệt
                      trước khi lưu.
                    </p>
                  </div>
                </div>

                {/* Full Proactive Briefing Panel (0ms offline, top 3 priority cards) */}
                {briefingCards.length > 0 && (
                  <ProactiveBriefingPanel
                    cards={briefingCards}
                    mode="full"
                    privacyMode={privacyMode}
                    onAskAi={(prompt) => void handleSendMessage(prompt)}
                    onOpenSettingsSection={handleSwitchToSettingsSection}
                    onMutated={() => void refreshLiveSnapshot()}
                  />
                )}

                {/* Tab-Aware Contextual Suggestion Chips (2 Groups: Hỏi số liệu vs Tạo nhanh) */}
                <div className="space-y-2.5">
                  <div>
                    <p className="mb-1.5 px-0.5 text-[11px] font-extrabold tracking-wide text-text-muted uppercase">
                      Hỏi số liệu
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {tabSuggestions.analytics.map((chip) => (
                        <button
                          key={chip.label}
                          type="button"
                          onClick={() => void handleSendMessage(chip.prompt)}
                          className="tanage-chrome rounded-2xl border border-border-glass bg-surface-solid px-3 py-1.5 text-left text-[12px] font-semibold text-text-main transition-colors hover:bg-surface-subtle active:scale-97"
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <p className="mb-1.5 px-0.5 text-[11px] font-extrabold tracking-wide text-text-muted uppercase">
                      Tạo nhanh
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {tabSuggestions.quickCreate.map((chip) => (
                        <button
                          key={chip.label}
                          type="button"
                          onClick={() => void handleSendMessage(chip.prompt)}
                          className="tanage-chrome inline-flex items-center gap-1 rounded-2xl border border-accent-lime/35 bg-accent-lime/10 px-3 py-1.5 text-left text-[12px] font-semibold text-primary transition-colors hover:bg-accent-lime/18 active:scale-97 dark:text-accent-lime"
                        >
                          <Sparkles className="h-3 w-3 shrink-0" />
                          <span>{chip.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3.5 pb-2">
                {messages.map((msg) => {
                  const isUser = msg.role === "user";
                  const unsavedDraftsInMsg = (msg.drafts ?? []).filter(
                    (d) => !d.saved,
                  );
                  const selectedUnsavedCount = unsavedDraftsInMsg.filter(
                    (d) => d.selected,
                  ).length;

                  return (
                    <div
                      key={msg.id}
                      className={cn(
                        "flex gap-2",
                        isUser ? "justify-end" : "items-start justify-start",
                      )}
                    >
                      {!isUser && (
                        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle">
                          <BotMascot
                            variant="avatar"
                            mood={msg.mood ?? "idle"}
                            size={24}
                          />
                        </div>
                      )}

                      <div
                        className={cn(
                          "min-w-0 space-y-2",
                          isUser ? "max-w-[84%]" : "max-w-[88%] flex-1",
                        )}
                      >
                        <div
                          className={cn(
                            "tanage-selectable rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap",
                            isUser
                              ? "rounded-br-md bg-primary text-primary-foreground"
                              : msg.isError
                                ? "rounded-bl-md border border-alert-coral/40 bg-alert-coral/10 text-text-main"
                                : "rounded-bl-md border border-border-glass bg-surface-subtle/75 text-text-main",
                          )}
                        >
                          {msg.imagePreviewDataUrl && (
                            <img
                              src={msg.imagePreviewDataUrl}
                              alt="Ảnh đính kèm"
                              className="mb-2 max-h-40 w-auto rounded-xl border border-white/15 object-cover"
                            />
                          )}
                          <span>
                            {maskSensitiveChatText(msg.content, privacyMode)}
                          </span>
                          {msg.sourceTag && (
                            <p className="mt-1.5 font-mono text-[10px] opacity-70">
                              {msg.sourceTag}
                            </p>
                          )}
                        </div>

                        {/* Human-in-the-Loop Editable Action Preview Cards */}
                        {msg.drafts && msg.drafts.length > 0 && ssotContext && (
                          <div className="space-y-2">
                            {msg.drafts.map((draft) => (
                              <ChatActionPreviewCard
                                key={draft.draftId}
                                draft={draft}
                                context={ssotContext}
                                privacyMode={privacyMode}
                                onToggleSelect={(draftId) =>
                                  setSessionState((prev) => ({
                                    ...prev,
                                    messages: toggleDraftSelectionInMessages(
                                      prev.messages,
                                      msg.id,
                                      draftId,
                                    ),
                                  }))
                                }
                                onUpdateAction={(draftId, nextAction) =>
                                  setSessionState((prev) => ({
                                    ...prev,
                                    messages: updateDraftActionInMessages(
                                      prev.messages,
                                      msg.id,
                                      draftId,
                                      nextAction,
                                    ),
                                  }))
                                }
                                onRemove={(draftId) =>
                                  setSessionState((prev) => ({
                                    ...prev,
                                    messages: removeDraftFromMessages(
                                      prev.messages,
                                      msg.id,
                                      draftId,
                                    ),
                                  }))
                                }
                              />
                            ))}

                            {/* 1-Tap Batch Save Button (with Undo Toast) */}
                            {unsavedDraftsInMsg.length > 0 && (
                              <button
                                type="button"
                                disabled={
                                  selectedUnsavedCount === 0 ||
                                  savingMessageId === msg.id
                                }
                                onClick={() =>
                                  void handleSaveMessageDrafts(msg.id)
                                }
                                className="tanage-chrome inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-[13px] font-extrabold text-accent-lime-foreground shadow-sm transition-transform active:scale-98 disabled:opacity-45"
                              >
                                {savingMessageId === msg.id ? (
                                  <>
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                    <span>Đang lưu vào Tanage...</span>
                                  </>
                                ) : (
                                  <>
                                    <Check className="h-4 w-4 stroke-[2.5]" />
                                    <span>
                                      Lưu {selectedUnsavedCount} mục đã chọn vào
                                      Tanage
                                    </span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        )}

                        {/* Dynamic Follow-Up Chips */}
                        {!isUser &&
                          msg.followUpChips &&
                          msg.followUpChips.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-0.5">
                              {msg.followUpChips.map((chip) => (
                                <button
                                  key={chip}
                                  type="button"
                                  disabled={sending}
                                  onClick={() => void handleSendMessage(chip)}
                                  className="tanage-chrome rounded-full border border-border-glass bg-surface-solid px-2.5 py-1 text-[11.5px] font-semibold text-text-muted transition-colors hover:border-accent-lime/50 hover:text-text-main active:scale-96 disabled:opacity-45"
                                >
                                  {chip}
                                </button>
                              ))}
                            </div>
                          )}
                      </div>
                    </div>
                  );
                })}

                {sending && (
                  <div className="flex items-center gap-2">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle">
                      <BotMascot
                        variant="avatar"
                        mood="thinking"
                        size={24}
                      />
                    </div>
                    <div className="inline-flex items-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle/75 px-3.5 py-2 text-[12.5px] font-semibold text-text-muted">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-primary dark:text-accent-lime" />
                      <span>TA-Bot đang đối chiếu dữ liệu Tanage...</span>
                    </div>
                  </div>
                )}

                <div ref={scrollEndRef} />
              </div>
            )}
          </div>

          {/* Bottom Multimodal Input Composer */}
          <div className="shrink-0 border-t border-border-glass bg-surface-solid px-3 pt-2 pb-[max(0.6rem,env(safe-area-inset-bottom,0px))]">
            {/* 0ms Offline Fast-Path Action Bar */}
            {fastPathPreviewActions.length > 0 && !sending && (
              <button
                type="button"
                onClick={handleRunOfflineFastPath}
                className="tanage-chrome mb-2 flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-2xl border border-accent-lime/55 bg-accent-lime/15 px-3 py-1.5 text-[12px] font-extrabold text-primary transition-transform active:scale-98 dark:text-accent-lime"
              >
                <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  ⚡ Tách nhanh {fastPathPreviewActions.length} mục (0ms • không
                  tốn AI)
                </span>
              </button>
            )}

            {/* Gentle iOS Clipboard Hint (never red error) */}
            {pasteHint && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-xl bg-surface-subtle px-2.5 py-1.5 text-[11px] font-medium text-text-muted">
                <span>{pasteHint}</span>
                <button
                  type="button"
                  onClick={() => setPasteHint(null)}
                  aria-label="Đóng gợi ý"
                  className="shrink-0 text-text-muted hover:text-text-main"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* Attached Image Preview Strip */}
            {attachedImage && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-2xl border border-border-glass bg-canvas p-2">
                <div className="flex min-w-0 items-center gap-2">
                  <img
                    src={attachedImage.dataUrl}
                    alt="Xem trước ảnh gửi AI"
                    className="h-11 w-11 shrink-0 rounded-xl object-cover"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-[12px] font-bold text-text-main">
                      {attachedImage.fileName}
                    </p>
                    <p className="tanage-tabular text-[10.5px] text-text-muted">
                      {attachedImage.width}×{attachedImage.height} · ~
                      {Math.max(1, Math.round(attachedImage.approxBytes / 1024))}
                      KB
                      {useMinimalForCurrentImage
                        ? " · Minimal Vision"
                        : " · Full SSOT"}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setAttachedImage(null)}
                  aria-label="Gỡ ảnh đính kèm"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-text-muted hover:bg-alert-coral/15 hover:text-alert-coral"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* Hidden Native Photo Picker Input */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/*"
              onChange={handleFileInputChange}
              className="hidden"
            />

            {/* Main Composer Row */}
            <div className="flex items-end gap-1.5">
              {/* Photo Picker Button (with 90s AppLockGuard Grace) */}
              <button
                type="button"
                disabled={sending || isCompressingImage}
                onClick={handleOpenPhotoPicker}
                aria-label="Đính kèm hình ảnh"
                className="tanage-chrome flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-border-glass bg-canvas text-text-muted transition-colors hover:text-text-main active:scale-95 disabled:opacity-45"
              >
                {isCompressingImage ? (
                  <Loader2 className="h-4.5 w-4.5 animate-spin" />
                ) : (
                  <ImagePlus className="h-4.5 w-4.5" aria-hidden="true" />
                )}
              </button>

              {/* 1-Tap Clipboard Paste Button */}
              <button
                type="button"
                disabled={sending || isCompressingImage}
                onClick={() => void handleOneTapPasteButton()}
                aria-label="Dán từ bộ nhớ tạm"
                className="tanage-chrome flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-border-glass bg-canvas text-text-muted transition-colors hover:text-text-main active:scale-95 disabled:opacity-45"
              >
                <ClipboardPaste className="h-4.5 w-4.5" aria-hidden="true" />
              </button>

              {/* Multimodal Textarea */}
              <div className="min-w-0 flex-1 rounded-2xl border border-border-glass bg-canvas px-3 py-2 focus-within:border-accent-lime">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={inputText}
                  maxLength={2000}
                  onChange={(e) => setInputText(e.target.value)}
                  onFocus={() => {
                    setInputFocused(true);
                    forceSync();
                  }}
                  onBlur={() => setInputFocused(false)}
                  onPaste={handleTextareaPaste}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder={
                    isOffline
                      ? 'Offline: nhập "cà phê 45k" để tách nhanh 0ms...'
                      : "Nhắn TA-Bot, dán hóa đơn/lịch, hoặc gửi ảnh..."
                  }
                  className="max-h-24 w-full resize-none bg-transparent text-[15px] leading-snug text-text-main placeholder:text-text-muted/75 focus:outline-none"
                />
              </div>

              {/* Send / Stop (`AbortController`) Button */}
              {sending ? (
                <button
                  type="button"
                  onClick={handleStopSending}
                  aria-label="Dừng phản hồi AI"
                  className="tanage-chrome flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-alert-coral text-white shadow-sm transition-transform active:scale-95"
                >
                  <Square
                    className="h-4 w-4 fill-current"
                    aria-hidden="true"
                  />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    (!inputText.trim() && !attachedImage) ||
                    isCompressingImage ||
                    (isOffline && fastPathPreviewActions.length === 0)
                  }
                  onClick={() => {
                    if (isOffline && fastPathPreviewActions.length > 0) {
                      handleRunOfflineFastPath();
                    } else {
                      void handleSendMessage();
                    }
                  }}
                  aria-label="Gửi tin nhắn cho TA-Bot"
                  className="tanage-chrome flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-accent-lime text-accent-lime-foreground shadow-sm transition-transform active:scale-95 disabled:opacity-40"
                >
                  {isOffline ? (
                    <WifiOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Send className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
              )}
            </div>
          </div>

          {/* Unsaved Proposals Guard AlertDialog (`dismissible={false}` companion) */}
          {sessionState.pendingConfirmIntent !== null && (
            <div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="ta-bot-unsaved-title"
              aria-describedby="ta-bot-unsaved-desc"
              className="absolute inset-0 z-20 flex items-center justify-center bg-black/55 p-5 backdrop-blur-[2px]"
            >
              <div className="w-full max-w-[340px] rounded-3xl border border-border-glass bg-surface-solid p-4 shadow-2xl">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-highlight-gold/20 text-highlight-gold">
                    <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <h3
                    id="ta-bot-unsaved-title"
                    className="text-[15px] font-extrabold text-text-main"
                  >
                    Còn {unsavedCount} đề xuất chưa lưu
                  </h3>
                </div>
                <p
                  id="ta-bot-unsaved-desc"
                  className="mt-2 text-[12.5px] leading-relaxed text-text-muted"
                >
                  {sessionState.pendingConfirmIntent === "new_chat"
                    ? "Bắt đầu cuộc trò chuyện mới sẽ xóa các thẻ nháp chưa bấm Lưu trong phiên hiện tại."
                    : "Đóng ngăn kéo lúc này có thể khiến bạn bỏ quên các thẻ đề xuất chưa bấm Lưu."}
                </p>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={handleCancelPendingIntent}
                    className="tanage-chrome min-h-[42px] rounded-2xl bg-accent-lime text-[12.5px] font-extrabold text-accent-lime-foreground"
                  >
                    Ở lại kiểm tra
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmPendingIntent}
                    className="tanage-chrome min-h-[42px] rounded-2xl border border-alert-coral/45 bg-alert-coral/12 text-[12.5px] font-bold text-alert-coral"
                  >
                    {sessionState.pendingConfirmIntent === "new_chat"
                      ? "Vẫn tạo mới"
                      : "Vẫn đóng"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
