import { flushSync } from "react-dom";

export type TabId = "routine" | "schedule" | "academics" | "tutoring";

export interface TabDefinition {
  readonly id: TabId;
  readonly label: string;
  readonly shortLabel: string;
  readonly ariaLabel: string;
  readonly subtitle: string;
}

export const TABS: readonly TabDefinition[] = [
  {
    id: "routine",
    label: "Nhịp sống",
    shortLabel: "Nhịp sống",
    ariaLabel: "Chuyển sang mục Nhịp sống",
    subtitle: "Chi tiêu, sức khỏe và tập trung hằng ngày",
  },
  {
    id: "schedule",
    label: "Lịch trình",
    shortLabel: "Lịch trình",
    ariaLabel: "Chuyển sang mục Lịch trình",
    subtitle: "Bảng thời gian tổng hợp theo từng ngày",
  },
  {
    id: "academics",
    label: "Học vụ",
    shortLabel: "Học vụ",
    ariaLabel: "Chuyển sang mục Học vụ",
    subtitle: "Thời khóa biểu, deadline, kỳ thi và GPA",
  },
  {
    id: "tutoring",
    label: "Dạy thêm",
    shortLabel: "Dạy thêm",
    ariaLabel: "Chuyển sang mục Dạy thêm",
    subtitle: "Lớp học, lịch dạy, giáo án và học phí",
  },
] as const;

const VALID_TAB_SET = new Set<string>(TABS.map((tab) => tab.id));

export function isValidTabId(value: string | null): value is TabId {
  return value !== null && VALID_TAB_SET.has(value);
}

export function normalizeLegacyTabId(value: string | null): TabId {
  if (value === "codelab") return "schedule";
  if (isValidTabId(value)) return value;
  return "routine";
}

export function parseTabFromSearch(search: string): TabId {
  const params = new URLSearchParams(search);
  return normalizeLegacyTabId(params.get("tab"));
}

export function buildTabUrl(tab: TabId): string {
  const url = new URL(window.location.href);
  url.searchParams.set("tab", tab);
  return `${url.pathname}?${url.searchParams.toString()}${url.hash}`;
}

export interface SafeViewTransitionOptions {
  readonly scrollContainer: HTMLElement | null;
  readonly scrollTopMap: Record<TabId, number>;
  readonly fromTab: TabId;
  readonly toTab: TabId;
  readonly commitTabChange: () => void;
}

export function safeStartViewTransition({
  scrollContainer,
  scrollTopMap,
  fromTab,
  toTab,
  commitTabChange,
}: SafeViewTransitionOptions): void {
  if (scrollContainer) {
    scrollTopMap[fromTab] = scrollContainer.scrollTop;
  }

  const restoreTargetScroll = () => {
    if (scrollContainer) {
      scrollContainer.scrollTop = scrollTopMap[toTab] ?? 0;
    }
  };

  const prefersReducedMotion =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (
    !prefersReducedMotion &&
    typeof document.startViewTransition === "function"
  ) {
    const transition = document.startViewTransition(() => {
      flushSync(commitTabChange);
      restoreTargetScroll();
    });
    transition.finished.catch(() => {});
    return;
  }

  flushSync(commitTabChange);
  restoreTargetScroll();
}
