import Dexie from "dexie";
import { hc } from "hono/client";
import {
  db,
  getAllDomainTables,
  getOrCreateDeviceId,
  setClockOffsetMs,
} from "@/db/tanage-db";
import type {
  EntityTableName,
  SyncOutboxItem,
  SyncRecordMeta,
} from "@/db/tanage-db";
import { tanageQueryClient } from "@/queries/query-client";
import { tableToDomainQueryKey } from "@/queries/query-keys";
import { networkController } from "@/sync/network-controller";
import {
  OfflineTransportError,
  UnauthorizedSyncError,
} from "@/sync/remote-adapter";
import type {
  PullDeltaChange,
  PullDeltaResult,
  PushBatchAuthoritativeUpdate,
  PushBatchQuarantinedItem,
  PushBatchResult,
  RemoteSyncAdapter,
} from "@/sync/remote-adapter";
import type {
  ApiErrorEnvelope,
  OutboxPushOperation,
  ValidatedEntityRecord,
} from "../../shared/contracts";
import type { TanageApiApp } from "../../server/app";

type DynamicDomainRecord = SyncRecordMeta & Record<string, unknown>;

export function createTanageRpcClient(baseUrl = "") {
  return hc<TanageApiApp>(baseUrl, {
    init: {
      credentials: "include",
    },
  });
}

const defaultRpcClient = createTanageRpcClient("");

function sanitizeWirePayload(
  payload: Record<string, unknown> | null,
  op: SyncOutboxItem,
): Record<string, unknown> {
  if (!payload) {
    return {
      id: op.entityId,
      updatedAt: op.clientTimestamp,
      ...(op.operation === "DELETE" ? { deletedAt: op.clientTimestamp } : {}),
    };
  }

  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "hasEverSynced") continue;
    clean[key] = value;
  }
  return clean;
}

function mapOutboxItemToWireOp(op: SyncOutboxItem): OutboxPushOperation {
  return {
    opId: op.opId,
    seq: op.seq ?? 1,
    entityTable: op.entityTable,
    entityId: op.entityId,
    operation: op.operation,
    clientTimestamp: op.clientTimestamp,
    baseUpdatedAt: op.baseUpdatedAt ?? null,
    ...(op.changedFields && op.changedFields.length > 0
      ? { changedFields: [...op.changedFields] }
      : {}),
    ...(op.numericDeltas && Object.keys(op.numericDeltas).length > 0
      ? { numericDeltas: { ...op.numericDeltas } }
      : {}),
    payload: sanitizeWirePayload(op.payload, op),
  };
}

function extractQuarantinedFrom422(
  ops: readonly SyncOutboxItem[],
  envelope: ApiErrorEnvelope,
): PushBatchQuarantinedItem[] {
  const issues = envelope.error.issues ?? [];
  const reasonByIndex = new Map<number, string>();

  for (const issue of issues) {
    const match = /^operations\.(\d+)(?:\.|$)/.exec(issue.path);
    if (!match) continue;
    const idx = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(idx) && idx >= 0 && idx < ops.length) {
      if (!reasonByIndex.has(idx)) {
        reasonByIndex.set(idx, `${issue.path}: ${issue.message}`);
      }
    }
  }

  if (reasonByIndex.size > 0) {
    const targeted: PushBatchQuarantinedItem[] = [];
    for (const [idx, reason] of reasonByIndex.entries()) {
      const op = ops[idx];
      if (!op || op.seq === undefined) continue;
      targeted.push({
        seq: op.seq,
        opId: op.opId,
        entityTable: op.entityTable,
        entityId: op.entityId,
        operation: op.operation,
        reason,
      });
    }
    return targeted;
  }

  return ops
    .filter((op): op is SyncOutboxItem & { readonly seq: number } =>
      typeof op.seq === "number",
    )
    .map((op) => ({
      seq: op.seq,
      opId: op.opId,
      entityTable: op.entityTable,
      entityId: op.entityId,
      operation: op.operation,
      reason: envelope.error.message,
    }));
}

export interface ApiHealthProbeResult {
  readonly ok: boolean;
  readonly latencyMs: number | null;
  readonly serverCursor: number | null;
  readonly connectedDevices: number | null;
  readonly serverTime: number | null;
  readonly error: string | null;
}

/**
 * Probes `GET /api/v1/health` via end-to-end typed `hc<TanageApiApp>`,
 * records RTT latency and synchronizes `clockOffsetMs`.
 */
export async function probeTanageApiHealth(): Promise<ApiHealthProbeResult> {
  if (!networkController.isEffectiveOnline()) {
    return {
      ok: false,
      latencyMs: null,
      serverCursor: null,
      connectedDevices: null,
      serverTime: null,
      error: "Thiết bị đang ngoại tuyến hoặc bật Giả lập Offline.",
    };
  }

  const startedAt =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    const res = await defaultRpcClient.api.v1.health.$get();
    const endedAt =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const latencyMs = Math.max(1, Math.round(endedAt - startedAt));

    if (res.status !== 200) {
      return {
        ok: false,
        latencyMs,
        serverCursor: null,
        connectedDevices: null,
        serverTime: null,
        error: `Máy chủ phản hồi mã HTTP ${res.status}`,
      };
    }

    const body = await res.json();
    await setClockOffsetMs(body.serverTime - Date.now(), true);

    return {
      ok: true,
      latencyMs,
      serverCursor: body.serverCursor,
      connectedDevices: body.connectedDevices,
      serverTime: body.serverTime,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: null,
      serverCursor: null,
      connectedDevices: null,
      serverTime: null,
      error:
        error instanceof Error
          ? error.message
          : "Không thể kết nối tới cổng API Tanage.",
    };
  }
}

/**
 * Marks rejected ops as `"quarantined"` and cascades `"blocked_by_quarantine"`
 * to all downstream `pending`/`failed` ops targeting the same record or
 * referencing a quarantined parent `CREATE` via `parentRef`.
 */
export async function quarantineOpsWithDominoCascade(
  quarantinedItems: readonly PushBatchQuarantinedItem[],
): Promise<number> {
  if (quarantinedItems.length === 0) return 0;

  return db.transaction("rw", db.syncOutbox, async () => {
    let blockedCount = 0;

    for (const item of quarantinedItems) {
      await db.syncOutbox.update(item.seq, {
        status: "quarantined",
        inFlightAt: null,
        blockedByOpId: null,
        lastError: item.reason,
      });
    }

    const allCandidateRows = await db.syncOutbox
      .where("[status+seq]")
      .between(["pending", Dexie.minKey], ["pending", Dexie.maxKey])
      .toArray();
    const failedCandidateRows = await db.syncOutbox
      .where("[status+seq]")
      .between(["failed", Dexie.minKey], ["failed", Dexie.maxKey])
      .toArray();
    const inFlightCandidateRows = await db.syncOutbox
      .where("[status+seq]")
      .between(["in_flight", Dexie.minKey], ["in_flight", Dexie.maxKey])
      .toArray();

    const candidates = [
      ...allCandidateRows,
      ...failedCandidateRows,
      ...inFlightCandidateRows,
    ].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

    // Track blocked entity keys -> root quarantined opId (transitive domino closure)
    const quarantinedSeqSet = new Set(quarantinedItems.map((q) => q.seq));
    const blockedSelfKeys = new Map<string, string>();
    const blockedParentCreateKeys = new Map<string, string>();

    for (const item of quarantinedItems) {
      const entityKey = `${item.entityTable}:${item.entityId}`;
      blockedSelfKeys.set(entityKey, item.opId);
      if (item.operation === "CREATE") {
        blockedParentCreateKeys.set(entityKey, item.opId);
      }
    }

    for (const row of candidates) {
      if (row.seq === undefined || quarantinedSeqSet.has(row.seq)) continue;
      const selfKey = `${row.entityTable}:${row.entityId}`;
      const parentKey = row.parentRef
        ? `${row.parentRef.table}:${row.parentRef.id}`
        : null;

      const rootOpId =
        blockedSelfKeys.get(selfKey) ??
        (parentKey ? blockedParentCreateKeys.get(parentKey) : undefined);

      if (rootOpId) {
        await db.syncOutbox.update(row.seq, {
          status: "blocked_by_quarantine",
          inFlightAt: null,
          blockedByOpId: rootOpId,
          lastError: `Tạm khóa đẩy do phụ thuộc mục cách ly (${rootOpId}).`,
        });
        blockedCount += 1;
        blockedSelfKeys.set(selfKey, rootOpId);
        if (row.operation === "CREATE") {
          blockedParentCreateKeys.set(selfKey, rootOpId);
        }
      }
    }

    return blockedCount;
  });
}

export interface QuarantineActionResult {
  readonly ok: boolean;
  readonly affectedCount: number;
  readonly message: string;
}

async function invalidateDomainsForTables(
  tables: ReadonlySet<EntityTableName>,
): Promise<void> {
  const seen = new Set<string>();
  const tasks: Promise<void>[] = [];
  for (const table of tables) {
    const key = tableToDomainQueryKey(table);
    const sig = key.join(":");
    if (!seen.has(sig)) {
      seen.add(sig);
      tasks.push(tanageQueryClient.invalidateQueries({ queryKey: key }));
    }
  }
  await Promise.all(tasks);
}

/**
 * Atomically rolls back a quarantined operation (and all cascading
 * `blocked_by_quarantine` child operations) in reverse causal order:
 * - Restores `baseSnapshot` for UPDATE/DELETE ops (eliminating local ghost data).
 * - Hard-deletes orphan records for quarantined CREATE ops.
 * - Clears all rolled-back rows from `syncOutbox` and refreshes TanStack Query once.
 */
export async function rollbackQuarantinedOp(
  seq: number,
): Promise<QuarantineActionResult> {
  const dirtyTables = new Set<EntityTableName>();
  const txTables = [...getAllDomainTables(), db.syncOutbox];

  const affectedCount = await db.transaction("rw", txTables, async () => {
    const rootOp = await db.syncOutbox.get(seq);
    if (!rootOp) return 0;

    const blockedRows = await db.syncOutbox
      .where("[status+seq]")
      .between(
        ["blocked_by_quarantine", Dexie.minKey],
        ["blocked_by_quarantine", Dexie.maxKey],
      )
      .filter((row) => row.blockedByOpId === rootOp.opId)
      .toArray();

    // Unwind newest dependent child ops first, then root op last
    const unwindOrder = [...blockedRows, rootOp].sort(
      (a, b) => (b.seq ?? 0) - (a.seq ?? 0),
    );

    const seqsToDelete: number[] = [];

    for (const op of unwindOrder) {
      const table = db.table<DynamicDomainRecord, string>(op.entityTable);
      if (op.operation === "CREATE" || op.baseSnapshot === null) {
        await table.delete(op.entityId);
      } else {
        await table.put(op.baseSnapshot as unknown as DynamicDomainRecord);
      }
      dirtyTables.add(op.entityTable);
      if (op.seq !== undefined) {
        seqsToDelete.push(op.seq);
      }
    }

    if (seqsToDelete.length > 0) {
      await db.syncOutbox.bulkDelete(seqsToDelete);
    }

    return unwindOrder.length;
  });

  if (affectedCount === 0) {
    return {
      ok: false,
      affectedCount: 0,
      message: "Không tìm thấy mục lỗi cần hoàn nguyên trong syncOutbox.",
    };
  }

  await invalidateDomainsForTables(dirtyTables);

  return {
    ok: true,
    affectedCount,
    message:
      affectedCount > 1
        ? `Đã hoàn nguyên mục lỗi và ${affectedCount - 1} mục phụ thuộc khớp máy chủ.`
        : "Đã hoàn nguyên bản ghi gốc & xóa mục lỗi khỏi hàng đợi.",
  };
}

/**
 * Unlocks a quarantined op and every child op blocked by it back to `"pending"`
 * so the caller can immediately trigger `foregroundSyncEngine.scheduleFlush()`.
 */
export async function retryQuarantinedOp(
  seq: number,
  onUnlocked?: () => void,
): Promise<QuarantineActionResult> {
  const unlockedCount = await db.transaction("rw", db.syncOutbox, async () => {
    const rootOp = await db.syncOutbox.get(seq);
    if (!rootOp || rootOp.seq === undefined) return 0;

    const blockedRows = await db.syncOutbox
      .where("[status+seq]")
      .between(
        ["blocked_by_quarantine", Dexie.minKey],
        ["blocked_by_quarantine", Dexie.maxKey],
      )
      .filter((row) => row.blockedByOpId === rootOp.opId)
      .toArray();

    const toUnlock = [rootOp, ...blockedRows];
    for (const op of toUnlock) {
      if (op.seq === undefined) continue;
      await db.syncOutbox.update(op.seq, {
        status: "pending",
        blockedByOpId: null,
        inFlightAt: null,
        lastError: null,
        retryCount: 0,
      });
    }

    return toUnlock.length;
  });

  if (unlockedCount === 0) {
    return {
      ok: false,
      affectedCount: 0,
      message: "Không tìm thấy mục cách ly để mở khóa thử lại.",
    };
  }

  onUnlocked?.();

  return {
    ok: true,
    affectedCount: unlockedCount,
    message:
      unlockedCount > 1
        ? `Đã mở khóa ${unlockedCount} mục (bao gồm bản ghi con) và xếp lịch đẩy lại.`
        : "Đã đưa mục lỗi về hàng đợi và thử đẩy lại.",
  };
}

/**
 * Layer 4 Live Hono RPC Sync Adapter (`hc<TanageApiApp>`):
 * - End-to-end type-safe `/api/v1/sync/push` & `/api/v1/sync/pull`
 * - Smooth `clockOffsetMs` calibration on every 200 response
 * - Classifies 200 outcomes (`applied`, `duplicate_ignored`, `stale_ignored`,
 *   `rejected_validation`) and 422 `ApiErrorEnvelope` issues cleanly
 */
export class HonoRpcSyncAdapter implements RemoteSyncAdapter {
  readonly name = "hono-rpc-v1";
  readonly isLiveNetwork = true;
  private readonly client: ReturnType<typeof createTanageRpcClient>;

  constructor(baseUrl = "") {
    this.client = createTanageRpcClient(baseUrl);
  }

  private assertEffectiveOnline(): void {
    if (!networkController.isEffectiveOnline()) {
      throw new OfflineTransportError();
    }
  }

  async pushOutboxBatch(
    ops: readonly SyncOutboxItem[],
  ): Promise<PushBatchResult> {
    this.assertEffectiveOnline();

    if (ops.length === 0) {
      return {
        acknowledgedSeqs: [],
        quarantined: [],
        authoritativeUpdates: [],
        appliedCursors: [],
        hasStaleOrMerged: false,
        serverTimestamp: Date.now(),
        serverCursor: 0,
        nextCursor: 0,
      };
    }

    const deviceId = await getOrCreateDeviceId();
    const wireOperations = ops.map(mapOutboxItemToWireOp);

    let res: Awaited<
      ReturnType<typeof this.client.api.v1.sync.push.$post>
    >;
    try {
      res = await this.client.api.v1.sync.push.$post({
        header: { "x-tanage-device-id": deviceId },
        json: {
          deviceId,
          operations: wireOperations,
        },
      });
    } catch (error) {
      if (!networkController.isEffectiveOnline()) {
        throw new OfflineTransportError();
      }
      throw error instanceof Error
        ? error
        : new Error("Không thể kết nối máy chủ đồng bộ Tanage.");
    }

    const rawStatus: number = res.status;

    if (res.status === 422) {
      const errEnvelope = await res.json();
      const quarantined = extractQuarantinedFrom422(ops, errEnvelope);
      return {
        acknowledgedSeqs: [],
        quarantined,
        authoritativeUpdates: [],
        appliedCursors: [],
        hasStaleOrMerged: true,
        serverTimestamp: Date.now(),
        serverCursor: 0,
        nextCursor: 0,
      };
    }

    if (res.status === 401) {
      const errEnvelope = await res.json();
      throw new UnauthorizedSyncError(errEnvelope.error.message);
    }

    if (res.status === 400) {
      const errEnvelope = await res.json();
      throw new Error(errEnvelope.error.message);
    }

    if (res.status !== 200) {
      throw new Error(`Lỗi máy chủ đồng bộ (HTTP ${rawStatus}).`);
    }

    const body = await res.json();
    await setClockOffsetMs(body.serverTime - Date.now(), true);

    const opById = new Map<string, SyncOutboxItem>();
    for (const op of ops) {
      opById.set(op.opId, op);
    }

    const acknowledgedSeqs: number[] = [];
    const quarantined: PushBatchQuarantinedItem[] = [];
    const authoritativeUpdates: PushBatchAuthoritativeUpdate[] = [];
    const appliedCursors: number[] = [];
    let hasStaleOrMerged = false;

    for (const item of body.results) {
      const sourceOp = opById.get(item.opId);
      if (!sourceOp || sourceOp.seq === undefined) continue;

      if (item.outcome === "rejected_validation") {
        hasStaleOrMerged = true;
        quarantined.push({
          seq: sourceOp.seq,
          opId: sourceOp.opId,
          entityTable: sourceOp.entityTable,
          entityId: sourceOp.entityId,
          operation: sourceOp.operation,
          reason:
            item.reason ??
            "Máy chủ từ chối bản ghi do vi phạm kiểm duyệt hợp đồng dữ liệu.",
        });
        continue;
      }

      acknowledgedSeqs.push(sourceOp.seq);

      if (item.outcome === "applied") {
        appliedCursors.push(item.serverCursor);
      } else if (item.outcome === "stale_ignored") {
        hasStaleOrMerged = true;
      }

      if (item.authoritativeRecord) {
        hasStaleOrMerged = true;
        authoritativeUpdates.push({
          entityTable: sourceOp.entityTable,
          entityId: sourceOp.entityId,
          record: item.authoritativeRecord as ValidatedEntityRecord,
        });
      }
    }

    return {
      acknowledgedSeqs,
      quarantined,
      authoritativeUpdates,
      appliedCursors,
      hasStaleOrMerged,
      serverTimestamp: body.serverTime,
      serverCursor: body.serverCursor,
      nextCursor: body.serverCursor,
    };
  }

  async pullChangesSince(
    cursor: number,
    limit = 100,
  ): Promise<PullDeltaResult> {
    this.assertEffectiveOnline();

    const deviceId = await getOrCreateDeviceId();

    let res: Awaited<
      ReturnType<typeof this.client.api.v1.sync.pull.$get>
    >;
    try {
      res = await this.client.api.v1.sync.pull.$get({
        header: { "x-tanage-device-id": deviceId },
        query: {
          sinceCursor: String(Math.max(0, Math.floor(cursor))),
          limit: String(Math.max(1, Math.min(200, Math.floor(limit)))),
        },
      });
    } catch (error) {
      if (!networkController.isEffectiveOnline()) {
        throw new OfflineTransportError();
      }
      throw error instanceof Error
        ? error
        : new Error("Không thể kéo dữ liệu mới từ máy chủ Tanage.");
    }

    const rawStatus: number = res.status;

    if (res.status === 401) {
      const errEnvelope = await res.json();
      throw new UnauthorizedSyncError(errEnvelope.error.message);
    }

    if (res.status === 422) {
      const errEnvelope = await res.json();
      throw new Error(errEnvelope.error.message);
    }

    if (res.status !== 200) {
      throw new Error(`Lỗi kéo dữ liệu đồng bộ (HTTP ${rawStatus}).`);
    }

    const body = await res.json();
    await setClockOffsetMs(body.serverTime - Date.now(), true);

    const changes: PullDeltaChange[] = body.changes.map((entry) => ({
      cursor: entry.cursor,
      entityTable: entry.entityTable,
      entityId: entry.entityId,
      record: entry.record as unknown as SyncRecordMeta &
        Record<string, unknown>,
    }));

    return {
      cursor: body.nextCursor,
      serverCursor: body.serverCursor,
      hasMore: body.hasMore,
      resetRequired: body.resetRequired,
      changes,
      serverTimestamp: body.serverTime,
    };
  }
}

export const honoRpcSyncAdapter = new HonoRpcSyncAdapter("");
