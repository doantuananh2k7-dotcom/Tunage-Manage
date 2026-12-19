import { normalizeExpenseCategoryToCanonical } from "../../../shared/contracts";
import type { ChatProposedAction } from "../../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  ExpenseRecord,
  SnippetBugRecord,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import { extractDateKeyFromIsoVN, parseHmToMinutes } from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";

/* ============================================================================
 * Tanage TA-Bot — Cross-Check Deduplication Engine (`action-dedupe.ts`)
 * Cross-checks AI / Fast-Path proposed actions against existing Dexie records.
 * Any suspected duplicate is flagged with `suspectedDuplicate: true` AND
 * automatically unchecked (`selected: false`) to prevent accidental double-saves.
 * ========================================================================== */

export interface ChatActionDraft {
  readonly draftId: string;
  readonly action: ChatProposedAction;
  readonly selected: boolean;
  readonly suspectedDuplicate: boolean;
  readonly duplicateReason: string | null;
  readonly saved: boolean;
}

export interface DedupeReferenceData {
  readonly timeBlocks: readonly Pick<
    TimeBlockRecord,
    "id" | "dateKey" | "startTimeHm" | "durationMin" | "title" | "deletedAt"
  >[];
  readonly expenses: readonly Pick<
    ExpenseRecord,
    "id" | "dateKey" | "amount" | "category" | "note" | "deletedAt"
  >[];
  readonly tutoringSessions: readonly Pick<
    TutoringSessionRecord,
    "id" | "classId" | "dateKey" | "startTimeHm" | "durationMin" | "deletedAt"
  >[];
  readonly deadlines: readonly Pick<
    AcademicDeadlineRecord,
    "id" | "courseId" | "title" | "dueDate" | "deletedAt"
  >[];
  readonly snippets: readonly Pick<
    SnippetBugRecord,
    "id" | "techTag" | "title" | "code" | "deletedAt"
  >[];
  readonly courses?: readonly Pick<
    CourseScheduleRecord,
    "id" | "code" | "name" | "dayOfWeek" | "startTimeHm" | "room" | "deletedAt"
  >[];
  readonly tutoringClasses?: readonly Pick<
    TutoringClassRecord,
    "id" | "studentName" | "subject" | "deletedAt"
  >[];
}

function normalizeComparableText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function textsLookSimilar(a: string, b: string): boolean {
  const na = normalizeComparableText(a);
  const nb = normalizeComparableText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) {
    return true;
  }
  const tokensA = new Set(na.split(" ").filter((t) => t.length >= 2));
  const tokensB = new Set(nb.split(" ").filter((t) => t.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return false;
  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) shared += 1;
  }
  const overlapRatio = shared / Math.min(tokensA.size, tokensB.size);
  return overlapRatio >= 0.7;
}

export function detectDuplicateAction(
  action: ChatProposedAction,
  ref: DedupeReferenceData,
): { readonly suspectedDuplicate: boolean; readonly duplicateReason: string | null } {
  switch (action.type) {
    case "log_expense": {
      const found = ref.expenses.find((exp) => {
        if (exp.deletedAt !== null) return false;
        if (exp.dateKey !== action.dateKey) return false;
        if (exp.amount !== action.amount) return false;
        const expCat = normalizeExpenseCategoryToCanonical(exp.category);
        return expCat === action.category || textsLookSimilar(exp.note, action.note);
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có khoản chi ${found.amount.toLocaleString("vi-VN")}đ ("${found.note}") ngày ${found.dateKey}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "create_time_block": {
      const targetStart = parseHmToMinutes(action.startTimeHm);
      const found = ref.timeBlocks.find((tb) => {
        if (tb.deletedAt !== null) return false;
        if (tb.dateKey !== action.dateKey) return false;
        const existingStart = parseHmToMinutes(tb.startTimeHm);
        const closeInTime = Math.abs(existingStart - targetStart) <= 15;
        return closeInTime && textsLookSimilar(tb.title, action.title);
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Trùng khung giờ "${found.title}" lúc ${found.startTimeHm} ngày ${found.dateKey}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "schedule_tutoring_session": {
      const targetStart = parseHmToMinutes(action.startTimeHm);
      const found = ref.tutoringSessions.find((ses) => {
        if (ses.deletedAt !== null) return false;
        if (ses.classId !== action.classId || ses.dateKey !== action.dateKey) {
          return false;
        }
        const existingStart = parseHmToMinutes(ses.startTimeHm);
        return Math.abs(existingStart - targetStart) <= 30;
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Lớp này đã có ca dạy lúc ${found.startTimeHm} ngày ${found.dateKey}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "reschedule_schedule_item": {
      if (action.itemKind === "time_block") {
        const existing = ref.timeBlocks.find(
          (tb) => tb.deletedAt === null && tb.id === action.itemId,
        );
        if (
          existing &&
          existing.dateKey === action.toDateKey &&
          existing.startTimeHm === action.toStartTimeHm
        ) {
          return {
            suspectedDuplicate: true,
            duplicateReason: `Khung giờ đã ở sẵn mốc ${action.toStartTimeHm} ngày ${action.toDateKey}.`,
          };
        }
      } else {
        const existing = ref.tutoringSessions.find(
          (s) => s.deletedAt === null && s.id === action.itemId,
        );
        if (
          existing &&
          existing.dateKey === action.toDateKey &&
          existing.startTimeHm === action.toStartTimeHm
        ) {
          return {
            suspectedDuplicate: true,
            duplicateReason: `Ca dạy đã ở sẵn mốc ${action.toStartTimeHm} ngày ${action.toDateKey}.`,
          };
        }
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "create_academic_deadline": {
      const targetDay = extractDateKeyFromIsoVN(action.dueDateIso);
      const found = ref.deadlines.find((dl) => {
        if (dl.deletedAt !== null) return false;
        if (dl.courseId !== action.courseId) return false;
        const dlDay = extractDateKeyFromIsoVN(dl.dueDate);
        return dlDay === targetDay && textsLookSimilar(dl.title, action.title);
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có deadline "${found.title}" cùng môn vào ngày ${targetDay}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "save_codelab_snippet": {
      const trimmedCode = action.code.trim();
      const found = ref.snippets.find((sn) => {
        if (sn.deletedAt !== null) return false;
        if (sn.techTag === action.techTag && textsLookSimilar(sn.title, action.title)) {
          return true;
        }
        return trimmedCode.length >= 20 && sn.code.trim() === trimmedCode;
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có snippet "${found.title}" (${found.techTag}) trong Code Lab.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "upsert_academic_course": {
      // Explicit update of an existing courseId is intentional, NOT a duplicate
      if (action.courseId) {
        return { suspectedDuplicate: false, duplicateReason: null };
      }
      const targetStart = parseHmToMinutes(action.startTimeHm);
      const found = (ref.courses ?? []).find((crs) => {
        if (crs.deletedAt !== null) return false;
        if (crs.dayOfWeek !== action.dayOfWeek) return false;
        const existingStart = parseHmToMinutes(crs.startTimeHm);
        const closeInTime = Math.abs(existingStart - targetStart) <= 15;
        if (!closeInTime) return false;
        return (
          textsLookSimilar(crs.name, action.name) ||
          (crs.code.trim().toLowerCase() === action.code.trim().toLowerCase() &&
            crs.code.trim().length >= 3)
        );
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có môn "${found.name}" (${found.code}) lúc ${found.startTimeHm} ${found.dayOfWeek === 7 ? "Chủ nhật" : `Thứ ${found.dayOfWeek + 1}`}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "delete_academic_course":
      return { suspectedDuplicate: false, duplicateReason: null };

    case "create_tutoring_class": {
      const found = (ref.tutoringClasses ?? []).find((cls) => {
        if (cls.deletedAt !== null) return false;
        return (
          textsLookSimilar(cls.studentName, action.studentName) &&
          textsLookSimilar(cls.subject, action.subject)
        );
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có lớp gia sư ${found.studentName} · ${found.subject}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }
  }
}

/**
 * Converts validated `ChatProposedAction[]` into UI draft cards with deduplication
 * annotations. Suspected duplicates are automatically unchecked (`selected: false`).
 */
export function buildProposalDraftsWithDedupe(
  actions: readonly ChatProposedAction[],
  ref: DedupeReferenceData,
): ChatActionDraft[] {
  return actions.map((action) => {
    const dedupe = detectDuplicateAction(action, ref);
    return {
      draftId: createSafeId("draft"),
      action,
      selected: !dedupe.suspectedDuplicate,
      suspectedDuplicate: dedupe.suspectedDuplicate,
      duplicateReason: dedupe.duplicateReason,
      saved: false,
    };
  });
}
