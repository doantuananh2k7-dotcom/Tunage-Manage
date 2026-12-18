import {
  DOMAIN_TABLE_NAMES,
  PARENT_MODULE_BY_ENTITY_TABLE,
  db,
  extractParentRef,
  getAllDomainTables,
  getDomainTable,
  nowSynced,
  toPlainPayload,
} from "@/db/tanage-db";
import type {
  EntityTableName,
  SyncOperationKind,
  SyncOutboxItem,
  SyncParentRef,
  SyncRecordMeta,
  UndoJournalEntry,
  UndoPatch,
  UndoPrecondition,
} from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import {
  abortActiveMediaUpload,
  notifyRevokeMediaLocalUrl,
} from "@/media/media-abort-registry";

export const UNDO_JOURNAL_TTL_MS = 15 * 60_000;

export interface EnqueueOutboxInput {
  readonly entityTable: EntityTableName;
  readonly entityId: string;
  readonly operation: SyncOperationKind;
  readonly payload: Record<string, unknown> | null;
  readonly baseUpdatedAt?: number | null;
  readonly baseSnapshot?: Record<string, unknown> | null;
  readonly changedFields?: readonly string[];
  readonly numericDeltas?: Record<string, number>;
  readonly parentRef?: SyncParentRef | null;
  readonly clientTimestamp?: number;
}

export interface EnqueueOutboxResult {
  readonly action: "inserted" | "coalesced" | "annihilated" | "blocked";
  readonly seq?: number;
  readonly blockedByOpId?: string;
}

function clonePlainSnapshot(
  snapshot: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!snapshot) return null;
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(snapshot);
    } catch {
      // Fallback to shallow copy if non-cloneable field ever appears
    }
  }
  return { ...snapshot };
}

function normalizeChangedFields(
  operation: SyncOperationKind,
  changedFields?: readonly string[],
  numericDeltas?: Record<string, number>,
): string[] | undefined {
  if (operation === "CREATE") return undefined;
  if (operation === "DELETE") {
    const set = new Set<string>(changedFields ?? []);
    set.add("deletedAt");
    return [...set];
  }

  const merged = new Set<string>();
  if (changedFields) {
    for (const field of changedFields) {
      if (field.trim().length > 0) {
        merged.add(field.trim());
      }
    }
  }
  if (numericDeltas) {
    for (const field of Object.keys(numericDeltas)) {
      if (field.trim().length > 0) {
        merged.add(field.trim());
      }
    }
  }
  return merged.size > 0 ? [...merged] : undefined;
}

function mergeChangedFields(
  existing?: readonly string[],
  incoming?: readonly string[],
): string[] | undefined {
  if (!existing && !incoming) return undefined;
  const merged = new Set<string>();
  if (existing) {
    for (const field of existing) {
      if (field.length > 0) merged.add(field);
    }
  }
  if (incoming) {
    for (const field of incoming) {
      if (field.length > 0) merged.add(field);
    }
  }
  return merged.size > 0 ? [...merged] : undefined;
}

/**
 * Algebraically merges numericDeltas across coalesced pending UPDATE operations:
 * - Sums delta + delta when both edits increment/decrement the same field.
 * - Drops an older pending delta if the newer edit explicitly overwrote that field
 *   with an absolute value (e.g. collectTuitionForClass resetting unpaidAmount to 0).
 * - Preserves an older absolute overwrite (does not turn a post-reset delta into a
 *   relative delta against stale pre-reset server state).
 */
function mergeCoalescedNumericDeltas(
  existingChangedFields?: readonly string[],
  existingDeltas?: Record<string, number>,
  incomingChangedFields?: readonly string[],
  incomingDeltas?: Record<string, number>,
): Record<string, number> | undefined {
  if (!existingDeltas && !incomingDeltas) return undefined;

  const existingChangedSet = new Set(existingChangedFields ?? []);
  const incomingChangedSet = new Set(incomingChangedFields ?? []);
  const merged: Record<string, number> = {};

  if (existingDeltas) {
    for (const [field, delta] of Object.entries(existingDeltas)) {
      if (typeof delta !== "number" || !Number.isFinite(delta)) continue;
      const incomingAbsoluteOverwrite =
        incomingChangedSet.has(field) &&
        !(incomingDeltas && Object.prototype.hasOwnProperty.call(incomingDeltas, field));
      if (!incomingAbsoluteOverwrite) {
        merged[field] = delta;
      }
    }
  }

  if (incomingDeltas) {
    for (const [field, delta] of Object.entries(incomingDeltas)) {
      if (typeof delta !== "number" || !Number.isFinite(delta)) continue;
      const existingWasAbsoluteOverwrite =
        existingChangedSet.has(field) &&
        !(existingDeltas && Object.prototype.hasOwnProperty.call(existingDeltas, field));
      if (existingWasAbsoluteOverwrite) {
        continue;
      }
      merged[field] = (merged[field] ?? 0) + delta;
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function findBlockingQuarantineOpId(
  entityTable: EntityTableName,
  entityId: string,
  parentRef: SyncParentRef | null,
): Promise<string | null> {
  const targets: SyncParentRef[] = [{ table: entityTable, id: entityId }];
  if (parentRef) {
    targets.push(parentRef);
  }

  for (const target of targets) {
    const quarantined = await db.syncOutbox
      .where("[entityTable+entityId+status]")
      .equals([target.table, target.id, "quarantined"])
      .first();
    if (quarantined) {
      return quarantined.opId;
    }

    const blocked = await db.syncOutbox
      .where("[entityTable+entityId+status]")
      .equals([target.table, target.id, "blocked_by_quarantine"])
      .first();
    if (blocked) {
      return blocked.blockedByOpId ?? blocked.opId;
    }
  }

  return null;
}

/**
 * Algebraic Outbox Coalescing + Domino Quarantine Guard (must be invoked inside
 * an active Dexie rw transaction that includes db.syncOutbox).
 *
 * - Checks if self or `parentRef` currently has an unresolved `quarantined` or
 *   `blocked_by_quarantine` op; if so, inserts the new op as `blocked_by_quarantine`
 *   pointing to the root quarantined `opId` to preserve causal FK ordering.
 * - Otherwise inspects ONLY existing rows with `status === "pending"` (NEVER mutates
 *   `in_flight`, `failed`, `quarantined`, or `blocked_by_quarantine` rows).
 */
export async function enqueueOutboxOp(
  input: EnqueueOutboxInput,
): Promise<EnqueueOutboxResult> {
  const now = input.clientTimestamp ?? nowSynced();
  const safeBaseSnapshot =
    input.operation === "CREATE"
      ? null
      : clonePlainSnapshot(input.baseSnapshot);
  const safeBaseUpdatedAt =
    input.operation === "CREATE" ? null : (input.baseUpdatedAt ?? null);
  const normalizedChangedFields = normalizeChangedFields(
    input.operation,
    input.changedFields,
    input.numericDeltas,
  );
  const safeNumericDeltas =
    input.operation === "UPDATE" ? input.numericDeltas : undefined;
  const derivedParentRef =
    input.parentRef !== undefined
      ? input.parentRef
      : extractParentRef(input.entityTable, input.payload, safeBaseSnapshot);

  // Domino causal barrier: if self or parent has an unresolved quarantine chain, block immediately
  const blockingOpId = await findBlockingQuarantineOpId(
    input.entityTable,
    input.entityId,
    derivedParentRef,
  );

  if (blockingOpId !== null) {
    const blockedItem: SyncOutboxItem = {
      opId: createSafeId("op"),
      entityTable: input.entityTable,
      entityId: input.entityId,
      operation: input.operation,
      payload: input.payload,
      baseUpdatedAt: safeBaseUpdatedAt,
      baseSnapshot: safeBaseSnapshot,
      changedFields: normalizedChangedFields,
      numericDeltas: safeNumericDeltas,
      parentRef: derivedParentRef,
      blockedByOpId: blockingOpId,
      status: "blocked_by_quarantine",
      inFlightAt: null,
      retryCount: 0,
      lastError: `Đang tạm khóa đẩy do phụ thuộc mục lỗi (${blockingOpId}).`,
      clientTimestamp: now,
    };
    const seq = await db.syncOutbox.add(blockedItem);
    return { action: "blocked", seq, blockedByOpId: blockingOpId };
  }

  const existingPending = await db.syncOutbox
    .where("[entityTable+entityId+status]")
    .equals([input.entityTable, input.entityId, "pending"])
    .first();

  if (existingPending && existingPending.seq !== undefined) {
    // Rule 1: CREATE(pending) + UPDATE -> keep CREATE with newest full payload
    if (
      existingPending.operation === "CREATE" &&
      input.operation === "UPDATE"
    ) {
      const mergedPayload =
        input.payload !== null
          ? { ...(existingPending.payload ?? {}), ...input.payload }
          : existingPending.payload;

      await db.syncOutbox.update(existingPending.seq, {
        payload: mergedPayload,
        baseUpdatedAt: null,
        baseSnapshot: null,
        changedFields: undefined,
        numericDeltas: undefined,
        parentRef: existingPending.parentRef ?? derivedParentRef,
        clientTimestamp: now,
      });
      return { action: "coalesced", seq: existingPending.seq };
    }

    // Rule 2: CREATE(pending) + DELETE -> annihilate pending CREATE (never synced to server)
    if (
      existingPending.operation === "CREATE" &&
      input.operation === "DELETE"
    ) {
      await db.syncOutbox.delete(existingPending.seq);
      return { action: "annihilated" };
    }

    // Rule 3: UPDATE(pending) + UPDATE -> preserve original baseSnapshot/baseUpdatedAt,
    // union changedFields & algebraically accumulate numericDeltas
    if (
      existingPending.operation === "UPDATE" &&
      input.operation === "UPDATE"
    ) {
      const mergedPayload =
        input.payload !== null
          ? { ...(existingPending.payload ?? {}), ...input.payload }
          : existingPending.payload;

      const mergedChanged = mergeChangedFields(
        existingPending.changedFields,
        normalizedChangedFields,
      );
      const mergedDeltas = mergeCoalescedNumericDeltas(
        existingPending.changedFields,
        existingPending.numericDeltas,
        normalizedChangedFields,
        safeNumericDeltas,
      );

      await db.syncOutbox.update(existingPending.seq, {
        payload: mergedPayload,
        changedFields: mergedChanged,
        numericDeltas: mergedDeltas,
        parentRef: existingPending.parentRef ?? derivedParentRef,
        clientTimestamp: now,
      });
      return { action: "coalesced", seq: existingPending.seq };
    }

    // Rule 4: UPDATE(pending) + DELETE -> promote to DELETE while preserving original baseSnapshot
    if (
      existingPending.operation === "UPDATE" &&
      input.operation === "DELETE"
    ) {
      await db.syncOutbox.update(existingPending.seq, {
        operation: "DELETE",
        payload: input.payload ?? existingPending.payload,
        changedFields: ["deletedAt"],
        numericDeltas: undefined,
        parentRef: existingPending.parentRef ?? derivedParentRef,
        clientTimestamp: now,
      });
      return { action: "coalesced", seq: existingPending.seq };
    }
  }

  // Rule 5: All other cases (no pending row, existing row is in_flight/failed, or DELETE->CREATE restore)
  const newItem: SyncOutboxItem = {
    opId: createSafeId("op"),
    entityTable: input.entityTable,
    entityId: input.entityId,
    operation: input.operation,
    payload: input.payload,
    baseUpdatedAt: safeBaseUpdatedAt,
    baseSnapshot: safeBaseSnapshot,
    changedFields: normalizedChangedFields,
    numericDeltas: safeNumericDeltas,
    parentRef: derivedParentRef,
    blockedByOpId: null,
    status: "pending",
    inFlightAt: null,
    retryCount: 0,
    lastError: null,
    clientTimestamp: now,
  };

  const seq = await db.syncOutbox.add(newItem);
  return { action: "inserted", seq };
}

export interface RecordUndoInput {
  readonly label: string;
  readonly precondition?: UndoPrecondition;
  readonly patches: readonly UndoPatch[];
  readonly ttlMs?: number;
}

/**
 * Records a compensating undo journal entry (must be called inside an active Dexie rw transaction
 * that includes db.undoJournal).
 */
export async function recordUndoEntry(input: RecordUndoInput): Promise<string> {
  const now = Date.now();
  const undoId = createSafeId("undo");
  const entry: UndoJournalEntry = {
    undoId,
    label: input.label,
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? UNDO_JOURNAL_TTL_MS),
    consumedAt: null,
    precondition: input.precondition,
    patches: input.patches,
  };
  await db.undoJournal.put(entry);
  return undoId;
}

export interface ExecuteUndoResult {
  readonly ok: boolean;
  readonly message: string;
  readonly reason?: "not_found" | "already_consumed" | "precondition_failed";
  readonly affectedTables: readonly EntityTableName[];
}

type DynamicDomainRecord = SyncRecordMeta & Record<string, unknown>;

/**
 * Atomically executes a compensating undo journal entry inside a single Dexie rw transaction.
 * Supports out-of-order undo via numeric_delta patches, guards against cycle/epoch conflicts
 * via precondition checks, and enqueues matching compensating operations into syncOutbox.
 */
export interface CascadeChildMediaResult {
  readonly undoPatches: readonly UndoPatch[];
  readonly touchedMedia: boolean;
}

/**
 * Layer 7 Client-Side Parent Deletion / Undo Cascade Hygiene (must run inside
 * an active Dexie rw tx that includes `db.mediaAttachments`, `db.pendingBlobs`,
 * and `db.syncOutbox`):
 * - `"pending_upload"` / `"failed"` children: immediately abort any in-flight XHR,
 *   revoke local blob URL, and hard-delete from both `pendingBlobs` and `mediaAttachments`.
 * - `"ready"` children: soft-delete locally (`deletedAt = now`) and return matching
 *   `field_patch` Undo patches (`{ deletedAt: null }`) so Undo restores parent + children.
 */
export async function cascadeSoftDeleteChildMediaInTx(
  parentTable: EntityTableName,
  parentEntityId: string,
  now: number,
  options: { readonly enqueueReadyDelete?: boolean } = {},
): Promise<CascadeChildMediaResult> {
  const parentModule = PARENT_MODULE_BY_ENTITY_TABLE[parentTable];
  if (!parentModule) {
    return { undoPatches: [], touchedMedia: false };
  }

  const children = await db.mediaAttachments
    .where("[parentModule+parentEntityId]")
    .equals([parentModule, parentEntityId])
    .filter((row) => row.deletedAt === null)
    .toArray();

  if (children.length === 0) {
    return { undoPatches: [], touchedMedia: false };
  }

  const undoPatches: UndoPatch[] = [];

  for (const child of children) {
    if (child.status !== "ready") {
      abortActiveMediaUpload(child.id);
      notifyRevokeMediaLocalUrl(child.id);
      await db.pendingBlobs.delete(child.id);
      await db.mediaAttachments.delete(child.id);
      continue;
    }

    const softDeletedChild = {
      ...child,
      deletedAt: now,
      updatedAt: now,
      syncStatus: "pending" as const,
      hasEverSynced: true,
    };
    await db.mediaAttachments.put(softDeletedChild);

    if (options.enqueueReadyDelete) {
      await enqueueOutboxOp({
        entityTable: "mediaAttachments",
        entityId: child.id,
        operation: "DELETE",
        payload: {
          id: child.id,
          deletedAt: now,
          updatedAt: now,
        },
        baseUpdatedAt: child.updatedAt,
        baseSnapshot: toPlainPayload(child),
        changedFields: ["deletedAt"],
        parentRef: { table: parentTable, id: parentEntityId },
        clientTimestamp: now,
      });
    }

    undoPatches.push({
      kind: "field_patch",
      table: "mediaAttachments",
      entityId: child.id,
      previousFields: { deletedAt: null },
    });
  }

  return { undoPatches, touchedMedia: true };
}

export async function executeUndo(undoId: string): Promise<ExecuteUndoResult> {
  const txTables = [
    ...getAllDomainTables(),
    db.pendingBlobs,
    db.syncOutbox,
    db.undoJournal,
  ];

  return db.transaction("rw", txTables, async () => {
    const entry = await db.undoJournal.get(undoId);
    if (!entry) {
      return {
        ok: false,
        reason: "not_found" as const,
        message: "Không tìm thấy giao dịch cần hoàn tác.",
        affectedTables: [],
      };
    }

    if (entry.consumedAt !== null) {
      return {
        ok: false,
        reason: "already_consumed" as const,
        message: "Giao dịch này đã được hoàn tác trước đó.",
        affectedTables: [],
      };
    }

    if (entry.precondition) {
      const preTable = getDomainTable(entry.precondition.table);
      const target = (await preTable.get(
        entry.precondition.entityId,
      )) as unknown as DynamicDomainRecord | undefined;

      if (
        !target ||
        target[entry.precondition.field] !== entry.precondition.expectedValue
      ) {
        return {
          ok: false,
          reason: "precondition_failed" as const,
          message: entry.precondition.conflictMessage,
          affectedTables: [],
        };
      }
    }

    const now = nowSynced();
    const touchedTables = new Set<EntityTableName>();

    // Apply patches in reverse order so multi-step edits unwind cleanly
    const orderedPatches = [...entry.patches].reverse();

    for (const patch of orderedPatches) {
      const table = db.table<DynamicDomainRecord, string>(patch.table);
      const current = await table.get(patch.entityId);
      if (!current) continue;

      const currentSnapshot = toPlainPayload(current);
      const currentParentRef = extractParentRef(
        patch.table,
        currentSnapshot,
        currentSnapshot,
      );

      if (patch.kind === "create_inverse") {
        if (current.deletedAt !== null) continue;

        const outboxRes = await enqueueOutboxOp({
          entityTable: patch.table,
          entityId: patch.entityId,
          operation: "DELETE",
          payload: {
            id: patch.entityId,
            deletedAt: now,
            updatedAt: now,
          },
          baseUpdatedAt: current.updatedAt,
          baseSnapshot: currentSnapshot,
          changedFields: ["deletedAt"],
          parentRef: currentParentRef,
          clientTimestamp: now,
        });

        const nextRecord: DynamicDomainRecord = {
          ...current,
          deletedAt: now,
          updatedAt: now,
          syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          hasEverSynced: current.hasEverSynced ?? false,
        };
        await table.put(nextRecord);
        touchedTables.add(patch.table);

        // Cascade-clean any pending_upload blobs (abort XHR + delete) & soft-delete ready children
        const mediaCascade = await cascadeSoftDeleteChildMediaInTx(
          patch.table,
          patch.entityId,
          now,
          { enqueueReadyDelete: outboxRes.action === "annihilated" },
        );
        if (mediaCascade.touchedMedia) {
          touchedTables.add("mediaAttachments");
        }
      } else if (patch.kind === "numeric_delta") {
        const nextRecord: DynamicDomainRecord = {
          ...current,
          updatedAt: now,
          syncStatus: "pending",
        };
        const reverseDeltas: Record<string, number> = {};
        const minZeroSet = new Set(patch.minZeroFields ?? []);

        for (const [field, forwardDelta] of Object.entries(patch.deltas)) {
          const prevNumeric =
            typeof current[field] === "number" && Number.isFinite(current[field])
              ? (current[field] as number)
              : 0;
          const rawNext = prevNumeric - forwardDelta;
          const clampedNext = minZeroSet.has(field)
            ? Math.max(0, rawNext)
            : rawNext;
          nextRecord[field] = clampedNext;
          reverseDeltas[field] = clampedNext - prevNumeric;
        }

        await table.put(nextRecord);
        await enqueueOutboxOp({
          entityTable: patch.table,
          entityId: patch.entityId,
          operation: "UPDATE",
          payload: toPlainPayload(nextRecord),
          baseUpdatedAt: current.updatedAt,
          baseSnapshot: currentSnapshot,
          changedFields: Object.keys(reverseDeltas),
          numericDeltas: reverseDeltas,
          parentRef: currentParentRef,
          clientTimestamp: now,
        });
        touchedTables.add(patch.table);
      } else if (patch.kind === "field_patch") {
        // Crucial rule: Restoring a soft-deleted record that has NEVER synced to the server
        // (created & deleted offline) MUST enqueue operation: "CREATE" with full payload —
        // EXCEPT for `mediaAttachments`, where `/sync/push` strictly forbids `CREATE`
        // (ready attachments always exist on the server and restore via `UPDATE`).
        const isRestoringNeverSynced =
          patch.table !== "mediaAttachments" &&
          current.deletedAt !== null &&
          patch.previousFields.deletedAt === null &&
          current.hasEverSynced !== true;

        const nextRecord: DynamicDomainRecord = {
          ...current,
          ...patch.previousFields,
          updatedAt: now,
          syncStatus: "pending",
        };

        await table.put(nextRecord);
        await enqueueOutboxOp({
          entityTable: patch.table,
          entityId: patch.entityId,
          operation: isRestoringNeverSynced ? "CREATE" : "UPDATE",
          payload: toPlainPayload(nextRecord),
          baseUpdatedAt: isRestoringNeverSynced ? null : current.updatedAt,
          baseSnapshot: isRestoringNeverSynced ? null : currentSnapshot,
          changedFields: isRestoringNeverSynced
            ? undefined
            : Object.keys(patch.previousFields),
          parentRef: currentParentRef,
          clientTimestamp: now,
        });
        touchedTables.add(patch.table);
      }
    }

    await db.undoJournal.update(undoId, { consumedAt: now });

    return {
      ok: true,
      message: `Đã hoàn tác: ${entry.label}`,
      affectedTables: [...touchedTables],
    };
  });
}

/**
 * Purges expired undoJournal entries and hard-deletes local-only soft-deleted tombstones
 * (hasEverSynced !== true && deletedAt !== null) once no active undoJournal or syncOutbox
 * rows reference them.
 */
export async function pruneExpiredUndoAndTombstones(
  now = Date.now(),
): Promise<{ readonly prunedUndoCount: number; readonly prunedTombstoneCount: number }> {
  const txTables = [
    ...getAllDomainTables(),
    db.pendingBlobs,
    db.syncOutbox,
    db.undoJournal,
  ];

  return db.transaction("rw", txTables, async () => {
    const expiredUndoIds = await db.undoJournal
      .where("expiresAt")
      .below(now)
      .primaryKeys();

    if (expiredUndoIds.length > 0) {
      await db.undoJournal.bulkDelete(expiredUndoIds);
    }

    const activeUndoEntries = await db.undoJournal.toArray();
    const outboxEntries = await db.syncOutbox.toArray();
    const pendingBlobIds = await db.pendingBlobs.toCollection().primaryKeys();

    const protectedEntityKeys = new Set<string>();
    for (const entry of activeUndoEntries) {
      if (entry.consumedAt !== null) continue;
      for (const patch of entry.patches) {
        protectedEntityKeys.add(`${patch.table}:${patch.entityId}`);
      }
    }
    for (const op of outboxEntries) {
      protectedEntityKeys.add(`${op.entityTable}:${op.entityId}`);
    }
    for (const attachmentId of pendingBlobIds) {
      protectedEntityKeys.add(`mediaAttachments:${attachmentId}`);
    }

    let prunedTombstoneCount = 0;

    for (const tableName of DOMAIN_TABLE_NAMES) {
      const table = db.table<DynamicDomainRecord, string>(tableName);
      // Filter in JS rather than indexing nullable/boolean columns (W3C IDB compliance)
      const candidates = await table
        .filter(
          (rec) =>
            rec.deletedAt !== null &&
            rec.hasEverSynced !== true &&
            !protectedEntityKeys.has(`${tableName}:${rec.id}`),
        )
        .primaryKeys();

      if (candidates.length > 0) {
        await table.bulkDelete(candidates);
        prunedTombstoneCount += candidates.length;
      }
    }

    return {
      prunedUndoCount: expiredUndoIds.length,
      prunedTombstoneCount,
    };
  });
}
