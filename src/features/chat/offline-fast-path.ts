import type {
  ChatExpenseCategory,
  ChatProposedAction,
  ChatSsotContext,
  CodeTechTag,
  TimeBlockCategory,
} from "../../../shared/contracts";
import { addDaysToDateKey, getNextWeekdayDateKey } from "@/lib/date-vn";
import type { DayOfWeek } from "@/types/domain";

/* ============================================================================
 * Tanage TA-Bot — Minimal Image Context Detector & 0ms Offline Fast-Path Parser
 * Pure TypeScript (zero DOM, zero network, works 100% offline & unauthenticated).
 * ========================================================================== */

const ANALYSIS_INTENT_KEYWORDS = [
  "?",
  "tại sao",
  "vì sao",
  "bao nhiêu",
  "so sánh",
  "phân tích",
  "tổng kết",
  "thống kê",
  "khi nào",
  "trùng lịch",
  "khe trống",
  "rảnh",
  "tư vấn",
  "gợi ý",
  "đánh giá",
  "cấm thi",
  "gpa",
  "điểm mục tiêu",
  "còn nợ",
  "thu nhập",
  "doanh thu",
  "ngân sách",
  "còn bao nhiêu",
] as const;

/**
 * When an image is attached ONLY for data extraction (receipt, timetable screenshot,
 * code error screenshot) without asking an analytical/historical question, return `true`
 * so the frontend sends `minimalMode: true` (drops long chat history & trims SSOT bloat).
 */
export function shouldUseMinimalImageContext(
  text: string,
  hasImage: boolean,
): boolean {
  if (!hasImage) return false;
  const trimmed = text.trim().toLowerCase();
  if (trimmed.length === 0) return true;
  for (const kw of ANALYSIS_INTENT_KEYWORDS) {
    if (trimmed.includes(kw)) {
      return false;
    }
  }
  return true;
}

/* ============================================================================
 * Date, Time & Vietnamese Currency Helpers
 * ========================================================================== */

function stripVietnameseTones(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

function resolveRelativeDateKey(
  rawLine: string,
  todayDateKey: string,
): string {
  const lower = stripVietnameseTones(rawLine);

  if (/\bhom qua\b/.test(lower)) {
    return addDaysToDateKey(todayDateKey, -1);
  }
  if (/\bngay mai\b|\bmai\b/.test(lower)) {
    return addDaysToDateKey(todayDateKey, 1);
  }
  if (/\bngay kia\b|\bngay mot\b/.test(lower)) {
    return addDaysToDateKey(todayDateKey, 2);
  }
  if (/\bchu nhat\b|\bcn\b/.test(lower)) {
    return getNextWeekdayDateKey(todayDateKey, 7);
  }

  const weekdayMatch = /\b(?:thu\s*|t)([2-7])\b/.exec(lower);
  if (weekdayMatch) {
    const vnNum = Number.parseInt(weekdayMatch[1]!, 10);
    // T2 -> 1 .. T7 -> 6
    const dow = (vnNum - 1) as DayOfWeek;
    if (dow >= 1 && dow <= 6) {
      return getNextWeekdayDateKey(todayDateKey, dow);
    }
  }

  // Explicit dd/mm or dd-mm (or YYYY-MM-DD)
  const isoMatch = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(rawLine);
  if (isoMatch) {
    return isoMatch[1]!;
  }

  const dmyMatch = /\b(\d{1,2})[/-](\d{1,2})(?:[/-](20\d{2}))?\b/.exec(rawLine);
  if (dmyMatch) {
    const day = Number.parseInt(dmyMatch[1]!, 10);
    const month = Number.parseInt(dmyMatch[2]!, 10);
    const year = dmyMatch[3]
      ? Number.parseInt(dmyMatch[3], 10)
      : Number.parseInt(todayDateKey.slice(0, 4), 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  return todayDateKey;
}

function parseTimeRangeOrSingle(line: string): {
  readonly startTimeHm: string;
  readonly durationMin: number | null;
  readonly matchedRaw: string;
} | null {
  // Range: 19:00-20:30 or 19h30 - 21h
  const rangeRe =
    /\b([01]?\d|2[0-3])(?:[:h]([0-5]\d)|h)\s*(?:-|–|đến|den|tới|toi)\s*([01]?\d|2[0-3])(?:[:h]([0-5]\d)|h)\b/i;
  const rangeMatch = rangeRe.exec(line);
  if (rangeMatch) {
    const h1 = Number.parseInt(rangeMatch[1]!, 10);
    const m1 = rangeMatch[2] ? Number.parseInt(rangeMatch[2], 10) : 0;
    const h2 = Number.parseInt(rangeMatch[3]!, 10);
    const m2 = rangeMatch[4] ? Number.parseInt(rangeMatch[4], 10) : 0;
    const startTotal = h1 * 60 + m1;
    const endTotal = h2 * 60 + m2;
    const duration = endTotal > startTotal ? endTotal - startTotal : null;
    return {
      startTimeHm: `${String(h1).padStart(2, "0")}:${String(m1).padStart(2, "0")}`,
      durationMin: duration,
      matchedRaw: rangeMatch[0],
    };
  }

  // Single time: 19:30, 19h30, 7h, 08:00
  const singleRe = /\b([01]?\d|2[0-3])(?:[:h]([0-5]\d)|h(?![a-zA-Z]))\b/i;
  const singleMatch = singleRe.exec(line);
  if (!singleMatch) return null;

  const h = Number.parseInt(singleMatch[1]!, 10);
  const m = singleMatch[2] ? Number.parseInt(singleMatch[2], 10) : 0;

  // Look for explicit duration like 90p, 60 phút, 1.5h, 2 tiếng
  let durationMin: number | null = null;
  const durMinMatch = /\b(\d{2,3})\s*(?:p|ph|phut|phút|min)\b/i.exec(line);
  if (durMinMatch) {
    durationMin = Number.parseInt(durMinMatch[1]!, 10);
  } else {
    const durHourMatch = /\b(\d(?:[.,]5)?)\s*(?:tieng|tiếng|gio|giờ)\b/i.exec(line);
    if (durHourMatch) {
      durationMin = Math.round(
        Number.parseFloat(durHourMatch[1]!.replace(",", ".")) * 60,
      );
    }
  }

  return {
    startTimeHm: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`,
    durationMin,
    matchedRaw: singleMatch[0],
  };
}

function parseVietnameseMoneyVnd(line: string): {
  readonly amount: number;
  readonly matchedRaw: string;
} | null {
  const endBoundary = "(?=$|[\\s.,;:!?)\\}\\]\"'])";

  // 1. Millions: 1.5tr, 2tr, 1,2 triệu
  const trMatch = new RegExp(
    `\\b(\\d+(?:[.,]\\d{1,2})?)\\s*(?:tr|triệu|trieu)${endBoundary}`,
    "i",
  ).exec(line);
  if (trMatch) {
    const val = Number.parseFloat(trMatch[1]!.replace(",", "."));
    const amount = Math.round(val * 1_000_000);
    if (amount >= 1_000 && amount <= 500_000_000) {
      return { amount, matchedRaw: trMatch[0] };
    }
  }

  // 2. Thousands shorthand: 35k, 45.5k, 120K, 50nghin
  const kMatch = new RegExp(
    `\\b(\\d+(?:[.,]\\d{1,2})?)\\s*(?:k|nghìn|nghin|ngàn|ngan)${endBoundary}`,
    "i",
  ).exec(line);
  if (kMatch) {
    const val = Number.parseFloat(kMatch[1]!.replace(",", "."));
    const amount = Math.round(val * 1_000);
    if (amount >= 1_000 && amount <= 500_000_000) {
      return { amount, matchedRaw: kMatch[0] };
    }
  }

  // 3. Formatted or explicit VND: 45.000đ, 45,000 vnd, 50000d (Unicode-safe boundary after đ)
  const vndMatch = new RegExp(
    `\\b(\\d{1,3}(?:[.,]\\d{3})+|\\d{4,9})\\s*(?:đồng|dong|vnđ|vnd|đ|d)${endBoundary}`,
    "i",
  ).exec(line);
  if (vndMatch) {
    const digits = vndMatch[1]!.replace(/[.,]/g, "");
    const amount = Number.parseInt(digits, 10);
    if (amount >= 1_000 && amount <= 500_000_000) {
      return { amount, matchedRaw: vndMatch[0] };
    }
  }

  return null;
}

function inferExpenseCategory(line: string): ChatExpenseCategory {
  const lower = stripVietnameseTones(line);
  if (
    /\b(ca phe|cafe|coffee|tra sua|highland|phuc long|matcha|bac xiu|latte)\b/.test(
      lower,
    )
  ) {
    return "coffee";
  }
  if (
    /\b(xang|gui xe|grab|be|xanh sm|xe buyt|bus|sua xe|rua xe|ve xe)\b/.test(
      lower,
    )
  ) {
    return "transport";
  }
  if (
    /\b(sach|in an|photo|giao trinh|tai lieu|vo|but|khoa hoc|hoc phi|udemy)\b/.test(
      lower,
    )
  ) {
    return "study";
  }
  if (
    /\b(an|com|pho|bun|banh mi|mi tom|trua|sang|toi|lau|nuong|do an|tra da|nuoc suoi|sieu thi|snack)\b/.test(
      lower,
    )
  ) {
    return "food";
  }
  return "living";
}

function inferTimeBlockCategory(line: string): TimeBlockCategory {
  const lower = stripVietnameseTones(line);
  if (/\b(code|lap trinh|react|typescript|rust|sql|dsa|bug|deploy|dev|api)\b/.test(lower)) {
    return "code";
  }
  if (/\b(day them|gia su|soan giao an|cham bai)\b/.test(lower)) {
    return "tutoring";
  }
  if (/\b(gym|tap|chay bo|ngu|don phong|di cho|ca phe|nghi ngoi)\b/.test(lower)) {
    return "life";
  }
  return "study";
}

function inferSnippetTag(langHint: string, body: string): CodeTechTag {
  const combined = `${langHint} ${body}`.toLowerCase();
  if (combined.includes("rust") || combined.includes("cargo") || langHint === "rs") {
    return "Rust";
  }
  if (
    combined.includes("sql") ||
    combined.includes("postgres") ||
    combined.includes("drizzle") ||
    combined.includes("hono")
  ) {
    return "SQL/Backend";
  }
  if (
    combined.includes("react") ||
    combined.includes("jsx") ||
    combined.includes("tsx") ||
    combined.includes("pwa") ||
    combined.includes("tailwind")
  ) {
    return "React/PWA";
  }
  if (
    combined.includes("dsa") ||
    combined.includes("binary search") ||
    combined.includes("dp") ||
    combined.includes("dijkstra") ||
    combined.includes("bfs") ||
    combined.includes("dfs")
  ) {
    return "DSA";
  }
  return "TypeScript";
}

function cleanExpenseNote(line: string, matchedMoney: string): string {
  const stripped = line
    .replace(matchedMoney, " ")
    .replace(
      /\b(?:chi|mua|trả|tra|hết|het|tốn|ton|hôm qua|hom qua|hôm nay|hom nay|ngày mai|ngay mai)\b/gi,
      " ",
    )
    .replace(/^[-•*\s:,]+|[-•*\s:,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > 0 ? stripped : line.trim();
}

/**
 * 0ms Offline Fast-Path Parser.
 * Extracts structured `ChatProposedAction[]` locally with ZERO network calls & ZERO AI tokens.
 */
export function parseOfflineFastPath(
  rawText: string,
  context: Pick<
    ChatSsotContext,
    "todayDateKey" | "tutoringClassesAllowlist" | "coursesAllowlist"
  >,
): ChatProposedAction[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // Skip analytical questions — let LLM answer those
  if (trimmed.endsWith("?") && !/```/.test(trimmed)) {
    const lowerQ = stripVietnameseTones(trimmed);
    if (
      /\b(bao nhieu|khi nao|tai sao|co trung|con no|thong ke|tong ket)\b/.test(
        lowerQ,
      )
    ) {
      return [];
    }
  }

  const actions: ChatProposedAction[] = [];

  // 1. Fenced code block -> `save_codelab_snippet`
  const codeBlockMatch = /```([a-zA-Z0-9_+-]*)\n([\s\S]+?)```/.exec(trimmed);
  if (codeBlockMatch) {
    const langHint = (codeBlockMatch[1] ?? "").trim().toLowerCase();
    const code = (codeBlockMatch[2] ?? "").trim();
    const beforeFence = trimmed.slice(0, codeBlockMatch.index).trim();
    const firstLine = beforeFence.split(/\r?\n/)[0]?.trim() ?? "";
    const title =
      firstLine.replace(/^(?:lưu|luu|snippet|bug|note)[:\s-]*/i, "").trim() ||
      `Snippet ${langHint || "code"}`;
    const afterFence = trimmed
      .slice(codeBlockMatch.index + codeBlockMatch[0].length)
      .trim();
    if (code.length > 0) {
      actions.push({
        type: "save_codelab_snippet",
        techTag: inferSnippetTag(langHint, `${title} ${code}`),
        title: title.slice(0, 240),
        solution: (afterFence || beforeFence || "Ghi chú nhanh từ Fast-Path").slice(
          0,
          4000,
        ),
        code: code.slice(0, 20_000),
      });
      return actions;
    }
  }

  const lines = trimmed
    .split(/\r?\n|;/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  for (const line of lines) {
    if (actions.length >= 10) break;
    const normalized = stripVietnameseTones(line);
    const dateKey = resolveRelativeDateKey(line, context.todayDateKey);

    // 2. Tutoring session match (explicit "dạy" / "dạy bù" + student name in allowlist + time)
    if (/\b(day|day bu|day them|lich day)\b/.test(normalized)) {
      const timeInfo = parseTimeRangeOrSingle(line);
      const matchedClass = context.tutoringClassesAllowlist.find((cls) => {
        const studentNorm = stripVietnameseTones(cls.studentName);
        const tokens = studentNorm.split(/\s+/).filter((t) => t.length >= 2);
        return (
          normalized.includes(studentNorm) ||
          tokens.some((tok) => new RegExp(`\\b${tok}\\b`).test(normalized))
        );
      });

      if (timeInfo && matchedClass) {
        const isMakeup = /\b(day bu|bu)\b/.test(normalized);
        const mode = /\bonline\b/.test(normalized)
          ? "Online"
          : /\boffline\b/.test(normalized)
            ? "Offline"
            : matchedClass.mode;
        actions.push({
          type: "schedule_tutoring_session",
          classId: matchedClass.id,
          dateKey,
          startTimeHm: timeInfo.startTimeHm,
          durationMin: Math.max(
            30,
            Math.min(240, timeInfo.durationMin ?? 90),
          ),
          mode,
          status: isMakeup ? "makeup_pending" : "scheduled",
          topic: `${isMakeup ? "Dạy bù" : "Buổi học"} ${matchedClass.subject}`,
        });
        continue;
      }
    }

    // 3. Academic deadline / exam line
    if (
      /\b(deadline|nop bai|bai tap lon|btl|thi cuoi ky|thi giua ky|kiem tra|do an)\b/.test(
        normalized,
      ) &&
      context.coursesAllowlist.length > 0
    ) {
      const matchedCourse =
        context.coursesAllowlist.find((c) => {
          const courseNorm = stripVietnameseTones(c.name);
          const words = courseNorm.split(/\s+/).filter((w) => w.length >= 3);
          return (
            normalized.includes(courseNorm) ||
            words.filter((w) => normalized.includes(w)).length >= 2
          );
        }) ?? context.coursesAllowlist[0]!;

      const isExam = /\b(thi|kiem tra|midterm|final)\b/.test(normalized);
      const timeInfo = parseTimeRangeOrSingle(line);
      const dueTime = timeInfo?.startTimeHm ?? "23:59";
      actions.push({
        type: "create_academic_deadline",
        courseId: matchedCourse.id,
        kind: isExam ? "exam" : "assignment",
        title: line.slice(0, 240),
        dueDateIso: `${dateKey}T${dueTime}:00+07:00`,
        subtasks: [],
      });
      continue;
    }

    // 4. Expense line (money detected & not a time-only line)
    const money = parseVietnameseMoneyVnd(line);
    if (money) {
      const category = inferExpenseCategory(line);
      const note = cleanExpenseNote(line, money.matchedRaw);
      actions.push({
        type: "log_expense",
        amount: money.amount,
        category,
        note: note.slice(0, 400),
        dateKey,
      });
      continue;
    }

    // 5. Time block line (time HH:mm or HHhMM + non-empty task description)
    const timeInfo = parseTimeRangeOrSingle(line);
    if (timeInfo) {
      const title = line
        .replace(timeInfo.matchedRaw, " ")
        .replace(/\b\d{2,3}\s*(?:p|ph|phut|phút|min)\b/gi, " ")
        .replace(/\b(?:hôm nay|hom nay|ngày mai|ngay mai|thứ\s*[2-7]|t[2-7]|lịch|lich)\b/gi, " ")
        .replace(/^[-•*\s:,]+|[-•*\s:,]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();

      if (title.length >= 2) {
        actions.push({
          type: "create_time_block",
          title: title.slice(0, 240),
          dateKey,
          startTimeHm: timeInfo.startTimeHm,
          durationMin: Math.max(15, Math.min(360, timeInfo.durationMin ?? 60)),
          category: inferTimeBlockCategory(line),
        });
        continue;
      }
    }
  }

  return actions;
}
