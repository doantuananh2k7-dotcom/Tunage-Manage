import { and, asc, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import {
  ADDITIVE_NUMERIC_FIELDS_BY_TABLE,
  DOMAIN_TABLE_NAMES,
  ENTITY_RECORD_SCHEMAS,
  normalizeDailyVitalsId,
} from "../../shared/contracts";
import type {
  AccountRole,
  DomainTableRecordMap,
  EntityTableName,
  OutboxPushOperation,
  SyncChangeEntry,
  SyncPullResponse,
  SyncPushBatchRequest,
  SyncPushItemResult,
  SyncPushOutcome,
  ValidatedEntityRecord,
} from "../../shared/contracts";
import {
  DOMAIN_TABLE_CODECS,
  PARENT_MODULE_BY_ENTITY_TABLE,
  getDomainTableCodec,
} from "../db/domain-codecs";
import {
  appSystemMeta,
  mediaAttachments,
  syncChangeLedger,
  syncProcessedOps,
  tenantSyncHeads,
} from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  JobQueuePort,
  SyncJournalPort,
  SyncPushBatchOutcome,
  UserVaultSnapshot,
} from "../ports";

export const MAX_FUTURE_DRIFT_MS = 5_000;
export const MEDIA_CASCADE_PURGE_DELAY_MS = 30 * 60_000; // 30 min protects 15-min Undo window
export const LEGACY_UNCLAIMED_META_PREFIX = "legacy_unclaimed_vault:" as const;
export const LEGACY_UNCLAIMED_KEYS = [
  "__legacy_unclaimed__",
  "_legacy_unclaimed_",
] as const;

const MAX_PROCESSED_OPS_PER_TENANT = 2_000;
const META_EXCLUDED_FIELDS = new Set([
  "id",
  "updatedAt",
  "syncStatus",
  "hasEverSynced",
]);
const MEDIA_SYNC_ALLOWED_FIELDS = new Set(["caption", "deletedAt"]);

interface PendingMediaPurgeJob {
  readonly userId: string;
  readonly attachmentId: string;
  readonly objectKey: string;
}

export interface StagedLegacyVaultPayload {
  readonly serverCursor: number;
  readonly minRetainedCursor: number;
  readonly entities: ReadonlyArray<{
    readonly entityTable: EntityTableName;
    readonly entityId: string;
    readonly cursor: number;
    readonly record: Record<string, unknown>;
    readonly fieldTimestamps?: Record<string, number>;
  }>;
}

export interface PgJournalStoreOptions {
  readonly db: TanagePgDatabase;
  readonly jobQueue?: JobQueuePort;
}

function assertValidTenantUserId(userId: string): void {
  const trimmed = userId.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "__legacy_unclaimed__" ||
    trimmed === "_legacy_unclaimed_"
  ) {
    throw new Error("Mã định danh người dùng (userId) không hợp lệ.");
  }
}

function stripLocalOnlyFields(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "hasEverSynced") continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function deepValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepValueEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function payloadDiffersFromMerged(
  clientPayload: Record<string, unknown>,
  mergedRecord: Record<string, unknown>,
): boolean {
  for (const [key, mergedVal] of Object.entries(mergedRecord)) {
    if (META_EXCLUDED_FIELDS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(clientPayload, key)) {
      return true;
    }
    if (!deepValueEqual(clientPayload[key], mergedVal)) {
      return true;
    }
  }
  return false;
}

function buildInitialFieldTimestamps(
  record: Record<string, unknown>,
  ts: number,
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const key of Object.keys(record)) {
    if (META_EXCLUDED_FIELDS.has(key)) continue;
    map[key] = ts;
  }
  return map;
}

function isEntityTableName(value: string): value is EntityTableName {
  return (DOMAIN_TABLE_NAMES as readonly string[]).includes(value);
}

/**
 * Layer 7 PostgreSQL + Drizzle SyncJournalPort:
 * - Uses `DOMAIN_TABLE_CODECS` + Drizzle Query Builder ONLY (zero raw `tx.execute`)
 * - Row-level lock via `onConflictDoNothing` + `.for("update")` on `tenant_sync_heads`
 * - Per-operation `SAVEPOINT` via `tx.transaction` (prevents `25P02` tx abort)
 * - Strict `mediaAttachments` write guards (`CREATE` rejected; missing `UPDATE` ->
 *   `stale_ignored`; missing `DELETE` -> `duplicate_ignored` to avoid offline quarantine)
 * - Parent cascade soft-delete allocates an individual `++currentCursor` for every
 *   child `media_attachments` row (zero `23505` collision) and schedules `media-purge-object`
 *   with a 30-minute delay so the 15-minute Undo window never loses cloud/disk blobs
 */
export class PgJournalStore implements SyncJournalPort {
  private readonly db: TanagePgDatabase;
  private jobQueue?: JobQueuePort;

  constructor(options: PgJournalStoreOptions) {
    this.db = options.db;
    this.jobQueue = options.jobQueue;
  }

  setJobQueue(jobQueue: JobQueuePort): void {
    this.jobQueue = jobQueue;
  }

  async init(): Promise<void> {
    // Schema managed via Drizzle SQL migrations (`drizzle/`)
  }

  async close(): Promise<void> {
    // Lifecycle managed centrally by `closeDatabase()`
  }

  async claimLegacyUnclaimedIfNeeded(authUser: {
    readonly id: string;
    readonly role?: AccountRole;
  }): Promise<boolean> {
    assertValidTenantUserId(authUser.id);
    const candidateKeys: string[] = [
      `${LEGACY_UNCLAIMED_META_PREFIX}${authUser.id}`,
    ];
    if (authUser.role === "owner") {
      for (const legacyKey of LEGACY_UNCLAIMED_KEYS) {
        candidateKeys.push(`${LEGACY_UNCLAIMED_META_PREFIX}${legacyKey}`);
      }
    }

    const stagedRows = await this.db
      .select()
      .from(appSystemMeta)
      .where(inArray(appSystemMeta.key, candidateKeys));

    if (stagedRows.length === 0) {
      return false;
    }

    // Prefer exact userId orphan vault first, then __legacy_unclaimed__, then _legacy_unclaimed_
    const orderedCandidates = candidateKeys
      .map((k) => stagedRows.find((r) => r.key === k))
      .filter((r): r is (typeof stagedRows)[number] => r !== undefined);

    const chosen = orderedCandidates[0];
    if (!chosen) return false;

    let parsed: StagedLegacyVaultPayload | null = null;
    try {
      const candidate = JSON.parse(
        chosen.value,
      ) as Partial<StagedLegacyVaultPayload>;
      if (candidate && Array.isArray(candidate.entities)) {
        parsed = {
          serverCursor: Number(candidate.serverCursor ?? 0),
          minRetainedCursor: Number(candidate.minRetainedCursor ?? 0),
          entities: candidate.entities,
        };
      }
    } catch {
      return false;
    }

    if (!parsed) return false;
    const payload = parsed;

    return this.db.transaction(async (tx) => {
      const nowMs = Date.now();
      await tx
        .insert(tenantSyncHeads)
        .values({
          userId: authUser.id,
          currentCursor: 0,
          minRetainedCursor: 0,
          updatedAt: nowMs,
        })
        .onConflictDoNothing();

      const [head] = await tx
        .select()
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, authUser.id))
        .for("update");

      if (!head || Number(head.currentCursor) > 0) {
        return false;
      }

      const existingLedger = await tx
        .select({ entityId: syncChangeLedger.entityId })
        .from(syncChangeLedger)
        .where(eq(syncChangeLedger.userId, authUser.id))
        .limit(1);

      if (existingLedger.length > 0) {
        return false;
      }

      // Re-verify staging key inside tx to prevent double-claim race
      const [stillStaged] = await tx
        .select()
        .from(appSystemMeta)
        .where(eq(appSystemMeta.key, chosen.key))
        .for("update");
      if (!stillStaged) {
        return false;
      }

      const sortedEntities = [...payload.entities].sort(
        (a, b) => Number(a.cursor ?? 0) - Number(b.cursor ?? 0),
      );
      let cursor = 0;

      for (const entry of sortedEntities) {
        if (!isEntityTableName(entry.entityTable)) continue;
        if (entry.entityTable === "mediaAttachments") continue;

        const rawRecord = { ...entry.record };
        if (
          entry.entityTable === "dailyVitals" &&
          typeof rawRecord.dateKey === "string"
        ) {
          rawRecord.id = normalizeDailyVitalsId(
            typeof rawRecord.id === "string" ? rawRecord.id : undefined,
            rawRecord.dateKey,
          );
        }
        rawRecord.syncStatus = "synced";

        const schema = ENTITY_RECORD_SCHEMAS[entry.entityTable];
        const validated = schema.safeParse(rawRecord);
        if (!validated.success) continue;

        cursor += 1;
        const record = validated.data as ValidatedEntityRecord;
        const codec = getDomainTableCodec(entry.entityTable);
        await codec.upsertRow(tx, authUser.id, record as never);

        const fieldTs =
          entry.fieldTimestamps && typeof entry.fieldTimestamps === "object"
            ? entry.fieldTimestamps
            : buildInitialFieldTimestamps(
                record as unknown as Record<string, unknown>,
                record.updatedAt,
              );

        await tx
          .insert(syncChangeLedger)
          .values({
            userId: authUser.id,
            entityTable: entry.entityTable,
            entityId: record.id,
            cursor,
            updatedAt: record.updatedAt,
            fieldTimestamps: fieldTs,
          })
          .onConflictDoUpdate({
            target: [
              syncChangeLedger.userId,
              syncChangeLedger.entityTable,
              syncChangeLedger.entityId,
            ],
            set: {
              cursor,
              updatedAt: record.updatedAt,
              fieldTimestamps: fieldTs,
            },
          });
      }

      const finalCursor = Math.max(cursor, Number(payload.serverCursor ?? 0));
      await tx
        .update(tenantSyncHeads)
        .set({
          currentCursor: finalCursor,
          minRetainedCursor: Math.min(
            finalCursor,
            Math.max(0, Number(payload.minRetainedCursor ?? 0)),
          ),
          updatedAt: nowMs,
        })
        .where(eq(tenantSyncHeads.userId, authUser.id));

      await tx.delete(appSystemMeta).where(eq(appSystemMeta.key, chosen.key));
      console.log(
        `[tanage-pg-journal] Claimed staged legacy vault "${chosen.key}" (${cursor} records, cursor=${finalCursor}) for userId="${authUser.id}".`,
      );
      return true;
    });
  }

  async claimLegacyForOwner(ownerUserId: string): Promise<boolean> {
    return this.claimLegacyUnclaimedIfNeeded({
      id: ownerUserId,
      role: "owner",
    });
  }

  async getServerCursor(
    userId: string,
    actorRole?: AccountRole,
  ): Promise<number> {
    assertValidTenantUserId(userId);
    await this.claimLegacyUnclaimedIfNeeded({ id: userId, role: actorRole });

    const [head] = await this.db
      .select({ currentCursor: tenantSyncHeads.currentCursor })
      .from(tenantSyncHeads)
      .where(eq(tenantSyncHeads.userId, userId))
      .limit(1);

    return head ? Number(head.currentCursor) : 0;
  }

  async getUserVaultSnapshot(userId: string): Promise<UserVaultSnapshot> {
    assertValidTenantUserId(userId);

    const [
      headRows,
      timeBlocksList,
      expensesList,
      dailyVitalsList,
      coursesList,
      deadlinesList,
      gradeSimPresetsList,
      flashcardsList,
      snippetsList,
      skillTracksList,
      readingLinksList,
      tutoringClassesList,
      tutoringSessionsList,
      mediaAttachmentsList,
    ] = await Promise.all([
      this.db
        .select({ currentCursor: tenantSyncHeads.currentCursor })
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, userId))
        .limit(1),
      DOMAIN_TABLE_CODECS.timeBlocks.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.expenses.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.dailyVitals.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.courses.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.deadlines.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.gradeSimPresets.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.flashcards.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.snippets.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.skillTracks.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.readingLinks.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.tutoringClasses.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.tutoringSessions.listAllForUser(this.db, userId),
      DOMAIN_TABLE_CODECS.mediaAttachments.listAllForUser(this.db, userId),
    ]);

    return {
      userId,
      serverCursor: headRows[0] ? Number(headRows[0].currentCursor) : 0,
      timeBlocks: timeBlocksList,
      expenses: expensesList,
      dailyVitals: dailyVitalsList,
      courses: coursesList,
      deadlines: deadlinesList,
      gradeSimPresets: gradeSimPresetsList,
      flashcards: flashcardsList,
      snippets: snippetsList,
      skillTracks: skillTracksList,
      readingLinks: readingLinksList,
      tutoringClasses: tutoringClassesList,
      tutoringSessions: tutoringSessionsList,
      mediaAttachments: mediaAttachmentsList,
    };
  }

  async getEntityRecord<K extends EntityTableName>(
    userId: string,
    table: K,
    entityId: string,
  ): Promise<DomainTableRecordMap[K] | null> {
    assertValidTenantUserId(userId);
    const codec = getDomainTableCodec(table);
    return codec.selectById(this.db, userId, entityId);
  }

  async applyPushBatch(
    userId: string,
    request: SyncPushBatchRequest,
    actorRole?: AccountRole,
  ): Promise<SyncPushBatchOutcome> {
    assertValidTenantUserId(userId);
    await this.claimLegacyUnclaimedIfNeeded({ id: userId, role: actorRole });

    const pendingPurgeJobs: PendingMediaPurgeJob[] = [];

    const txOutcome = await this.db.transaction(async (tx) => {
      const nowMs = Date.now();
      await tx
        .insert(tenantSyncHeads)
        .values({
          userId,
          currentCursor: 0,
          minRetainedCursor: 0,
          updatedAt: nowMs,
        })
        .onConflictDoNothing();

      const [head] = await tx
        .select()
        .from(tenantSyncHeads)
        .where(eq(tenantSyncHeads.userId, userId))
        .for("update");

      const startCursor = head ? Number(head.currentCursor) : 0;
      let currentCursor = startCursor;
      const results: SyncPushItemResult[] = [];
      const affectedTables = new Set<EntityTableName>();

      for (const op of request.operations) {
        const cursorBeforeOp = currentCursor;
        const purgesBeforeOp = pendingPurgeJobs.length;

        try {
          const opOutcome = await tx.transaction(async (sp) =>
            this.applySingleOperationInSavepoint(
              sp,
              userId,
              op,
              currentCursor,
              pendingPurgeJobs,
            ),
          );

          currentCursor = opOutcome.nextCursor;
          results.push(opOutcome.result);
          if (opOutcome.result.outcome === "applied") {
            affectedTables.add(op.entityTable);
            for (const extraTable of opOutcome.extraAffectedTables) {
              affectedTables.add(extraTable);
            }
          }
        } catch (error) {
          currentCursor = cursorBeforeOp;
          pendingPurgeJobs.length = purgesBeforeOp;
          results.push({
            opId: op.opId,
            outcome: "rejected_validation",
            serverCursor: currentCursor,
            reason:
              error instanceof Error
                ? error.message.slice(0, 240)
                : "Thao tác đồng bộ không hợp lệ ở tầng cơ sở dữ liệu.",
          });
        }
      }

      const serverTime = Date.now();
      if (currentCursor > startCursor) {
        await tx
          .update(tenantSyncHeads)
          .set({
            currentCursor,
            updatedAt: serverTime,
          })
          .where(eq(tenantSyncHeads.userId, userId));
      }

      // Prune processed ops window beyond MAX_PROCESSED_OPS_PER_TENANT
      const overflowCutoff = await tx
        .select({ processedAt: syncProcessedOps.processedAt })
        .from(syncProcessedOps)
        .where(eq(syncProcessedOps.userId, userId))
        .orderBy(desc(syncProcessedOps.processedAt))
        .offset(MAX_PROCESSED_OPS_PER_TENANT)
        .limit(1);

      if (overflowCutoff[0]) {
        await tx
          .delete(syncProcessedOps)
          .where(
            and(
              eq(syncProcessedOps.userId, userId),
              lte(
                syncProcessedOps.processedAt,
                Number(overflowCutoff[0].processedAt),
              ),
            ),
          );
      }

      return {
        response: {
          ok: true as const,
          serverTime,
          serverCursor: currentCursor,
          results,
        },
        affectedTables: [...affectedTables],
        cursorAdvanced: currentCursor > startCursor,
      };
    });

    // Enqueue delayed media object purges strictly AFTER PostgreSQL commit (30-min Undo buffer)
    if (this.jobQueue && pendingPurgeJobs.length > 0) {
      for (const purge of pendingPurgeJobs) {
        await this.jobQueue
          .enqueue(
            "media-purge-object",
            {
              userId: purge.userId,
              attachmentId: purge.attachmentId,
              objectKey: purge.objectKey,
            },
            {
              dedupeKey: `media-purge-${purge.userId}-${purge.attachmentId}`,
              userId: purge.userId,
              delayMs: MEDIA_CASCADE_PURGE_DELAY_MS,
            },
          )
          .catch((error) => {
            console.warn(
              `[tanage-pg-journal] Failed to enqueue media-purge-object for ${purge.attachmentId}:`,
              error,
            );
          });
      }
    }

    return txOutcome;
  }

  private async recordProcessedOp(
    sp: TanagePgDatabase,
    userId: string,
    op: OutboxPushOperation,
    outcome: SyncPushOutcome,
    serverCursor: number,
    effectiveUpdatedAt?: number,
  ): Promise<void> {
    await sp
      .insert(syncProcessedOps)
      .values({
        userId,
        opId: op.opId,
        entityTable: op.entityTable,
        entityId: op.entityId,
        outcome,
        serverCursor,
        effectiveUpdatedAt: effectiveUpdatedAt ?? null,
        processedAt: Date.now(),
      })
      .onConflictDoNothing();
  }

  private async upsertLedgerEntry(
    sp: TanagePgDatabase,
    userId: string,
    entityTable: EntityTableName,
    entityId: string,
    cursor: number,
    updatedAt: number,
    fieldTimestamps: Record<string, number>,
  ): Promise<void> {
    await sp
      .insert(syncChangeLedger)
      .values({
        userId,
        entityTable,
        entityId,
        cursor,
        updatedAt,
        fieldTimestamps,
      })
      .onConflictDoUpdate({
        target: [
          syncChangeLedger.userId,
          syncChangeLedger.entityTable,
          syncChangeLedger.entityId,
        ],
        set: {
          cursor,
          updatedAt,
          fieldTimestamps,
        },
      });
  }

  /**
   * Cascades a parent soft-delete to all active child `media_attachments`,
   * allocating a distinct `++cursor` per child (eliminating `23505` unique cursor collisions)
   * and queuing 30-min delayed object purges (protecting the 15-min Undo window).
   */
  private async cascadeSoftDeleteChildMedia(
    sp: TanagePgDatabase,
    userId: string,
    parentTable: EntityTableName,
    parentEntityId: string,
    effectiveDeletedAt: number,
    currentCursor: number,
    pendingPurgeJobs: PendingMediaPurgeJob[],
  ): Promise<{ readonly nextCursor: number; readonly cascadedCount: number }> {
    const parentModule = PARENT_MODULE_BY_ENTITY_TABLE[parentTable];
    if (!parentModule) {
      return { nextCursor: currentCursor, cascadedCount: 0 };
    }

    const activeChildren = await sp
      .select()
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          eq(mediaAttachments.parentModule, parentModule),
          eq(mediaAttachments.parentEntityId, parentEntityId),
          isNull(mediaAttachments.deletedAt),
        ),
      );

    if (activeChildren.length === 0) {
      return { nextCursor: currentCursor, cascadedCount: 0 };
    }

    const childIds = activeChildren.map((child) => child.id);
    const existingLedgers = await sp
      .select()
      .from(syncChangeLedger)
      .where(
        and(
          eq(syncChangeLedger.userId, userId),
          eq(syncChangeLedger.entityTable, "mediaAttachments"),
          inArray(syncChangeLedger.entityId, childIds),
        ),
      );
    const ledgerById = new Map(
      existingLedgers.map((entry) => [entry.entityId, entry.fieldTimestamps]),
    );

    let cursor = currentCursor;
    for (const child of activeChildren) {
      cursor += 1;
      const childUpdatedAt = Math.max(
        effectiveDeletedAt,
        Number(child.updatedAt) + 1,
      );

      await sp
        .update(mediaAttachments)
        .set({
          deletedAt: effectiveDeletedAt,
          updatedAt: childUpdatedAt,
        })
        .where(
          and(
            eq(mediaAttachments.userId, userId),
            eq(mediaAttachments.id, child.id),
          ),
        );

      const prevFieldTs = ledgerById.get(child.id) ?? {};
      await this.upsertLedgerEntry(
        sp,
        userId,
        "mediaAttachments",
        child.id,
        cursor,
        childUpdatedAt,
        {
          ...prevFieldTs,
          deletedAt: effectiveDeletedAt,
        },
      );

      pendingPurgeJobs.push({
        userId,
        attachmentId: child.id,
        objectKey: child.objectKey,
      });
    }

    return { nextCursor: cursor, cascadedCount: activeChildren.length };
  }

  private async collectMediaPurgeIfSoftDeleted(
    sp: TanagePgDatabase,
    userId: string,
    attachmentId: string,
    pendingPurgeJobs: PendingMediaPurgeJob[],
  ): Promise<void> {
    const [row] = await sp
      .select({
        id: mediaAttachments.id,
        objectKey: mediaAttachments.objectKey,
      })
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.userId, userId),
          eq(mediaAttachments.id, attachmentId),
        ),
      )
      .limit(1);
    if (row) {
      pendingPurgeJobs.push({
        userId,
        attachmentId: row.id,
        objectKey: row.objectKey,
      });
    }
  }

  private async applySingleOperationInSavepoint(
    sp: TanagePgDatabase,
    userId: string,
    op: OutboxPushOperation,
    currentCursor: number,
    pendingPurgeJobs: PendingMediaPurgeJob[],
  ): Promise<{
    readonly nextCursor: number;
    readonly result: SyncPushItemResult;
    readonly extraAffectedTables: readonly EntityTableName[];
  }> {
    const codec = getDomainTableCodec(op.entityTable);

    // 1. Idempotency check by `(user_id, op_id)`
    const [alreadyProcessed] = await sp
      .select()
      .from(syncProcessedOps)
      .where(
        and(
          eq(syncProcessedOps.userId, userId),
          eq(syncProcessedOps.opId, op.opId),
        ),
      )
      .limit(1);

    if (alreadyProcessed) {
      const currentRecord = await codec.selectById(sp, userId, op.entityId);
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "duplicate_ignored",
          serverCursor: Number(alreadyProcessed.serverCursor),
          ...(alreadyProcessed.effectiveUpdatedAt !== null
            ? {
                effectiveUpdatedAt: Number(alreadyProcessed.effectiveUpdatedAt),
              }
            : {}),
          authoritativeRecord: currentRecord,
        },
      };
    }

    const serverNow = Date.now();
    const clampedTs = Math.min(
      op.clientTimestamp,
      serverNow + MAX_FUTURE_DRIFT_MS,
    );

    const existingRecord = await codec.selectById(sp, userId, op.entityId);
    const [existingLedger] = await sp
      .select()
      .from(syncChangeLedger)
      .where(
        and(
          eq(syncChangeLedger.userId, userId),
          eq(syncChangeLedger.entityTable, op.entityTable),
          eq(syncChangeLedger.entityId, op.entityId),
        ),
      )
      .limit(1);
    const existingFieldTs: Record<string, number> =
      existingLedger?.fieldTimestamps ??
      (existingRecord
        ? buildInitialFieldTimestamps(
            existingRecord as unknown as Record<string, unknown>,
            existingRecord.updatedAt,
          )
        : {});

    // 2. Strict `mediaAttachments` write guards (Rule 3)
    if (op.entityTable === "mediaAttachments") {
      if (op.operation === "CREATE") {
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "rejected_validation",
            serverCursor: currentCursor,
            reason:
              "Không được tạo bản ghi mediaAttachments qua /sync/push; hãy dùng /api/v1/media/presign-upload và /confirm.",
          },
        };
      }

      if (!existingRecord) {
        const outcome: SyncPushOutcome =
          op.operation === "DELETE" ? "duplicate_ignored" : "stale_ignored";
        await this.recordProcessedOp(sp, userId, op, outcome, currentCursor);
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome,
            serverCursor: currentCursor,
            reason:
              op.operation === "DELETE"
                ? "Tệp đính kèm không tồn tại trên máy chủ; bỏ qua lệnh xóa."
                : "Tệp đính kèm chưa sẵn sàng trên máy chủ; bỏ qua cập nhật ngoại tuyến để tránh cách ly.",
          },
        };
      }
    }

    if (op.operation === "CREATE") {
      return this.applyCreate(
        sp,
        userId,
        op,
        existingRecord,
        existingFieldTs,
        clampedTs,
        serverNow,
        currentCursor,
        pendingPurgeJobs,
      );
    }

    if (op.operation === "UPDATE") {
      return this.applyUpdate(
        sp,
        userId,
        op,
        existingRecord,
        existingFieldTs,
        clampedTs,
        serverNow,
        currentCursor,
        pendingPurgeJobs,
      );
    }

    return this.applyDelete(
      sp,
      userId,
      op,
      existingRecord,
      existingFieldTs,
      clampedTs,
      serverNow,
      currentCursor,
      pendingPurgeJobs,
    );
  }

  private async applyCreate(
    sp: TanagePgDatabase,
    userId: string,
    op: OutboxPushOperation,
    existing: ValidatedEntityRecord | null,
    existingFieldTs: Record<string, number>,
    clampedTs: number,
    serverNow: number,
    currentCursor: number,
    pendingPurgeJobs: PendingMediaPurgeJob[],
  ): Promise<{
    readonly nextCursor: number;
    readonly result: SyncPushItemResult;
    readonly extraAffectedTables: readonly EntityTableName[];
  }> {
    const schema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const codec = getDomainTableCodec(op.entityTable);
    const parsed = schema.safeParse(op.payload);
    if (!parsed.success) {
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: currentCursor,
          reason:
            parsed.error.issues[0]?.message ??
            "Bản ghi CREATE không đạt kiểm duyệt lược đồ.",
        },
      };
    }

    const cleanIncoming = stripLocalOnlyFields(
      parsed.data as unknown as Record<string, unknown>,
    );

    if (!existing) {
      const effectiveUpdatedAt = clampedTs;
      const validated = schema.safeParse({
        ...cleanIncoming,
        updatedAt: effectiveUpdatedAt,
        syncStatus: "synced",
      });
      if (!validated.success) {
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "rejected_validation",
            serverCursor: currentCursor,
            reason:
              validated.error.issues[0]?.message ??
              "Không thể chuẩn hóa bản ghi CREATE.",
          },
        };
      }

      const record = validated.data as ValidatedEntityRecord;
      const nextCursor = currentCursor + 1;
      await codec.upsertRow(sp, userId, record as never);
      await this.upsertLedgerEntry(
        sp,
        userId,
        op.entityTable,
        op.entityId,
        nextCursor,
        effectiveUpdatedAt,
        buildInitialFieldTimestamps(
          record as unknown as Record<string, unknown>,
          clampedTs,
        ),
      );
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "applied",
        nextCursor,
        effectiveUpdatedAt,
      );

      let finalCursor = nextCursor;
      const extraAffected: EntityTableName[] = [];
      if (record.deletedAt !== null) {
        const cascade = await this.cascadeSoftDeleteChildMedia(
          sp,
          userId,
          op.entityTable,
          op.entityId,
          record.deletedAt,
          finalCursor,
          pendingPurgeJobs,
        );
        finalCursor = cascade.nextCursor;
        if (cascade.cascadedCount > 0) extraAffected.push("mediaAttachments");
      }

      return {
        nextCursor: finalCursor,
        extraAffectedTables: extraAffected,
        result: {
          opId: op.opId,
          outcome: "applied",
          serverCursor: nextCursor,
          effectiveUpdatedAt,
        },
      };
    }

    if (existing.deletedAt !== null) {
      const deletedTs = existingFieldTs.deletedAt ?? existing.updatedAt;
      if (clampedTs < deletedTs) {
        await this.recordProcessedOp(
          sp,
          userId,
          op,
          "stale_ignored",
          currentCursor,
          existing.updatedAt,
        );
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "stale_ignored",
            serverCursor: currentCursor,
            effectiveUpdatedAt: existing.updatedAt,
            authoritativeRecord: existing,
            reason:
              "Bản ghi đã bị xóa mềm với mốc thời gian mới hơn trên máy chủ.",
          },
        };
      }
    }

    const existingObj = stripLocalOnlyFields(
      existing as unknown as Record<string, unknown>,
    );
    const mergedObj: Record<string, unknown> = { ...existingObj };
    const nextFieldTs: Record<string, number> = { ...existingFieldTs };
    let appliedAny = false;

    for (const [field, value] of Object.entries(cleanIncoming)) {
      if (META_EXCLUDED_FIELDS.has(field)) continue;
      const prevFieldTs = nextFieldTs[field] ?? 0;
      if (clampedTs >= prevFieldTs) {
        mergedObj[field] = value;
        nextFieldTs[field] = Math.min(serverNow + MAX_FUTURE_DRIFT_MS, clampedTs);
        appliedAny = true;
      }
    }

    if (!appliedAny) {
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "stale_ignored",
        currentCursor,
        existing.updatedAt,
      );
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: currentCursor,
          effectiveUpdatedAt: existing.updatedAt,
          authoritativeRecord: existing,
        },
      };
    }

    const effectiveUpdatedAt = Math.max(clampedTs, existing.updatedAt + 1);
    mergedObj.updatedAt = effectiveUpdatedAt;
    mergedObj.syncStatus = "synced";

    const validated = schema.safeParse(mergedObj);
    if (!validated.success) {
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: currentCursor,
          reason:
            validated.error.issues[0]?.message ??
            "Bản ghi hợp nhất CREATE không hợp lệ.",
        },
      };
    }

    const authoritative = validated.data as ValidatedEntityRecord;
    const nextCursor = currentCursor + 1;
    await codec.upsertRow(sp, userId, authoritative as never);
    await this.upsertLedgerEntry(
      sp,
      userId,
      op.entityTable,
      op.entityId,
      nextCursor,
      effectiveUpdatedAt,
      nextFieldTs,
    );
    await this.recordProcessedOp(
      sp,
      userId,
      op,
      "applied",
      nextCursor,
      effectiveUpdatedAt,
    );

    let finalCursor = nextCursor;
    const extraAffected: EntityTableName[] = [];
    if (existing.deletedAt === null && authoritative.deletedAt !== null) {
      const cascade = await this.cascadeSoftDeleteChildMedia(
        sp,
        userId,
        op.entityTable,
        op.entityId,
        authoritative.deletedAt,
        finalCursor,
        pendingPurgeJobs,
      );
      finalCursor = cascade.nextCursor;
      if (cascade.cascadedCount > 0) extraAffected.push("mediaAttachments");
    }

    return {
      nextCursor: finalCursor,
      extraAffectedTables: extraAffected,
      result: {
        opId: op.opId,
        outcome: "applied",
        serverCursor: nextCursor,
        effectiveUpdatedAt,
        authoritativeRecord: authoritative,
      },
    };
  }

  private async applyUpdate(
    sp: TanagePgDatabase,
    userId: string,
    op: OutboxPushOperation,
    existing: ValidatedEntityRecord | null,
    existingFieldTs: Record<string, number>,
    clampedTs: number,
    serverNow: number,
    currentCursor: number,
    pendingPurgeJobs: PendingMediaPurgeJob[],
  ): Promise<{
    readonly nextCursor: number;
    readonly result: SyncPushItemResult;
    readonly extraAffectedTables: readonly EntityTableName[];
  }> {
    const schema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const codec = getDomainTableCodec(op.entityTable);

    if (!existing) {
      const fullParsed = schema.safeParse(op.payload);
      if (!fullParsed.success) {
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "rejected_validation",
            serverCursor: currentCursor,
            reason:
              "Không tìm thấy bản ghi gốc trên máy chủ cho thao tác UPDATE từng phần.",
          },
        };
      }

      const cleanFull = stripLocalOnlyFields(
        fullParsed.data as unknown as Record<string, unknown>,
      );
      const effectiveUpdatedAt = clampedTs;
      const validated = schema.safeParse({
        ...cleanFull,
        updatedAt: effectiveUpdatedAt,
        syncStatus: "synced",
      });
      if (!validated.success) {
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "rejected_validation",
            serverCursor: currentCursor,
            reason:
              validated.error.issues[0]?.message ??
              "Không thể khởi tạo bản ghi từ UPDATE.",
          },
        };
      }

      const record = validated.data as ValidatedEntityRecord;
      const nextCursor = currentCursor + 1;
      const touchedSet = new Set<string>([
        ...(op.changedFields ?? []),
        ...Object.keys(op.numericDeltas ?? {}),
      ]);
      const baseTs =
        op.baseUpdatedAt !== null && op.baseUpdatedAt >= 0
          ? Math.min(op.baseUpdatedAt, clampedTs)
          : 0;
      const initialFieldTs: Record<string, number> = {};
      for (const field of Object.keys(
        record as unknown as Record<string, unknown>,
      )) {
        if (META_EXCLUDED_FIELDS.has(field)) continue;
        initialFieldTs[field] =
          touchedSet.size === 0 || touchedSet.has(field) ? clampedTs : baseTs;
      }

      await codec.upsertRow(sp, userId, record as never);
      await this.upsertLedgerEntry(
        sp,
        userId,
        op.entityTable,
        op.entityId,
        nextCursor,
        effectiveUpdatedAt,
        initialFieldTs,
      );
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "applied",
        nextCursor,
        effectiveUpdatedAt,
      );

      return {
        nextCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "applied",
          serverCursor: nextCursor,
          effectiveUpdatedAt,
        },
      };
    }

    if (existing.deletedAt !== null) {
      const deletedTs = existingFieldTs.deletedAt ?? existing.updatedAt;
      const isExplicitUndoDelete =
        Boolean(op.changedFields?.includes("deletedAt")) &&
        op.payload.deletedAt === null &&
        clampedTs >= deletedTs;

      if (!isExplicitUndoDelete) {
        await this.recordProcessedOp(
          sp,
          userId,
          op,
          "stale_ignored",
          currentCursor,
          existing.updatedAt,
        );
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "stale_ignored",
            serverCursor: currentCursor,
            effectiveUpdatedAt: existing.updatedAt,
            authoritativeRecord: existing,
            reason: "Bản ghi đã bị xóa mềm trên máy chủ (Tombstone Guard).",
          },
        };
      }
    }

    const existingObj = stripLocalOnlyFields(
      existing as unknown as Record<string, unknown>,
    );
    const mergedObj: Record<string, unknown> = { ...existingObj };
    const nextFieldTs: Record<string, number> = { ...existingFieldTs };
    const allowedAdditive = new Set(
      ADDITIVE_NUMERIC_FIELDS_BY_TABLE[op.entityTable],
    );
    const deltaEntries = op.numericDeltas
      ? Object.entries(op.numericDeltas)
      : [];
    const deltaFieldSet = new Set(deltaEntries.map(([field]) => field));

    let appliedAny = false;
    let mergedWithOtherState = false;
    const maxStamp = serverNow + MAX_FUTURE_DRIFT_MS;

    for (const [field, delta] of deltaEntries) {
      if (!allowedAdditive.has(field)) {
        return {
          nextCursor: currentCursor,
          extraAffectedTables: [],
          result: {
            opId: op.opId,
            outcome: "rejected_validation",
            serverCursor: currentCursor,
            reason: `Trường "${field}" không hỗ trợ numericDeltas trên bảng "${op.entityTable}".`,
          },
        };
      }

      const prevNumeric =
        typeof existingObj[field] === "number" &&
        Number.isFinite(existingObj[field])
          ? (existingObj[field] as number)
          : 0;
      let nextNumeric = Math.max(0, Math.round(prevNumeric + delta));
      if (op.entityTable === "dailyVitals" && field === "waterMl") {
        nextNumeric = Math.min(10_000, nextNumeric);
      }

      mergedObj[field] = nextNumeric;
      nextFieldTs[field] = Math.min(
        maxStamp,
        Math.max(nextFieldTs[field] ?? 0, clampedTs),
      );
      appliedAny = true;

      if (op.payload[field] !== undefined && op.payload[field] !== nextNumeric) {
        mergedWithOtherState = true;
      }
    }

    const candidateFields =
      op.changedFields && op.changedFields.length > 0
        ? op.changedFields
        : Object.keys(op.payload);

    for (const field of candidateFields) {
      if (META_EXCLUDED_FIELDS.has(field)) continue;
      if (deltaFieldSet.has(field)) continue;
      if (
        op.entityTable === "mediaAttachments" &&
        !MEDIA_SYNC_ALLOWED_FIELDS.has(field)
      ) {
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(op.payload, field)) continue;

      const existingFieldTsVal = nextFieldTs[field] ?? 0;
      if (clampedTs >= existingFieldTsVal) {
        mergedObj[field] = op.payload[field];
        nextFieldTs[field] = Math.min(maxStamp, clampedTs);
        appliedAny = true;
      } else {
        mergedWithOtherState = true;
      }
    }

    if (!appliedAny) {
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "stale_ignored",
        currentCursor,
        existing.updatedAt,
      );
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: currentCursor,
          effectiveUpdatedAt: existing.updatedAt,
          authoritativeRecord: existing,
          reason:
            "Mọi trường cập nhật đều cũ hơn trạng thái hiện tại trên máy chủ.",
        },
      };
    }

    const effectiveUpdatedAt = Math.max(clampedTs, existing.updatedAt + 1);
    mergedObj.updatedAt = effectiveUpdatedAt;
    mergedObj.syncStatus = "synced";

    const validated = schema.safeParse(mergedObj);
    if (!validated.success) {
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: currentCursor,
          reason:
            validated.error.issues[0]?.message ??
            "Bản ghi sau hợp nhất trường không đạt kiểm duyệt lược đồ.",
        },
      };
    }

    const authoritative = validated.data as ValidatedEntityRecord;
    if (
      !mergedWithOtherState &&
      op.entityTable !== "mediaAttachments" &&
      payloadDiffersFromMerged(
        op.payload,
        authoritative as unknown as Record<string, unknown>,
      )
    ) {
      mergedWithOtherState = true;
    }

    const nextCursor = currentCursor + 1;
    await codec.upsertRow(sp, userId, authoritative as never);
    await this.upsertLedgerEntry(
      sp,
      userId,
      op.entityTable,
      op.entityId,
      nextCursor,
      effectiveUpdatedAt,
      nextFieldTs,
    );
    await this.recordProcessedOp(
      sp,
      userId,
      op,
      "applied",
      nextCursor,
      effectiveUpdatedAt,
    );

    let finalCursor = nextCursor;
    const extraAffected: EntityTableName[] = [];

    if (existing.deletedAt === null && authoritative.deletedAt !== null) {
      if (op.entityTable === "mediaAttachments") {
        await this.collectMediaPurgeIfSoftDeleted(
          sp,
          userId,
          op.entityId,
          pendingPurgeJobs,
        );
      } else {
        const cascade = await this.cascadeSoftDeleteChildMedia(
          sp,
          userId,
          op.entityTable,
          op.entityId,
          authoritative.deletedAt,
          finalCursor,
          pendingPurgeJobs,
        );
        finalCursor = cascade.nextCursor;
        if (cascade.cascadedCount > 0) extraAffected.push("mediaAttachments");
      }
    }

    return {
      nextCursor: finalCursor,
      extraAffectedTables: extraAffected,
      result: {
        opId: op.opId,
        outcome: "applied",
        serverCursor: nextCursor,
        effectiveUpdatedAt,
        ...(mergedWithOtherState ? { authoritativeRecord: authoritative } : {}),
      },
    };
  }

  private async applyDelete(
    sp: TanagePgDatabase,
    userId: string,
    op: OutboxPushOperation,
    existing: ValidatedEntityRecord | null,
    existingFieldTs: Record<string, number>,
    clampedTs: number,
    serverNow: number,
    currentCursor: number,
    pendingPurgeJobs: PendingMediaPurgeJob[],
  ): Promise<{
    readonly nextCursor: number;
    readonly result: SyncPushItemResult;
    readonly extraAffectedTables: readonly EntityTableName[];
  }> {
    const schema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const codec = getDomainTableCodec(op.entityTable);
    const maxStamp = serverNow + MAX_FUTURE_DRIFT_MS;

    const rawDeletedAt = op.payload.deletedAt;
    const clampedDeletedAt =
      typeof rawDeletedAt === "number" &&
      Number.isFinite(rawDeletedAt) &&
      rawDeletedAt > 0
        ? Math.min(Math.floor(rawDeletedAt), maxStamp)
        : Math.max(1, clampedTs);

    if (!existing) {
      const fullParsed = schema.safeParse({
        ...op.payload,
        deletedAt: clampedDeletedAt,
        updatedAt: clampedTs,
        syncStatus: "synced",
      });
      if (fullParsed.success) {
        const authoritative = fullParsed.data as ValidatedEntityRecord;
        const nextCursor = currentCursor + 1;
        await codec.upsertRow(sp, userId, authoritative as never);
        await this.upsertLedgerEntry(
          sp,
          userId,
          op.entityTable,
          op.entityId,
          nextCursor,
          clampedTs,
          buildInitialFieldTimestamps(
            authoritative as unknown as Record<string, unknown>,
            clampedTs,
          ),
        );
        await this.recordProcessedOp(
          sp,
          userId,
          op,
          "applied",
          nextCursor,
          clampedTs,
        );

        const cascade = await this.cascadeSoftDeleteChildMedia(
          sp,
          userId,
          op.entityTable,
          op.entityId,
          clampedDeletedAt,
          nextCursor,
          pendingPurgeJobs,
        );
        return {
          nextCursor: cascade.nextCursor,
          extraAffectedTables:
            cascade.cascadedCount > 0 ? ["mediaAttachments"] : [],
          result: {
            opId: op.opId,
            outcome: "applied",
            serverCursor: nextCursor,
            effectiveUpdatedAt: clampedTs,
          },
        };
      }

      const nextCursor = currentCursor + 1;
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "applied",
        nextCursor,
        clampedTs,
      );
      return {
        nextCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "applied",
          serverCursor: nextCursor,
          effectiveUpdatedAt: clampedTs,
        },
      };
    }

    if (existing.deletedAt !== null) {
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "stale_ignored",
        currentCursor,
        existing.updatedAt,
      );
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: currentCursor,
          effectiveUpdatedAt: existing.updatedAt,
          authoritativeRecord: existing,
        },
      };
    }

    const prevDeletedTs = existingFieldTs.deletedAt ?? 0;
    if (clampedTs < prevDeletedTs) {
      await this.recordProcessedOp(
        sp,
        userId,
        op,
        "stale_ignored",
        currentCursor,
        existing.updatedAt,
      );
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: currentCursor,
          effectiveUpdatedAt: existing.updatedAt,
          authoritativeRecord: existing,
          reason: "Thao tác xóa cũ hơn lần khôi phục gần nhất trên máy chủ.",
        },
      };
    }

    const effectiveUpdatedAt = Math.max(clampedTs, existing.updatedAt + 1);
    const effectiveDeletedAt = Math.max(1, clampedDeletedAt);
    const validated = schema.safeParse({
      ...stripLocalOnlyFields(existing as unknown as Record<string, unknown>),
      deletedAt: effectiveDeletedAt,
      updatedAt: effectiveUpdatedAt,
      syncStatus: "synced",
    });

    if (!validated.success) {
      return {
        nextCursor: currentCursor,
        extraAffectedTables: [],
        result: {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: currentCursor,
          reason:
            validated.error.issues[0]?.message ??
            "Không thể tạo tombstone xóa mềm hợp lệ.",
        },
      };
    }

    const authoritative = validated.data as ValidatedEntityRecord;
    const nextCursor = currentCursor + 1;
    const nextFieldTs: Record<string, number> = {
      ...existingFieldTs,
      deletedAt: Math.min(maxStamp, clampedTs),
    };

    await codec.upsertRow(sp, userId, authoritative as never);
    await this.upsertLedgerEntry(
      sp,
      userId,
      op.entityTable,
      op.entityId,
      nextCursor,
      effectiveUpdatedAt,
      nextFieldTs,
    );
    await this.recordProcessedOp(
      sp,
      userId,
      op,
      "applied",
      nextCursor,
      effectiveUpdatedAt,
    );

    let finalCursor = nextCursor;
    const extraAffected: EntityTableName[] = [];

    if (op.entityTable === "mediaAttachments") {
      await this.collectMediaPurgeIfSoftDeleted(
        sp,
        userId,
        op.entityId,
        pendingPurgeJobs,
      );
    } else {
      const cascade = await this.cascadeSoftDeleteChildMedia(
        sp,
        userId,
        op.entityTable,
        op.entityId,
        effectiveDeletedAt,
        finalCursor,
        pendingPurgeJobs,
      );
      finalCursor = cascade.nextCursor;
      if (cascade.cascadedCount > 0) extraAffected.push("mediaAttachments");
    }

    return {
      nextCursor: finalCursor,
      extraAffectedTables: extraAffected,
      result: {
        opId: op.opId,
        outcome: "applied",
        serverCursor: nextCursor,
        effectiveUpdatedAt,
      },
    };
  }

  async pullChangesSince(
    userId: string,
    sinceCursor: number,
    limit: number,
    actorRole?: AccountRole,
  ): Promise<SyncPullResponse> {
    assertValidTenantUserId(userId);
    await this.claimLegacyUnclaimedIfNeeded({ id: userId, role: actorRole });

    const serverTime = Date.now();
    const [head] = await this.db
      .select()
      .from(tenantSyncHeads)
      .where(eq(tenantSyncHeads.userId, userId))
      .limit(1);

    const serverCursor = head ? Number(head.currentCursor) : 0;
    const minRetainedCursor = head ? Number(head.minRetainedCursor) : 0;

    const resetRequired =
      sinceCursor > serverCursor ||
      (sinceCursor > 0 && sinceCursor < minRetainedCursor);

    if (resetRequired) {
      return {
        ok: true,
        serverTime,
        serverCursor,
        nextCursor: serverCursor,
        hasMore: false,
        resetRequired: true,
        changes: [],
      };
    }

    const ledgerRows = await this.db
      .select()
      .from(syncChangeLedger)
      .where(
        and(
          eq(syncChangeLedger.userId, userId),
          gt(syncChangeLedger.cursor, sinceCursor),
        ),
      )
      .orderBy(asc(syncChangeLedger.cursor))
      .limit(limit + 1);

    const hasMore = ledgerRows.length > limit;
    const page = hasMore ? ledgerRows.slice(0, limit) : ledgerRows;

    // Group IDs by entity table and batch-fetch typed records via DOMAIN_TABLE_CODECS
    const idsByTable = new Map<EntityTableName, string[]>();
    for (const row of page) {
      if (!isEntityTableName(row.entityTable)) continue;
      const list = idsByTable.get(row.entityTable) ?? [];
      list.push(row.entityId);
      idsByTable.set(row.entityTable, list);
    }

    const recordsByTable = new Map<
      EntityTableName,
      Map<string, ValidatedEntityRecord>
    >();
    await Promise.all(
      [...idsByTable.entries()].map(async ([table, ids]) => {
        const codec = getDomainTableCodec(table);
        const foundMap = await codec.listByIds(this.db, userId, ids);
        recordsByTable.set(
          table,
          foundMap as Map<string, ValidatedEntityRecord>,
        );
      }),
    );

    const changes: SyncChangeEntry[] = [];
    for (const row of page) {
      if (!isEntityTableName(row.entityTable)) continue;
      const rec = recordsByTable.get(row.entityTable)?.get(row.entityId);
      if (!rec) continue;
      changes.push({
        cursor: Number(row.cursor),
        entityTable: row.entityTable,
        entityId: row.entityId,
        updatedAt: rec.updatedAt,
        record: rec,
      } as SyncChangeEntry);
    }

    const lastPageCursor =
      page.length > 0 ? Number(page[page.length - 1]!.cursor) : 0;
    const nextCursor = hasMore
      ? lastPageCursor
      : Math.max(sinceCursor, lastPageCursor, serverCursor);

    return {
      ok: true,
      serverTime,
      serverCursor,
      nextCursor,
      hasMore,
      resetRequired: false,
      changes,
    };
  }
}
