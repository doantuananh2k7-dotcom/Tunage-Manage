import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatSsotContext } from "../shared/contracts";
import {
  buildGroundedSystemPrompt,
  extractJsonObjectFromText,
  parseAndValidateChatOutput,
} from "../server/domain/chatProtocol";

function createSampleContext(): ChatSsotContext {
  return {
    nowIso: "2026-12-19T14:00:00+07:00",
    timezone: "Asia/Ho_Chi_Minh",
    todayDateKey: "2026-12-19",
    currentMonthKey: "2026-12",
    activeTab: "tutoring",
    tutoringClassesAllowlist: [
      {
        id: "cls_real_minh_01",
        studentName: "Minh Anh",
        subject: "Toán 12",
        feePerSession: 250_000,
        cycleLength: 8,
        taughtInCycle: 8,
        unpaidAmount: 2_000_000,
        mode: "Offline",
      },
    ],
    coursesAllowlist: [
      {
        id: "crs_real_os_01",
        name: "Hệ điều hành",
        dayOfWeek: 2,
        startTimeHm: "07:30",
        endTimeHm: "10:00",
        room: "B1-302",
        lecturer: "TS. Nguyễn Văn A",
        absentCount: 2,
        maxAllowedAbsences: 3,
      },
    ],
    timeBlockCategoriesAllowlist: ["study", "code", "tutoring", "life"],
    expenseCategoriesAllowlist: ["food", "coffee", "transport", "study", "living"],
    snippetTechTagsAllowlist: [
      "TypeScript",
      "React/PWA",
      "SQL/Backend",
      "Rust",
      "DSA",
    ],
    freeSlots14d: [
      {
        dateKey: "2026-12-20",
        startTimeHm: "14:00",
        endTimeHm: "17:00",
        durationMin: 180,
      },
    ],
    scheduleConflicts: [],
    routine: {
      timeBlocks7d: [
        {
          id: "tb_real_01",
          dateKey: "2026-12-19",
          startTimeHm: "20:00",
          durationMin: 90,
          title: "Ôn tập OS",
          category: "study",
          completed: false,
        },
      ],
      todayExpenseTotal: 85_000,
      monthExpenseTotal: 1_200_000,
      recentExpenses20: [],
    },
    tutoring: {
      sessions14d: [
        {
          id: "ses_real_01",
          classId: "cls_real_minh_01",
          studentName: "Minh Anh",
          dateKey: "2026-12-19",
          startTimeHm: "18:00",
          durationMin: 90,
          mode: "Offline",
          status: "makeup_pending",
          topic: "Tích phân",
        },
      ],
      tuitionDueClassIds: ["cls_real_minh_01"],
      monthCollectedRevenue: 4_000_000,
      totalUnpaidTuition: 2_000_000,
    },
  };
}

describe("2. ChatProtocol: Anti-Injection Prompt, 3-Layer JSON Extraction, Dynamic Allowlist Fallback & Nullish Soft Handling", () => {
  it("injects Prompt Injection defense and real SSOT allowlists into System Prompt", () => {
    const ctx = createSampleContext();
    const prompt = buildGroundedSystemPrompt(ctx);
    assert.ok(prompt.includes("DỮ LIỆU THÔ KHÔNG ĐÁNG TIN CẬY"));
    assert.ok(prompt.includes("cls_real_minh_01"));
    assert.ok(prompt.includes("crs_real_os_01"));
    assert.ok(prompt.includes("freeSlots14d"));
  });

  it("extracts JSON across all 3 layers: direct JSON, markdown fenced ```json, and outer prose with strings containing braces & escaped quotes", () => {
    // Layer 1: Direct JSON
    const layer1 = extractJsonObjectFromText('{"reply":"Trực tiếp","mood":"idle"}');
    assert.equal(layer1?.reply, "Trực tiếp");

    // Layer 2: Markdown fence
    const layer2 = extractJsonObjectFromText(
      'Dưới đây là kết quả:\n```json\n{"reply":"Trong fence","mood":"happy","proposedActions":[]}\n```\nChúc bạn học tốt!',
    );
    assert.equal(layer2?.reply, "Trong fence");

    // Layer 3: Balanced `{ ... }` scanner with nested braces & escaped quotes inside strings
    const trickyProse =
      'Lời mở đầu không phải JSON...\n{"reply":"Code mẫu: \\"{ a: { b: 1 } }\\" đã sẵn sàng!","mood":"happy","proposedActions":[{"type":"log_expense","amount":45000,"category":"coffee","note":"Cà phê \\"Highland\\"","dateKey":"2026-12-19"}]} phần đuôi dư thừa.';
    const layer3 = extractJsonObjectFromText(trickyProse);
    assert.ok(layer3);
    assert.match(String(layer3.reply), /\{ a: \{ b: 1 \} \}/);
    assert.equal((layer3.proposedActions as unknown[]).length, 1);
  });

  it("dynamically falls back hallucinated allowlist IDs to valid context IDs (0 hardcoded IDs) and drops actions when allowlist is empty", () => {
    const ctx = createSampleContext();
    const llmRaw = JSON.stringify({
      reply: "Mình đã xếp lịch cho bạn!",
      mood: "happy",
      proposedActions: [
        {
          type: "schedule_tutoring_session",
          classId: "HALLUCINATED_CLASS_999",
          dateKey: "2026-12-20",
          startTimeHm: "15:00",
          durationMin: 90,
          mode: "Online",
          status: "makeup_pending",
          topic: "Ôn đề",
        },
        {
          type: "create_academic_deadline",
          courseId: "HALLUCINATED_COURSE_888",
          kind: "exam",
          title: "Thi cuối kỳ OS",
          dueDateIso: "2026-12-25T08:00:00+07:00",
          subtasks: ["B1", "B2", "B3", "B4", "B5", "B6", "B7_SHOULD_TRIM"],
        },
      ],
      followUpChips: ["Xem lịch ngày mai"],
    });

    const parsed = parseAndValidateChatOutput(llmRaw, ctx);
    assert.equal(parsed.proposedActions.length, 2);

    const tutoringAction = parsed.proposedActions[0];
    assert.equal(tutoringAction?.type, "schedule_tutoring_session");
    if (tutoringAction?.type === "schedule_tutoring_session") {
      assert.equal(tutoringAction.classId, "cls_real_minh_01");
    }

    const deadlineAction = parsed.proposedActions[1];
    assert.equal(deadlineAction?.type, "create_academic_deadline");
    if (deadlineAction?.type === "create_academic_deadline") {
      assert.equal(deadlineAction.courseId, "crs_real_os_01");
      assert.equal(deadlineAction.subtasks.length, 6);
    }

    // Empty allowlist -> drops actions cleanly without inventing hardcoded IDs
    const emptyCtx: ChatSsotContext = {
      ...ctx,
      tutoringClassesAllowlist: [],
      coursesAllowlist: [],
    };
    const parsedEmpty = parseAndValidateChatOutput(llmRaw, emptyCtx);
    assert.equal(parsedEmpty.proposedActions.length, 0);
  });

  it("handles nullish optional fields from LLM without dropping valid proposedActions and enforces business invariants", () => {
    const ctx = createSampleContext();
    const llmWithNulls = JSON.stringify({
      reply: null,
      mood: null,
      followUpChips: null,
      proposedActions: [
        // Valid expense
        {
          type: "log_expense",
          amount: 55_000,
          category: "Cà phê",
          note: "Cà phê sáng",
          dateKey: "2026-12-19",
        },
        // Invalid expense (negative amount) -> dropped
        {
          type: "log_expense",
          amount: -10_000,
          category: "food",
          note: "Lỗi âm",
          dateKey: "2026-12-19",
        },
        // Invalid reschedule (source === destination) -> dropped
        {
          type: "reschedule_schedule_item",
          itemKind: "time_block",
          itemId: "tb_real_01",
          fromDateKey: "2026-12-19",
          fromStartTimeHm: "20:00",
          toDateKey: "2026-12-19",
          toStartTimeHm: "20:00",
        },
        // Valid reschedule (different destination)
        {
          type: "reschedule_schedule_item",
          itemKind: "time_block",
          itemId: "tb_real_01",
          fromDateKey: "2026-12-19",
          fromStartTimeHm: "20:00",
          toDateKey: "2026-12-20",
          toStartTimeHm: "14:30",
        },
      ],
    });

    const parsed = parseAndValidateChatOutput(llmWithNulls, ctx);
    assert.ok(parsed.reply.length > 0);
    assert.equal(parsed.proposedActions.length, 2);
    assert.equal(parsed.proposedActions[0]?.type, "log_expense");
    if (parsed.proposedActions[0]?.type === "log_expense") {
      assert.equal(parsed.proposedActions[0].category, "coffee");
    }
    assert.equal(parsed.proposedActions[1]?.type, "reschedule_schedule_item");

    // Plain non-JSON response -> graceful fallback (never throws)
    const plainFallback = parseAndValidateChatOutput(
      "Hôm nay bạn đã chi 85.000đ, vẫn nằm trong hạn mức ngày.",
      ctx,
    );
    assert.equal(
      plainFallback.reply,
      "Hôm nay bạn đã chi 85.000đ, vẫn nằm trong hạn mức ngày.",
    );
    assert.deepEqual(plainFallback.proposedActions, []);
  });

  it("parses and validates full official university timetable actions (upsert_academic_course, delete_academic_course, create_tutoring_class)", () => {
    const ctx = createSampleContext();
    const llmTimetable = JSON.stringify({
      reply: "Mình đã nhập toàn bộ thời khóa biểu chính thức cho bạn!",
      mood: "happy",
      proposedActions: [
        {
          type: "upsert_academic_course",
          code: "INT2204",
          name: "Lập trình hướng đối tượng",
          dayOfWeek: "Thứ 2",
          startTimeHm: "07:00",
          endTimeHm: "09:40",
          periodLabel: "Tiết 1–3",
          room: "302-G2",
          lecturer: "TS. Nguyễn Văn A",
          bringNote: "Lớp K68-CNTT1",
          credits: 3,
          maxAllowedAbsences: 3,
        },
        {
          type: "upsert_academic_course",
          courseId: "crs_real_os_01",
          code: "INT2203",
          name: "Cấu trúc dữ liệu & Giải thuật",
          dayOfWeek: 3,
          startTimeHm: "09:50",
          endTimeHm: "11:35",
          periodLabel: "Tiết 4–5",
          room: "405-E3",
          lecturer: "PGS. Lê B",
          bringNote: "Cập nhật phòng mới",
          credits: 4,
          maxAllowedAbsences: 3,
        },
        {
          type: "delete_academic_course",
          courseId: "crs_real_os_01",
          courseName: "Hệ điều hành",
          reason: "Thay TKB mới",
        },
        {
          type: "delete_academic_course",
          courseId: "crs_fake_999",
          courseName: "Môn bịa",
        },
        {
          type: "create_tutoring_class",
          studentName: "Bảo An",
          subject: "Toán 10",
          feePerSession: 220000,
          cycleLength: 8,
          mode: "Online",
          dayOfWeek: "Thứ 5",
          startTimeHm: "19:30",
          durationMin: 90,
        },
      ],
      followUpChips: ["Kiểm tra trùng lịch"],
    });

    const parsed = parseAndValidateChatOutput(llmTimetable, ctx);
    // Fake delete dropped -> 4 valid actions remain
    assert.equal(parsed.proposedActions.length, 4);

    const a0 = parsed.proposedActions[0];
    assert.equal(a0?.type, "upsert_academic_course");
    if (a0?.type === "upsert_academic_course") {
      assert.equal(a0.courseId, undefined);
      assert.equal(a0.code, "INT2204");
      assert.equal(a0.dayOfWeek, 1); // Thứ 2 -> ISO 1
      assert.equal(a0.room, "302-G2");
      assert.equal(a0.lecturer, "TS. Nguyễn Văn A");
    }

    const a1 = parsed.proposedActions[1];
    assert.equal(a1?.type, "upsert_academic_course");
    if (a1?.type === "upsert_academic_course") {
      assert.equal(a1.courseId, "crs_real_os_01");
      assert.equal(a1.dayOfWeek, 3);
      assert.equal(a1.room, "405-E3");
    }

    const a2 = parsed.proposedActions[2];
    assert.equal(a2?.type, "delete_academic_course");
    if (a2?.type === "delete_academic_course") {
      assert.equal(a2.courseId, "crs_real_os_01");
    }

    const a3 = parsed.proposedActions[3];
    assert.equal(a3?.type, "create_tutoring_class");
    if (a3?.type === "create_tutoring_class") {
      assert.equal(a3.studentName, "Bảo An");
      assert.equal(a3.dayOfWeek, 4); // Thứ 5 -> ISO 4
      assert.equal(a3.feePerSession, 220000);
    }
  });
});
