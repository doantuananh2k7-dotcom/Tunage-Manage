import type { PillarTabId } from "../../../shared/contracts";

/* ============================================================================
 * Tab-Aware Initial Suggestion Chips (Divided into 2 Clear Groups):
 *   1. Hỏi số liệu (SSOT Data & Analytics Q&A)
 *   2. Tạo nhanh (Quick Draft Action Proposals)
 * ========================================================================== */

export interface ChatSuggestionChip {
  readonly label: string;
  readonly prompt: string;
}

export interface TabSuggestionGroups {
  readonly analytics: readonly ChatSuggestionChip[];
  readonly quickCreate: readonly ChatSuggestionChip[];
}

export const SUGGESTION_CHIPS_BY_TAB: Readonly<
  Record<PillarTabId, TabSuggestionGroups>
> = {
  routine: {
    analytics: [
      {
        label: "Chi tiêu hôm nay & tháng này",
        prompt:
          "Tổng kết chi tiêu hôm nay và tháng này của mình, còn bao nhiêu trong hạn mức ngày?",
      },
      {
        label: "Kiểm tra lịch trùng 7 ngày tới",
        prompt:
          "Kiểm tra giúp mình xem 7 ngày tới có cặp lịch nào bị trùng giờ không và gợi ý giờ trống.",
      },
    ],
    quickCreate: [
      {
        label: "Ghi nhanh khoản chi tiêu",
        prompt: "Ghi khoản chi hôm nay: cà phê 45k và ăn trưa 40k.",
      },
      {
        label: "Xếp block tự học tối nay",
        prompt:
          "Tìm khung giờ trống tối nay và đề xuất 1 time block 90 phút để tự học.",
      },
    ],
  },
  schedule: {
    analytics: [
      {
        label: "Tìm khe trống 14 ngày tới",
        prompt:
          "Liệt kê các khe giờ trống đẹp nhất trong 7 ngày tới không trùng lịch học đại học và dạy thêm.",
      },
      {
        label: "Rà soát xung đột lịch",
        prompt:
          "Mình có lịch nào đang bị trùng giờ không? Nếu có hãy đề xuất dời sang khung giờ trống.",
      },
    ],
    quickCreate: [
      {
        label: "Tạo khung giờ Code Lab",
        prompt:
          "Tạo 1 khung giờ code 90 phút vào khe trống sớm nhất ngày mai để ôn luyện lập trình.",
      },
      {
        label: "Xếp lịch học & ôn thi",
        prompt:
          "Đề xuất tạo 2 khung giờ tự học cho các deadline sắp tới vào ngày mai.",
      },
    ],
  },
  academics: {
    analytics: [
      {
        label: "Kiểm tra Absence Guard cấm thi",
        prompt:
          "Rà soát các môn học đang sát ngưỡng cấm thi và mình còn được nghỉ bao nhiêu buổi mỗi môn?",
      },
      {
        label: "Deadline & kỳ thi sắp tới",
        prompt:
          "Liệt kê các deadline đồ án và kỳ thi sắp đến hạn kèm tiến độ subtasks hiện tại.",
      },
    ],
    quickCreate: [
      {
        label: "Nhập thời khóa biểu chính thức",
        prompt:
          "Hãy hướng dẫn hoặc nhập thời khóa biểu đại học chính thức giúp mình (mã môn, tên môn, thứ, tiết/giờ, phòng, giảng viên).",
      },
      {
        label: "Tạo deadline bài tập lớn",
        prompt:
          "Đề xuất tạo 1 deadline bài tập lớn cho môn học gần nhất kèm 4 bước subtasks cụ thể.",
      },
    ],
  },
  codelab: {
    analytics: [
      {
        label: "Flashcards đến hạn ôn tập",
        prompt:
          "Thống kê số lượng flashcards Code Lab đang đến hạn ôn theo từng chủ đề và tiến độ skill tracks.",
      },
      {
        label: "Tài liệu đọc sau còn tồn",
        prompt:
          "Liệt kê các tài liệu readingLinks chưa đọc gần đây và gợi ý 1 block 45 phút để đọc.",
      },
    ],
    quickCreate: [
      {
        label: "Lưu Snippet sửa lỗi nhanh",
        prompt:
          "Tạo 1 bản nháp snippet TypeScript về cách chống race-condition bằng AbortController.",
      },
      {
        label: "Xếp block luyện DSA 60p",
        prompt:
          "Tìm khe trống gần nhất để tạo 1 khung giờ code 60 phút luyện tập DSA.",
      },
    ],
  },
  tutoring: {
    analytics: [
      {
        label: "Doanh thu & lớp đến kỳ học phí",
        prompt:
          "Tổng hợp doanh thu thực thu tháng này, tổng học phí chờ thu và các lớp đã/sắp đến chu kỳ thu phí.",
      },
      {
        label: "Ca dạy tuần này & lịch chờ bù",
        prompt:
          "Cho mình xem lịch dạy thêm sắp tới và các ca đang ở trạng thái chờ dạy bù (makeup_pending).",
      },
    ],
    quickCreate: [
      {
        label: "Tìm khe trống xếp dạy bù",
        prompt:
          "Tìm khe trống không trùng TKB đại học để đề xuất xếp lịch dạy bù cho ca đang chờ bù.",
      },
      {
        label: "Lên lịch ca dạy phát sinh",
        prompt:
          "Đề xuất xếp thêm 1 ca dạy 90 phút vào khe trống đẹp nhất cuối tuần này.",
      },
    ],
  },
};

export function getSuggestionChipsForTab(tab: PillarTabId): TabSuggestionGroups {
  return SUGGESTION_CHIPS_BY_TAB[tab] ?? SUGGESTION_CHIPS_BY_TAB.routine;
}
