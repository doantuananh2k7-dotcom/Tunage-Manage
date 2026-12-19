import { enqueueOutboxOp, recordUndoEntry } from "@/db/journal-ops";
import { db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  FlashcardRecord,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
} from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type { CodeTechTag } from "@/types/domain";

export interface CodelabOverviewData {
  readonly flashcards: readonly FlashcardRecord[];
  readonly snippets: readonly SnippetBugRecord[];
  readonly skillTracks: readonly SkillTrackRecord[];
  readonly readingLinks: readonly ReadingLinkRecord[];
}

export interface AddSnippetBugInput {
  readonly techTag: CodeTechTag;
  readonly title: string;
  readonly resolution: string;
  readonly code: string;
  readonly starred?: boolean;
}

function handleWriteError(error: unknown): never {
  if (isQuotaExceededError(error)) {
    storageGuard.reportQuotaError(error);
  }
  throw error;
}

export const codelabRepo = {
  async readFlashcards(): Promise<FlashcardRecord[]> {
    return db.flashcards
      .orderBy("updatedAt")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readSnippets(): Promise<SnippetBugRecord[]> {
    const rows = await db.snippets
      .orderBy("updatedAt")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  },

  async readSkillTracks(): Promise<SkillTrackRecord[]> {
    return db.skillTracks
      .orderBy("updatedAt")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readReadingLinks(): Promise<ReadingLinkRecord[]> {
    const rows = await db.readingLinks
      .orderBy("updatedAt")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  },

  async readCodelabOverview(): Promise<CodelabOverviewData> {
    const [flashcards, snippets, skillTracks, readingLinks] = await Promise.all(
      [
        this.readFlashcards(),
        this.readSnippets(),
        this.readSkillTracks(),
        this.readReadingLinks(),
      ],
    );
    return { flashcards, snippets, skillTracks, readingLinks };
  },

  async addSnippetBug(
    input: AddSnippetBugInput,
  ): Promise<{ readonly data: SnippetBugRecord; readonly undoId: string }> {
    try {
      const now = nowSynced();
      const snippetId = createSafeId("sn");
      const record: SnippetBugRecord = {
        id: snippetId,
        techTag: input.techTag,
        title: input.title.trim() || "Ghi chú kỹ thuật",
        resolution: input.resolution.trim(),
        code: input.code,
        starred: Boolean(input.starred),
        createdAt: now,
        updatedAt: now,
        syncStatus: "pending",
        deletedAt: null,
        hasEverSynced: false,
      };

      const undoId = await db.transaction(
        "rw",
        [db.snippets, db.syncOutbox, db.undoJournal],
        async () => {
          await db.snippets.put(record);
          await enqueueOutboxOp({
            entityTable: "snippets",
            entityId: snippetId,
            operation: "CREATE",
            payload: toPlainPayload(record),
            baseUpdatedAt: null,
            baseSnapshot: null,
            clientTimestamp: now,
          });
          return recordUndoEntry({
            label: `Lưu snippet: ${record.title}`,
            patches: [
              {
                kind: "create_inverse",
                table: "snippets",
                entityId: snippetId,
              },
            ],
          });
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: record, undoId };
    } catch (error) {
      handleWriteError(error);
    }
  },
};
