import { db } from "@/db/tanage-db";
import type {
  EntityTableName,
  SyncOperationKind,
  SyncOutboxItem,
  SyncRecordMeta,
} from "@/db/tanage-db";
import { networkController } from "@/sync/network-controller";
import type { ValidatedEntityRecord } from "../../shared/contracts";

export class OfflineTransportError extends Error {
  readonly code = "OFFLINE_TRANSPORT" as const;

  constructor(
    message = "Thiết bị đang ngoại tuyến hoặc đang bật chế độ Giả lập Offline.",
  ) {
    super(message);
    this.name = "OfflineTransportError";
  }
}

export class UnauthorizedSyncError extends Error {
  readonly code = "UNAUTHORIZED" as const;

  constructor(
    message = "Phiên đăng nhập đã hết hạn hoặc bị thu hồi. Vui lòng quét lại Face ID / Vân tay hoặc Mã OTP.",
  ) {
    super(message);
    this.name = "UnauthorizedSyncError";
  }
}

export interface PushBatchQuarantinedItem {
  readonly seq: number;
  readonly opId: string;
  readonly entityTable: EntityTableName;
  readonly entityId: string;
  readonly operation: SyncOperationKind;
  readonly reason: string;
}

export interface PushBatchAuthoritativeUpdate {
  readonly entityTable: EntityTableName;
  readonly entityId: string;
  readonly record: ValidatedEntityRecord;
}

export interface PushBatchResult {
  readonly acknowledgedSeqs: readonly number[];
  readonly quarantined: readonly PushBatchQuarantinedItem[];
  readonly authoritativeUpdates: readonly PushBatchAuthoritativeUpdate[];
  readonly appliedCursors: readonly number[];
  readonly hasStaleOrMerged: boolean;
  readonly serverTimestamp: number;
  readonly serverCursor: number;
  readonly nextCursor: number;
}

export interface PullDeltaChange {
  readonly cursor: number;
  readonly entityTable: EntityTableName;
  readonly entityId: string;
  readonly record: SyncRecordMeta & Record<string, unknown>;
}

export interface PullDeltaResult {
  readonly cursor: number;
  readonly serverCursor: number;
  readonly hasMore: boolean;
  readonly resetRequired: boolean;
  readonly changes: readonly PullDeltaChange[];
  readonly serverTimestamp: number;
}

/**
 * Layer 4 transport contract (swappable between `HonoRpcSyncAdapter` and
 * `LoopbackCloudAdapter` without changing repositories or outbox coalescing).
 */
export interface RemoteSyncAdapter {
  readonly name: string;
  readonly isLiveNetwork: boolean;
  pushOutboxBatch(ops: readonly SyncOutboxItem[]): Promise<PushBatchResult>;
  pullChangesSince(cursor: number, limit?: number): Promise<PullDeltaResult>;
}

const LOOPBACK_CLOUD_CURSOR_KEY = "loopback_cloud_cursor";
const LOOPBACK_LATENCY_MS = 220;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * Layer 3/4 Static Loopback Cloud Adapter:
 * Simulates a 220ms cloud round-trip in local IndexedDB (`appMeta`) for static
 * or offline-only demos, failing fast whenever effective connectivity is offline.
 */
export class LoopbackCloudAdapter implements RemoteSyncAdapter {
  readonly name = "loopback-cloud-v1";
  readonly isLiveNetwork = false;

  private assertEffectiveOnline(): void {
    if (!networkController.isEffectiveOnline()) {
      throw new OfflineTransportError();
    }
  }

  private async readCloudCursor(): Promise<number> {
    const row = await db.appMeta.get(LOOPBACK_CLOUD_CURSOR_KEY);
    return typeof row?.value === "number" && Number.isFinite(row.value)
      ? row.value
      : 0;
  }

  async pushOutboxBatch(
    ops: readonly SyncOutboxItem[],
  ): Promise<PushBatchResult> {
    this.assertEffectiveOnline();

    if (typeof window !== "undefined") {
      await sleep(LOOPBACK_LATENCY_MS);
    }

    this.assertEffectiveOnline();

    const serverTimestamp = Date.now();
    const prevCursor = await this.readCloudCursor();
    const appliedCursors: number[] = [];
    let nextCursor = prevCursor;

    const acknowledgedSeqs: number[] = [];
    for (const op of ops) {
      if (typeof op.seq === "number") {
        acknowledgedSeqs.push(op.seq);
        nextCursor += 1;
        appliedCursors.push(nextCursor);
      }
    }

    await db.appMeta.put({
      key: LOOPBACK_CLOUD_CURSOR_KEY,
      value: nextCursor,
    });

    return {
      acknowledgedSeqs,
      quarantined: [],
      authoritativeUpdates: [],
      appliedCursors,
      hasStaleOrMerged: false,
      serverTimestamp,
      serverCursor: nextCursor,
      nextCursor,
    };
  }

  async pullChangesSince(cursor: number): Promise<PullDeltaResult> {
    this.assertEffectiveOnline();

    const cloudCursor = await this.readCloudCursor();
    const safeCursor = Math.max(cursor, cloudCursor);
    return {
      cursor: safeCursor,
      serverCursor: safeCursor,
      hasMore: false,
      resetRequired: false,
      changes: [],
      serverTimestamp: Date.now(),
    };
  }
}

export const loopbackCloudAdapter: RemoteSyncAdapter =
  new LoopbackCloudAdapter();
export const defaultRemoteSyncAdapter: RemoteSyncAdapter = loopbackCloudAdapter;
