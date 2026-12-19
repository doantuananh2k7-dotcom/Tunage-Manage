import {
  formatDateKeyShortVN,
  formatDateKeyWithWeekdayVN,
  formatVnd,
  getCurrentTimeMinutesVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import type { LiveChatDataSnapshot } from "./ssot-context";

/* ============================================================================
 * Tanage TA-Bot — 0ms Offline Proactive Briefing Engine (`proactive-briefing.ts`)
 * Pure derivation from local Tanage state — 0ms latency, 0 AI tokens, works offline.
 *
 * 4 Priority Domains:
 * 1. Upcoming tutoring session (<= 60 min) & makeup_pending sessions
 * 2. Tutoring classes reaching tuition cycle (`taughtInCycle >= cycleLength` or `unpaidAmount > 0`)
 * 3. Urgent Academics (`Absence Guard`: `absentCount >= maxAllowedAbsences - 1` & `Deadline < 48h`)
 * 4. Daily Budget (>= 85% `dailyBudget`) & Data Safety (unsynced outbox / periodic JSON backup)
 * ========================================================================== */

export type BriefingSeverity = "urgent" | "warning" | "info";
export type BriefingCategory =
  | "tutoring_upcoming"
  | "tutoring_tuition"
  | "academics_urgent"
  | "budget_data_safety";

export type BriefingActionKind =
  | { readonly type: "ask_ai"; readonly label: string; readonly prompt: string }
  | {
      readonly type: "complete_tutoring_session";
      readonly label: string;
      readonly sessionId: string;
    }
  | {
      readonly type: "copy_zalo_tuition";
      readonly label: string;
      readonly classId: string;
      readonly reportText: string;
    }
  | {
      readonly type: "collect_tuition";
      readonly label: string;
      readonly classId: string;
      readonly monthKey: string;
    }
  | {
      readonly type: "open_settings_section";
      readonly label: string;
      readonly section: "backup" | "sync";
    };

export interface ProactiveBriefingCard {
  readonly id: string;
  readonly category: BriefingCategory;
  readonly severity: BriefingSeverity;
  readonly priorityScore: number;
  readonly badge: string;
  readonly title: string;
  readonly detail: string;
  readonly primaryAction: BriefingActionKind;
  readonly secondaryAction?: BriefingActionKind;
}

export interface ProactiveBriefingInput {
  readonly snapshot: LiveChatDataSnapshot;
  readonly pendingSyncCount: number;
  readonly quarantinedSyncCount: number;
  readonly lastBackupExportedAtMs?: number | null;
}

export function formatZaloTuitionReport(input: {
  readonly studentName: string;
  readonly subject: string;
  readonly taughtInCycle: number;
  readonly cycleLength: number;
  readonly feePerSession: number;
  readonly unpaidAmount: number;
  readonly todayDateKey: string;
}): string {
  const dateStr = formatDateKeyShortVN(input.todayDateKey);
  return [
    `Chào anh/chị phụ huynh em ${input.studentName},`,
    `Em xin gửi tổng hợp học phí môn ${input.subject} tính đến ngày ${dateStr}:`,
    `- Số buổi đã học trong chu kỳ: ${input.taughtInCycle}/${input.cycleLength} buổi`,
    `- Học phí mỗi buổi: ${formatVnd(input.feePerSession)}`,
    `- Tổng học phí chu kỳ này: ${formatVnd(input.unpaidAmount)}`,
    `Anh/chị kiểm tra giúp em nhé. Em cảm ơn anh/chị nhiều ạ!`,
  ].join("\n");
}

const BACKUP_REMINDER_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function buildProactiveBriefingCards(
  input: ProactiveBriefingInput,
): readonly ProactiveBriefingCard[] {
  const { snapshot, pendingSyncCount, quarantinedSyncCount } = input;
  const nowMs = snapshot.nowDate.getTime();
  const nowMin = getCurrentTimeMinutesVN(snapshot.nowDate);
  const cards: ProactiveBriefingCard[] = [];

  const classMap = new Map(
    snapshot.tutoringClasses
      .filter((c) => c.deletedAt === null)
      .map((c) => [c.id, c]),
  );

  // 1. Upcoming Tutoring Session (<= 60 min) OR Makeup Pending sessions
  const upcomingWithin60m = snapshot.tutoringSessions
    .filter((s) => {
      if (s.deletedAt !== null || s.status === "completed") return false;
      if (s.dateKey !== snapshot.todayDateKey) return false;
      const startMin = parseHmToMinutes(s.startTimeHm);
      const diff = startMin - nowMin;
      return diff >= -15 && diff <= 60;
    })
    .sort((a, b) => a.startTimeHm.localeCompare(b.startTimeHm));

  const makeupPending = snapshot.tutoringSessions
    .filter((s) => s.deletedAt === null && s.status === "makeup_pending")
    .sort((a, b) => `${a.dateKey}${a.startTimeHm}`.localeCompare(`${b.dateKey}${b.startTimeHm}`));

  if (upcomingWithin60m.length > 0) {
    const nextSes = upcomingWithin60m[0]!;
    const cls = classMap.get(nextSes.classId);
    const startMin = parseHmToMinutes(nextSes.startTimeHm);
    const minsLeft = Math.max(0, startMin - nowMin);
    const studentLabel = cls ? `${cls.studentName} (${cls.subject})` : nextSes.topic;

    cards.push({
      id: `brief-upcoming-${nextSes.id}`,
      category: "tutoring_upcoming",
      severity: "urgent",
      priorityScore: 100,
      badge: minsLeft === 0 ? "Đang diễn ra" : `Còn ${minsLeft} phút`,
      title: `Ca dạy ${nextSes.startTimeHm}: ${studentLabel}`,
      detail: `Hình thức ${nextSes.mode} • ${nextSes.durationMin}p${makeupPending.length > 0 ? ` · Còn ${makeupPending.length} buổi chờ dạy bù.` : "."}`,
      primaryAction: {
        type: "complete_tutoring_session",
        label: "Chốt ca ngay",
        sessionId: nextSes.id,
      },
      secondaryAction: {
        type: "ask_ai",
        label: "Hỏi AI tìm khe bù",
        prompt: `Tìm khe trống trong 7 ngày tới không trùng lịch học đại học để xếp lịch bù cho lớp ${cls?.studentName ?? studentLabel}.`,
      },
    });
  } else if (makeupPending.length > 0) {
    const firstMakeup = makeupPending[0]!;
    const cls = classMap.get(firstMakeup.classId);
    const studentLabel = cls?.studentName ?? "học viên";
    cards.push({
      id: `brief-makeup-${firstMakeup.id}`,
      category: "tutoring_upcoming",
      severity: "warning",
      priorityScore: 86,
      badge: `${makeupPending.length} buổi chờ bù`,
      title: `Chưa chốt lịch dạy bù cho ${studentLabel}`,
      detail: `Lịch tạm: ${firstMakeup.startTimeHm} ${formatDateKeyWithWeekdayVN(firstMakeup.dateKey)}. Nhờ TA-Bot tìm khe trống không đụng TKB đại học.`,
      primaryAction: {
        type: "ask_ai",
        label: "Tìm khe trống bù",
        prompt: `Hãy kiểm tra freeSlots14d và đề xuất dời/xếp lịch dạy bù cho ca ${firstMakeup.id} (${studentLabel}) vào khung giờ trống không trùng lịch học đại học.`,
      },
    });
  }

  // 2. Tutoring Classes Due for Tuition Collection
  const dueClasses = snapshot.tutoringClasses
    .filter(
      (c) =>
        c.deletedAt === null &&
        (c.taughtInCycle >= c.cycleLength || c.unpaidAmount > 0),
    )
    .sort((a, b) => {
      const aCycleReached = a.taughtInCycle >= a.cycleLength ? 1 : 0;
      const bCycleReached = b.taughtInCycle >= b.cycleLength ? 1 : 0;
      if (aCycleReached !== bCycleReached) return bCycleReached - aCycleReached;
      return b.unpaidAmount - a.unpaidAmount;
    });

  if (dueClasses.length > 0) {
    const topCls = dueClasses[0]!;
    const reachedCycle = topCls.taughtInCycle >= topCls.cycleLength;
    const reportText = formatZaloTuitionReport({
      studentName: topCls.studentName,
      subject: topCls.subject,
      taughtInCycle: topCls.taughtInCycle,
      cycleLength: topCls.cycleLength,
      feePerSession: topCls.feePerSession,
      unpaidAmount: topCls.unpaidAmount,
      todayDateKey: snapshot.todayDateKey,
    });

    cards.push({
      id: `brief-tuition-${topCls.id}`,
      category: "tutoring_tuition",
      severity: reachedCycle ? "urgent" : "warning",
      priorityScore: reachedCycle ? 94 : 78,
      badge: reachedCycle ? "Đến kỳ thu phí" : "Học phí chờ thu",
      title: `${topCls.studentName}: ${formatVnd(topCls.unpaidAmount)}`,
      detail: `Đã dạy ${topCls.taughtInCycle}/${topCls.cycleLength} buổi (${topCls.subject})${dueClasses.length > 1 ? ` · Tổng ${dueClasses.length} lớp có học phí chờ thu.` : "."}`,
      primaryAction: {
        type: "copy_zalo_tuition",
        label: "Chép báo cáo Zalo",
        classId: topCls.id,
        reportText,
      },
      secondaryAction:
        topCls.unpaidAmount > 0
          ? {
              type: "collect_tuition",
              label: "Gạch nợ",
              classId: topCls.id,
              monthKey: snapshot.currentMonthKey,
            }
          : undefined,
    });
  }

  // 3. Urgent Academics: Absence Guard (`absentCount >= maxAllowedAbsences - 1`) & Deadline < 48h
  const riskyCourses = snapshot.courses
    .filter(
      (c) =>
        c.deletedAt === null &&
        c.absentCount >= Math.max(0, c.maxAllowedAbsences - 1),
    )
    .sort(
      (a, b) =>
        a.maxAllowedAbsences -
        a.absentCount -
        (b.maxAllowedAbsences - b.absentCount),
    );

  const deadlinesWithin48h = snapshot.deadlines
    .filter((d) => {
      if (d.deletedAt !== null || d.status !== "pending") return false;
      const dueMs = Date.parse(d.dueDate);
      if (Number.isNaN(dueMs)) return false;
      const diffMs = dueMs - nowMs;
      return diffMs <= 48 * 60 * 60 * 1000;
    })
    .sort((a, b) => Date.parse(a.dueDate) - Date.parse(b.dueDate));

  if (riskyCourses.length > 0 || deadlinesWithin48h.length > 0) {
    const topCourse = riskyCourses[0];
    const topDeadline = deadlinesWithin48h[0];
    const isDangerAbsence =
      topCourse && topCourse.absentCount >= topCourse.maxAllowedAbsences;

    if (topCourse && (isDangerAbsence || !topDeadline)) {
      const remaining = Math.max(
        0,
        topCourse.maxAllowedAbsences - topCourse.absentCount,
      );
      cards.push({
        id: `brief-absence-${topCourse.id}`,
        category: "academics_urgent",
        severity: "urgent",
        priorityScore: isDangerAbsence ? 96 : 88,
        badge: isDangerAbsence ? "Nguy cơ cấm thi" : "Absence Guard",
        title: `${topCourse.name}: đã nghỉ ${topCourse.absentCount}/${topCourse.maxAllowedAbsences} buổi`,
        detail:
          remaining === 0
            ? "Đã chạm trần số buổi nghỉ tối đa! Tuyệt đối không nghỉ thêm buổi nào."
            : `Chỉ còn tối đa ${remaining} buổi nghỉ trước ngưỡng cấm thi.${deadlinesWithin48h.length > 0 ? ` Ngoài ra có ${deadlinesWithin48h.length} hạn nộp < 48h.` : ""}`,
        primaryAction: {
          type: "ask_ai",
          label: "Hỏi AI rà soát học vụ",
          prompt: `Rà soát tình trạng chuyên cần các môn sắp chạm ngưỡng cấm thi và các deadline trong 48 giờ tới, rồi gợi ý kế hoạch học hợp lý.`,
        },
      });
    } else if (topDeadline) {
      const hoursLeft = Math.round(
        (Date.parse(topDeadline.dueDate) - nowMs) / (60 * 60 * 1000),
      );
      const badge =
        hoursLeft <= 0
          ? "Đã quá hạn"
          : hoursLeft < 24
            ? `Còn ${hoursLeft} giờ`
            : "Hạn < 48 giờ";
      cards.push({
        id: `brief-deadline-${topDeadline.id}`,
        category: "academics_urgent",
        severity: "urgent",
        priorityScore: hoursLeft <= 24 ? 95 : 85,
        badge,
        title: `${topDeadline.kind === "exam" ? "Kỳ thi" : "Deadline"}: ${topDeadline.title}`,
        detail: `Môn ${topDeadline.courseName} • Tiến độ ${topDeadline.subtasks.filter((s) => s.done).length}/${topDeadline.subtasks.length} bước.`,
        primaryAction: {
          type: "ask_ai",
          label: "Nhờ AI chia lịch ôn",
          prompt: `Lập lịch học vào các khe trống trước hạn "${topDeadline.title}" (${topDeadline.courseName}) để hoàn thành kịp tiến độ.`,
        },
      });
    }
  }

  // 4. Daily Budget (>= 85%) & Data Safety (offline outbox / periodic backup)
  const todaySpent = snapshot.expenses
    .filter((e) => e.deletedAt === null && e.dateKey === snapshot.todayDateKey)
    .reduce((sum, e) => sum + e.amount, 0);
  const dailyBudget = snapshot.vitalsToday.dailyBudget;
  const budgetRatio = dailyBudget > 0 ? todaySpent / dailyBudget : 0;

  if (dailyBudget > 0 && budgetRatio >= 0.85) {
    const pct = Math.round(budgetRatio * 100);
    cards.push({
      id: `brief-budget-${snapshot.todayDateKey}`,
      category: "budget_data_safety",
      severity: pct >= 100 ? "urgent" : "warning",
      priorityScore: pct >= 100 ? 84 : 74,
      badge: `Ngân sách ${pct}%`,
      title: `Hôm nay đã chi ${formatVnd(todaySpent)} / ${formatVnd(dailyBudget)}`,
      detail:
        pct >= 100
          ? `Đã vượt hạn mức ngày ${formatVnd(todaySpent - dailyBudget)}. Cần thắt chặt chi tiêu phần còn lại trong ngày.`
          : `Còn lại ${formatVnd(Math.max(0, dailyBudget - todaySpent))} trong hạn mức ngày hôm nay.`,
      primaryAction: {
        type: "ask_ai",
        label: "Phân tích chi tiêu",
        prompt:
          "Phân tích nhanh các khoản chi hôm nay và tháng này của mình, chỉ ra nhóm nào đang tốn nhiều nhất.",
      },
    });
  } else if (quarantinedSyncCount > 0 || pendingSyncCount > 0) {
    cards.push({
      id: "brief-sync-outbox",
      category: "budget_data_safety",
      severity: quarantinedSyncCount > 0 ? "urgent" : "info",
      priorityScore: quarantinedSyncCount > 0 ? 82 : 64,
      badge: quarantinedSyncCount > 0 ? "Lỗi đồng bộ" : "Chờ đồng bộ",
      title:
        quarantinedSyncCount > 0
          ? `${quarantinedSyncCount} thay đổi bị cách ly cần xử lý`
          : `${pendingSyncCount} thay đổi ngoại tuyến chưa đồng bộ`,
      detail:
        "Kiểm tra trạng thái đồng bộ Cloud hoặc xuất bản sao lưu JSON dự phòng để an toàn dữ liệu.",
      primaryAction: {
        type: "open_settings_section",
        label: "Mở Đồng bộ",
        section: "sync",
      },
      secondaryAction: {
        type: "open_settings_section",
        label: "Sao lưu JSON",
        section: "backup",
      },
    });
  } else if (
    input.lastBackupExportedAtMs === null ||
    (typeof input.lastBackupExportedAtMs === "number" &&
      nowMs - input.lastBackupExportedAtMs >= BACKUP_REMINDER_AGE_MS)
  ) {
    cards.push({
      id: "brief-backup-reminder",
      category: "budget_data_safety",
      severity: "info",
      priorityScore: 50,
      badge: "An toàn dữ liệu",
      title: "Nên xuất bản sao lưu JSON định kỳ",
      detail:
        "Lưu một bản sao lưu toàn bộ lịch học, gia sư và chi tiêu về thiết bị chỉ trong 1 chạm.",
      primaryAction: {
        type: "open_settings_section",
        label: "Mở Sao lưu JSON",
        section: "backup",
      },
    });
  }

  return cards.sort((a, b) => b.priorityScore - a.priorityScore);
}
