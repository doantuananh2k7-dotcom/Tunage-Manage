import type {
  ChatMood,
  ChatProposedAction,
  ChatSsotContext,
} from "../../../shared/contracts";
import { createSafeId } from "@/lib/safe-id";
import { buildProposalDraftsWithDedupe } from "./action-dedupe";
import type { ChatActionDraft, DedupeReferenceData } from "./action-dedupe";
import { parseOfflineFastPath } from "./offline-fast-path";

/* ============================================================================
 * Tanage TA-Bot — Pure Ephemeral Session State Controller
 * Shared by `TAChatSheet` & Automated Frontend Verification Tests.
 * ========================================================================== */

export interface ChatSessionMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: number;
  readonly imagePreviewDataUrl?: string | null;
  readonly mood?: ChatMood;
  readonly drafts?: readonly ChatActionDraft[];
  readonly followUpChips?: readonly string[];
  readonly sourceTag?: string;
  readonly isError?: boolean;
}

export type PendingConfirmIntent = "close" | "new_chat" | null;

export interface ChatSessionState {
  readonly messages: readonly ChatSessionMessage[];
  readonly pendingConfirmIntent: PendingConfirmIntent;
}

export function createInitialChatSessionState(): ChatSessionState {
  return {
    messages: [],
    pendingConfirmIntent: null,
  };
}

export function countUnsavedProposalDrafts(
  messages: readonly ChatSessionMessage[],
): number {
  let count = 0;
  for (const msg of messages) {
    if (!msg.drafts) continue;
    for (const draft of msg.drafts) {
      if (!draft.saved) count += 1;
    }
  }
  return count;
}

export function hasUnsavedProposals(
  messages: readonly ChatSessionMessage[],
): boolean {
  return countUnsavedProposalDrafts(messages) > 0;
}

/**
 * Guarded Close / New-Chat intent handler:
 * - If unsaved proposal cards exist -> blocks immediate close/reset and opens `alertdialog`.
 * - Otherwise executes immediately.
 */
export function requestSessionExitOrReset(
  state: ChatSessionState,
  intent: "close" | "new_chat",
): {
  readonly nextState: ChatSessionState;
  readonly allowedImmediately: boolean;
} {
  if (hasUnsavedProposals(state.messages)) {
    return {
      nextState: {
        ...state,
        pendingConfirmIntent: intent,
      },
      allowedImmediately: false,
    };
  }
  return {
    nextState:
      intent === "new_chat"
        ? createInitialChatSessionState()
        : { ...state, pendingConfirmIntent: null },
    allowedImmediately: true,
  };
}

export function confirmPendingExitOrReset(state: ChatSessionState): {
  readonly nextState: ChatSessionState;
  readonly confirmedIntent: PendingConfirmIntent;
} {
  const intent = state.pendingConfirmIntent;
  return {
    nextState:
      intent === "new_chat"
        ? createInitialChatSessionState()
        : { ...state, pendingConfirmIntent: null },
    confirmedIntent: intent,
  };
}

export function cancelPendingExitOrReset(
  state: ChatSessionState,
): ChatSessionState {
  if (state.pendingConfirmIntent === null) return state;
  return { ...state, pendingConfirmIntent: null };
}

/**
 * Runs the 0ms Offline Fast-Path directly against local state and appends
 * User + TA-Bot messages with cross-checked Dedupe proposal cards.
 */
export function applyOfflineFastPathTurn(
  state: ChatSessionState,
  rawText: string,
  context: Pick<
    ChatSsotContext,
    "todayDateKey" | "tutoringClassesAllowlist" | "coursesAllowlist"
  >,
  dedupeRef: DedupeReferenceData,
  now = Date.now(),
): {
  readonly nextState: ChatSessionState;
  readonly draftsCreated: readonly ChatActionDraft[];
} {
  const actions = parseOfflineFastPath(rawText, context);
  if (actions.length === 0) {
    return { nextState: state, draftsCreated: [] };
  }

  const drafts = buildProposalDraftsWithDedupe(actions, dedupeRef);
  const dupCount = drafts.filter((d) => d.suspectedDuplicate).length;
  const userMsg: ChatSessionMessage = {
    id: createSafeId("msg_u"),
    role: "user",
    content: rawText.trim(),
    createdAt: now,
  };

  const botMsg: ChatSessionMessage = {
    id: createSafeId("msg_a"),
    role: "assistant",
    content:
      dupCount > 0
        ? `⚡ Đã tách nhanh ${drafts.length} mục offline (0ms, không tốn AI). Có ${dupCount} mục nghi trùng đã được tự bỏ tick — bạn kiểm tra rồi bấm Lưu nhé!`
        : `⚡ Đã tách nhanh ${drafts.length} mục offline (0ms, không tốn AI). Bạn có thể chỉnh sửa trực tiếp trên thẻ rồi bấm Lưu 1 chạm nhé!`,
    createdAt: now + 1,
    mood: dupCount > 0 ? "alert" : "happy",
    drafts,
    sourceTag: "⚡ Offline Fast-Path · 0ms",
    followUpChips: ["Tổng kết chi tiêu hôm nay", "Kiểm tra lịch trùng 7 ngày tới"],
  };

  return {
    nextState: {
      ...state,
      messages: [...state.messages, userMsg, botMsg],
    },
    draftsCreated: drafts,
  };
}

export function toggleDraftSelectionInMessages(
  messages: readonly ChatSessionMessage[],
  messageId: string,
  draftId: string,
): readonly ChatSessionMessage[] {
  return messages.map((msg) => {
    if (msg.id !== messageId || !msg.drafts) return msg;
    return {
      ...msg,
      drafts: msg.drafts.map((d) =>
        d.draftId === draftId && !d.saved ? { ...d, selected: !d.selected } : d,
      ),
    };
  });
}

export function updateDraftActionInMessages(
  messages: readonly ChatSessionMessage[],
  messageId: string,
  draftId: string,
  nextAction: ChatProposedAction,
): readonly ChatSessionMessage[] {
  return messages.map((msg) => {
    if (msg.id !== messageId || !msg.drafts) return msg;
    return {
      ...msg,
      drafts: msg.drafts.map((d) =>
        d.draftId === draftId && !d.saved ? { ...d, action: nextAction } : d,
      ),
    };
  });
}

export function removeDraftFromMessages(
  messages: readonly ChatSessionMessage[],
  messageId: string,
  draftId: string,
): readonly ChatSessionMessage[] {
  return messages.map((msg) => {
    if (msg.id !== messageId || !msg.drafts) return msg;
    return {
      ...msg,
      drafts: msg.drafts.filter((d) => d.draftId !== draftId),
    };
  });
}

export function markSelectedDraftsSavedInMessages(
  messages: readonly ChatSessionMessage[],
  messageId: string,
  savedDraftIds: ReadonlySet<string>,
): readonly ChatSessionMessage[] {
  return messages.map((msg) => {
    if (msg.id !== messageId || !msg.drafts) return msg;
    return {
      ...msg,
      mood: "happy",
      drafts: msg.drafts.map((d) =>
        savedDraftIds.has(d.draftId) ? { ...d, saved: true } : d,
      ),
    };
  });
}

/* ============================================================================
 * Pure Headless Batch Save & Undo Coordinator (Testable without DOM/IndexedDB)
 * ========================================================================== */

export interface BatchCommitResult {
  readonly committedCount: number;
  readonly skippedCount: number;
  readonly undoId: string | null;
  readonly affectedTables: readonly string[];
  readonly summaryLabel: string;
}

export interface ChatProposalCommitControllerDeps {
  readonly commitBatch: (
    actions: readonly ChatProposedAction[],
  ) => Promise<BatchCommitResult>;
  readonly executeUndo: (undoId: string) => Promise<{
    readonly ok: boolean;
    readonly message: string;
  }>;
  readonly showUndoToast: (
    message: string,
    undoId: string | null,
    onUndo: (id: string) => void,
  ) => void;
}

export async function runOneTapBatchSaveWithUndo(
  selectedActions: readonly ChatProposedAction[],
  deps: ChatProposalCommitControllerDeps,
): Promise<BatchCommitResult> {
  const result = await deps.commitBatch(selectedActions);
  if (result.committedCount > 0) {
    deps.showUndoToast(result.summaryLabel, result.undoId, (id) => {
      void deps.executeUndo(id);
    });
  }
  return result;
}
