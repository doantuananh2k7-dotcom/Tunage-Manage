import type { EntityTableName } from "@/db/tanage-db";

export const tanageKeys = {
  all: ["tanage"] as const,
  routine: {
    all: ["tanage", "routine"] as const,
    overview: (dateKey: string) =>
      ["tanage", "routine", "overview", dateKey] as const,
    timeBlocksByDate: (dateKey: string) =>
      ["tanage", "routine", "timeBlocks", dateKey] as const,
    allTimeBlocks: () => ["tanage", "routine", "timeBlocks", "all"] as const,
    expensesByMonth: (monthKey: string) =>
      ["tanage", "routine", "expenses", "month", monthKey] as const,
    allExpenses: () => ["tanage", "routine", "expenses", "all"] as const,
    vitals: (dateKey: string) =>
      ["tanage", "routine", "vitals", dateKey] as const,
  },
  academics: {
    all: ["tanage", "academics"] as const,
    overview: () => ["tanage", "academics", "overview"] as const,
    courses: () => ["tanage", "academics", "courses"] as const,
    deadlines: () => ["tanage", "academics", "deadlines"] as const,
    gradePresets: () => ["tanage", "academics", "gradePresets"] as const,
  },
  codelab: {
    all: ["tanage", "codelab"] as const,
    overview: () => ["tanage", "codelab", "overview"] as const,
    flashcards: (category?: string) =>
      ["tanage", "codelab", "flashcards", category ?? "all"] as const,
    snippets: (techTag?: string) =>
      ["tanage", "codelab", "snippets", techTag ?? "all"] as const,
    skillTracks: () => ["tanage", "codelab", "skillTracks"] as const,
    readingLinks: () => ["tanage", "codelab", "readingLinks"] as const,
  },
  tutoring: {
    all: ["tanage", "tutoring"] as const,
    overview: () => ["tanage", "tutoring", "overview"] as const,
    classes: () => ["tanage", "tutoring", "classes"] as const,
    sessions: () => ["tanage", "tutoring", "sessions"] as const,
  },
  media: {
    all: ["tanage", "media"] as const,
    quota: () => ["tanage", "media", "quota"] as const,
    byParent: (parentModule: string, parentEntityId: string) =>
      ["tanage", "media", "parent", parentModule, parentEntityId] as const,
  },
} as const;

export const tanageMutationKeys = {
  routine: ["mutation", "routine"] as const,
  academics: ["mutation", "academics"] as const,
  codelab: ["mutation", "codelab"] as const,
  tutoring: ["mutation", "tutoring"] as const,
  undo: ["mutation", "undo"] as const,
} as const;

export function tableToDomainQueryKey(
  table: EntityTableName,
): readonly string[] {
  switch (table) {
    case "timeBlocks":
    case "expenses":
    case "dailyVitals":
      return tanageKeys.routine.all;
    case "courses":
    case "deadlines":
    case "gradeSimPresets":
      return tanageKeys.academics.all;
    case "flashcards":
    case "snippets":
    case "skillTracks":
    case "readingLinks":
      return tanageKeys.codelab.all;
    case "tutoringClasses":
    case "tutoringSessions":
      return tanageKeys.tutoring.all;
    case "mediaAttachments":
      return tanageKeys.media.all;
  }
}
