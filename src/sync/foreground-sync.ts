import { useSyncExternalStore } from "react";
import Dexie from "dexie";
import { enqueueOutboxOp } from "@/db/journal-ops";
import {
  APP_META_KEYS,
  DOMAIN_TABLE_NAMES,
  db,
  getAllDomainTables,
  getLastServerCursor,
  nowSynced,
  setLastServerCursor,
  toPlainPayload,
} from "@/db/tanage-db";
import type {
  EntityTableName,
  SyncOutboxItem,
  SyncRecordMeta,
} from "@/db/tanage-db";
import { tanageQueryClient } from "@/queries/query-client";
import { tableToDomainQueryKey } from "@/queries/query-keys";
import {
  honoRpcSyncAdapter,
  quarantineOpsWithDominoCascade,
} from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import {
  OfflineTransportError,
  UnauthorizedSyncError,
  loopbackCloudAdapter,
} from "@/sync/remote-adapter";
import type {
  PullDeltaChange,
  PushBatchAuthoritativeUpdate,
  RemoteSyncAdapter,
} from "@/sync/remote-adapter";

export type ForegroundSyncTrigger =
  | "mount"
  | "visibility"
  | "bfcache"
  | "manual-online"
  | "manual-button"
  | "mutation"
  | "retry"
  | "sse-push"
  | "sse-catchup";

export type ForegroundSyncPhase = "idle" | "syncing" | "backoff" | "offline";

export interface ForegroundSyncSnapshot {
  readonly phase: ForegroundSyncPhase;
  readonly isSyncing: boolean;
  readonly adapterName: string;
  readonly lastSyncedAt: number | null;
  readonly localCursor: number;
  readonly serverCursor: number;
  readonly lastError: string | null;
  readonly nextRetryAt: number | null;
  readonly lastTrigger: ForegroundSyncTrigger | null;
}

const WAKEUP_STABILIZE_DELAY_MS = 180;
const MUTATION_FLUSH_DEBOUNCE_MS = 120;
const STALE_IN_FLIGHT_MS = 45_000;
const OUTBOX_BATCH_LIMIT = 25;
const MAX_BATCHES_PER_CYCLE = 20;
const MAX_PULL_PAGES_PER_CYCLE = 40;
const PULL_PAGE_LIMIT = 100;
const LAST_SYNCED_META_KEY = APP_META_KEYS.LAST_SYNCED_AT;
const WEB_LOCK_NAME = "tanage:outbox-flush";

const UNRESOLVED_OUTBOX_STATUSES = [
  "pending",
  "in_flight",
  "failed",
  "quarantined",
  "blocked_by_quarantine",
] as const;

type DynamicDomainRecord = SyncRecordMeta & Record<string, unknown>;

interface UnresolvedProtection {
  readonly blockEntireRecord: boolean;
  readonly protectedFields: Set<string>;
}

async function runWithCrossTabLock<T>(
  work: () => Promise<T>,
): Promise<{ readonly acquired: boolean; readonly result?: T }> {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function"
  ) {
    let acquired = false;
    let result: T | undefined;
    await navigator.locks.request(
      WEB_LOCK_NAME,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) {
          acquired = false;
          return;
        }
        acquired = true;
        result = await work();
      },
    );
    return { acquired, result };
  }

  const result = await work();
  return { acquired: true, result };
}

/**
 * Verifies the 3-condition mathematical invariant for Cursor Fast-Forward:
 * (a) Zero stale_ignored / rejected_validation / merged authoritativeRecord items
 * (b) At least 1 operation was applied
 * (c) Sorted appliedCursors form a strictly contiguous sequence from
 *     `localCursor + 1` through `serverCursor` with zero gaps.
 */
function canFastForwardLocalCursor(
  localCursor: number,
  serverCursor: number,
  appliedCursors: readonly number[],
  hasQuarantined: boolean,
  hasStaleOrMerged: boolean,
  hasAuthoritativeUpdates: boolean,
): boolean {
  if (hasQuarantined || hasStaleOrMerged || hasAuthoritativeUpdates) {
    return false;
  }
  if (appliedCursors.length === 0) {
    return false;
  }
  const sorted = [...appliedCursors].sort((a, b) => a - b);
  if (sorted[sorted.length - 1] !== serverCursor) {
    return false;
  }
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i] !== localCursor + 1 + i) {
      return false;
    }
  }
  return true;
}

async function invalidateDomainsOnce(
  dirtyTables: ReadonlySet<EntityTableName>,
): Promise<void> {
  if (dirtyTables.size === 0) return;
  const invalidatedDomains = new Set<string>();
  const jobs: Promise<void>[] = [];

  for (const table of dirtyTables) {
    const domainKey = tableToDomainQueryKey(table);
    const serialized = domainKey.join(":");
    if (!invalidatedDomains.has(serialized)) {
      invalidatedDomains.add(serialized);
      jobs.push(tanageQueryClient.invalidateQueries({ queryKey: domainKey }));
    }
  }

  await Promise.all(jobs);
}

async function collectUnresolvedOutboxProtection(): Promise<
  Map<string, UnresolvedProtection>
> {
  const rowsByStatus = await Promise.all(
    UNRESOLVED_OUTBOX_STATUSES.map((status) =>
      db.syncOutbox
        .where("[status+seq]")
        .between([status, Dexie.minKey], [status, Dexie.maxKey])
        .toArray(),
    ),
  );

  const protectionMap = new Map<string, UnresolvedProtection>();
  for (const group of rowsByStatus) {
    for (const op of group) {
      const key = `${op.entityTable}:${op.entityId}`;
      const existing = protectionMap.get(key) ?? {
        blockEntireRecord: false,
        protectedFields: new Set<string>(),
      };

      if (
        op.operation !== "UPDATE" ||
        !op.changedFields ||
        op.changedFields.length === 0
      ) {
        protectionMap.set(key, {
          blockEntireRecord: true,
          protectedFields: existing.protectedFields,
        });
      } else {
        for (const field of op.changedFields) {
          existing.protectedFields.add(field);
        }
        if (op.numericDeltas) {
          for (const field of Object.keys(op.numericDeltas)) {
            existing.protectedFields.add(field);
          }
        }
        protectionMap.set(key, existing);
      }
    }
  }

  return protectionMap;
}

function mergeRemoteRecordWithLocalProtection(
  localRecord: DynamicDomainRecord | undefined,
  remoteRecord: DynamicDomainRecord,
  protection: UnresolvedProtection | undefined,
): DynamicDomainRecord | null {
  if (!protection) {
    return {
      ...remoteRecord,
      syncStatus: "synced",
      hasEverSynced: true,
    };
  }

  if (protection.blockEntireRecord || !localRecord) {
    return null;
  }

  // Merge non-conflicting remote fields while preserving fields edited locally in unresolved outbox
  const merged: DynamicDomainRecord = {
    ...remoteRecord,
    syncStatus: "pending",
    hasEverSynced: true,
    updatedAt: Math.max(localRecord.updatedAt, remoteRecord.updatedAt),
  };

  for (const field of protection.protectedFields) {
    if (Object.prototype.hasOwnProperty.call(localRecord, field)) {
      merged[field] = localRecord[field];
    }
  }

  return merged;
}

class ForegroundSyncEngine {
  private adapter: RemoteSyncAdapter;
  private started = false;
  private authPaused = false;
  private isFlushing = false;
  private pendingReflushTrigger: ForegroundSyncTrigger | null = null;
  private wakeupTimer: number | null = null;
  private mutationDebounceTimer: number | null = null;
  private retryTimer: number | null = null;
  private listeners = new Set<() => void>();
  private onUnauthorizedCallbacks = new Set<(reason: string) => void>();
  private unsubOnline: (() => void) | null = null;
  private unsubNetwork: (() => void) | null = null;
  private handleVisibilityChange: (() => void) | null = null;
  private handlePageShow: ((event: PageTransitionEvent) => void) | null = null;

  private snapshot: ForegroundSyncSnapshot = {
    phase: networkController.isEffectiveOnline() ? "idle" : "offline",
    isSyncing: false,
    adapterName: honoRpcSyncAdapter.name,
    lastSyncedAt: null,
    localCursor: 0,
    serverCursor: 0,
    lastError: null,
    nextRetryAt: null,
    lastTrigger: null,
  };

  constructor(adapter: RemoteSyncAdapter = honoRpcSyncAdapter) {
    this.adapter = adapter;
    this.snapshot = { ...this.snapshot, adapterName: adapter.name };
  }

  setAdapter(adapter: RemoteSyncAdapter): void {
    if (this.adapter === adapter) return;
    this.adapter = adapter;
    this.clearRetryTimer();
    this.updateSnapshot({
      adapterName: adapter.name,
      lastError: null,
      nextRetryAt: null,
    });
  }

  getAdapter(): RemoteSyncAdapter {
    return this.adapter;
  }

  setTransportMode(mode: "hono_rpc" | "loopback"): void {
    this.setAdapter(
      mode === "loopback" ? loopbackCloudAdapter : honoRpcSyncAdapter,
    );
  }

  setAuthPaused(paused: boolean): void {
    if (this.authPaused === paused) return;
    this.authPaused = paused;
    if (paused) {
      this.clearTimers();
      this.pendingReflushTrigger = null;
      this.updateSnapshot({
        phase: "idle",
        isSyncing: false,
        nextRetryAt: null,
      });
    }
  }

  isAuthPaused(): boolean {
    return this.authPaused;
  }

  onUnauthorized(callback: (reason: string) => void): () => void {
    this.onUnauthorizedCallbacks.add(callback);
    return () => {
      this.onUnauthorizedCallbacks.delete(callback);
    };
  }

  private notifyUnauthorized(reason: string): void {
    this.setAuthPaused(true);
    this.updateSnapshot({
      phase: "idle",
      isSyncing: false,
      lastError: reason,
      nextRetryAt: null,
    });
    for (const cb of this.onUnauthorizedCallbacks) {
      try {
        cb(reason);
      } catch {
        // Non-critical listener failure
      }
    }
  }

  resetRuntimeState(): void {
    this.clearTimers();
    this.pendingReflushTrigger = null;
    this.updateSnapshot({
      phase: networkController.isEffectiveOnline() ? "idle" : "offline",
      isSyncing: false,
      lastSyncedAt: null,
      localCursor: 0,
      serverCursor: 0,
      lastError: null,
      nextRetryAt: null,
      lastTrigger: null,
    });
  }

  /**
   * Queues all active (non-deleted) local Dexie records into `syncOutbox` as `CREATE`
   * operations when an Owner adopts an unbound Layer 3-4 vault against an empty server.
   */
  async enqueueActiveLocalRecordsForInitialUpload(): Promise<number> {
    const protectionMap = await collectUnresolvedOutboxProtection();
    const now = nowSynced();
    let queuedCount = 0;

    const txTables = [...getAllDomainTables(), db.syncOutbox];
    await db.transaction("rw", txTables, async () => {
      for (const tableName of DOMAIN_TABLE_NAMES) {
        // Layer 7 invariant: `/sync/push` strictly forbids `CREATE` on `mediaAttachments`
        // (attachments enter PostgreSQL exclusively via `/api/v1/media/presign-upload` + `/confirm`).
        if (tableName === "mediaAttachments") continue;
        const table = db.table<DynamicDomainRecord, string>(tableName);
        const activeRows = await table
          .filter((row) => row.deletedAt === null)
          .toArray();

        for (const row of activeRows) {
          const key = `${tableName}:${row.id}`;
          if (protectionMap.has(key)) continue;

          const pendingRow: DynamicDomainRecord = {
            ...row,
            syncStatus: "pending",
          };
          await table.put(pendingRow);
          await enqueueOutboxOp({
            entityTable: tableName,
            entityId: row.id,
            operation: "CREATE",
            payload: toPlainPayload(pendingRow),
            baseUpdatedAt: null,
            baseSnapshot: null,
            clientTimestamp: Math.min(row.updatedAt || now, now),
          });
          queuedCount += 1;
        }
      }
    });

    return queuedCount;
  }

  noteObservedServerCursor(cursor: number): void {
    if (cursor > this.snapshot.serverCursor) {
      this.updateSnapshot({ serverCursor: cursor });
    }
  }

  private updateSnapshot(patch: Partial<ForegroundSyncSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  getSnapshot = (): ForegroundSyncSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private clearTimers(): void {
    if (this.wakeupTimer !== null) {
      window.clearTimeout(this.wakeupTimer);
      this.wakeupTimer = null;
    }
    if (this.mutationDebounceTimer !== null) {
      window.clearTimeout(this.mutationDebounceTimer);
      this.mutationDebounceTimer = null;
    }
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleWakeupFlush(trigger: "visibility" | "bfcache"): void {
    if (typeof window === "undefined") return;
    if (this.wakeupTimer !== null) {
      window.clearTimeout(this.wakeupTimer);
    }
    // Mandatory 180ms grace delay so iOS WebKit finishes painting unlock/Pomodoro
    // frames and stabilizes IDBDatabase connections after waking from suspension.
    this.wakeupTimer = window.setTimeout(() => {
      this.wakeupTimer = null;
      if (document.visibilityState === "visible") {
        void this.flushOutbox(trigger);
      }
    }, WAKEUP_STABILIZE_DELAY_MS);
  }

  start(): void {
    if (this.started || typeof window === "undefined") return;
    this.started = true;

    void (async () => {
      try {
        const [lastRow, localCursor] = await Promise.all([
          db.appMeta.get(LAST_SYNCED_META_KEY),
          getLastServerCursor(),
        ]);
        this.updateSnapshot({
          lastSyncedAt:
            typeof lastRow?.value === "number" ? lastRow.value : null,
          localCursor,
          serverCursor: Math.max(this.snapshot.serverCursor, localCursor),
        });
        await this.recoverStaleInFlightRows();
      } catch {
        // DB might still be opening; flushOutbox also calls recoverStaleInFlightRows
      }
      void this.flushOutbox("mount");
    })();

    this.handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        this.scheduleWakeupFlush("visibility");
      } else {
        if (this.wakeupTimer !== null) {
          window.clearTimeout(this.wakeupTimer);
          this.wakeupTimer = null;
        }
        this.clearRetryTimer();
        if (this.snapshot.phase === "backoff") {
          this.updateSnapshot({ nextRetryAt: null });
        }
      }
    };

    this.handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        this.scheduleWakeupFlush("bfcache");
      }
    };

    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    window.addEventListener("pageshow", this.handlePageShow);

    this.unsubOnline = networkController.onBecomeOnline(() => {
      this.clearRetryTimer();
      void this.flushOutbox("manual-online");
    });

    this.unsubNetwork = networkController.subscribe(() => {
      if (!networkController.isEffectiveOnline()) {
        this.clearRetryTimer();
        this.updateSnapshot({
          phase: "offline",
          isSyncing: false,
          nextRetryAt: null,
        });
      } else if (this.snapshot.phase === "offline") {
        this.updateSnapshot({ phase: "idle" });
      }
    });
  }

  stop(): void {
    if (!this.started || typeof window === "undefined") return;
    this.started = false;
    this.clearTimers();

    if (this.handleVisibilityChange) {
      document.removeEventListener(
        "visibilitychange",
        this.handleVisibilityChange,
      );
      this.handleVisibilityChange = null;
    }
    if (this.handlePageShow) {
      window.removeEventListener("pageshow", this.handlePageShow);
      this.handlePageShow = null;
    }
    this.unsubOnline?.();
    this.unsubOnline = null;
    this.unsubNetwork?.();
    this.unsubNetwork = null;
  }

  scheduleFlush(): void {
    if (typeof window === "undefined") return;
    if (this.authPaused && this.adapter.isLiveNetwork) {
      return;
    }
    if (!networkController.isEffectiveOnline()) {
      this.updateSnapshot({ phase: "offline", nextRetryAt: null });
      return;
    }
    if (this.mutationDebounceTimer !== null) {
      window.clearTimeout(this.mutationDebounceTimer);
    }
    this.mutationDebounceTimer = window.setTimeout(() => {
      this.mutationDebounceTimer = null;
      void this.flushOutbox("mutation");
    }, MUTATION_FLUSH_DEBOUNCE_MS);
  }

  async syncNow(): Promise<boolean> {
    this.clearRetryTimer();
    return this.flushOutbox("manual-button");
  }

  async recoverStaleInFlightRows(nowMs = Date.now()): Promise<number> {
    const staleThreshold = nowMs - STALE_IN_FLIGHT_MS;
    const inFlightRows = await db.syncOutbox
      .where("[status+seq]")
      .between(["in_flight", Dexie.minKey], ["in_flight", Dexie.maxKey])
      .toArray();

    const staleSeqs: number[] = [];
    for (const row of inFlightRows) {
      if (
        row.seq !== undefined &&
        (row.inFlightAt === null || row.inFlightAt < staleThreshold)
      ) {
        staleSeqs.push(row.seq);
      }
    }

    if (staleSeqs.length === 0) return 0;

    await db.transaction("rw", db.syncOutbox, async () => {
      for (const seq of staleSeqs) {
        await db.syncOutbox.update(seq, {
          status: "pending",
          inFlightAt: null,
        });
      }
    });

    return staleSeqs.length;
  }

  private async selectNextBatch(): Promise<SyncOutboxItem[]> {
    const [pendingRows, failedRows] = await Promise.all([
      db.syncOutbox
        .where("[status+seq]")
        .between(["pending", Dexie.minKey], ["pending", Dexie.maxKey])
        .limit(OUTBOX_BATCH_LIMIT)
        .toArray(),
      db.syncOutbox
        .where("[status+seq]")
        .between(["failed", Dexie.minKey], ["failed", Dexie.maxKey])
        .limit(OUTBOX_BATCH_LIMIT)
        .toArray(),
    ]);

    return [...pendingRows, ...failedRows]
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      .slice(0, OUTBOX_BATCH_LIMIT);
  }

  private async applyAuthoritativeUpdates(
    updates: readonly PushBatchAuthoritativeUpdate[],
    dirtyTables: Set<EntityTableName>,
  ): Promise<void> {
    if (updates.length === 0) return;

    const affectedTableNames = [...new Set(updates.map((u) => u.entityTable))];
    const txTables = affectedTableNames.map((name) =>
      db.table<DynamicDomainRecord, string>(name),
    );

    await db.transaction("rw", txTables, async () => {
      for (const update of updates) {
        const table = db.table<DynamicDomainRecord, string>(update.entityTable);
        await table.put({
          ...(update.record as unknown as DynamicDomainRecord),
          syncStatus: "synced",
          hasEverSynced: true,
        });
        dirtyTables.add(update.entityTable);
      }
    });
  }

  async flushOutbox(trigger: ForegroundSyncTrigger): Promise<boolean> {
    if (this.authPaused && this.adapter.isLiveNetwork) {
      this.clearRetryTimer();
      this.updateSnapshot({
        phase: "idle",
        isSyncing: false,
        nextRetryAt: null,
      });
      return false;
    }

    if (!networkController.isEffectiveOnline()) {
      this.clearRetryTimer();
      this.updateSnapshot({
        phase: "offline",
        isSyncing: false,
        nextRetryAt: null,
        lastTrigger: trigger,
      });
      return false;
    }

    if (this.isFlushing) {
      // Queue one follow-up pass if an SSE push/catchup arrives mid-flush
      if (
        trigger === "sse-push" ||
        trigger === "sse-catchup" ||
        trigger === "mutation"
      ) {
        this.pendingReflushTrigger = trigger;
      }
      return false;
    }

    this.isFlushing = true;
    this.updateSnapshot({
      phase: "syncing",
      isSyncing: true,
      lastError: null,
      nextRetryAt: null,
      lastTrigger: trigger,
    });

    try {
      const lockOutcome = await runWithCrossTabLock(async () => {
        await this.recoverStaleInFlightRows();

        const dirtyTables = new Set<EntityTableName>();
        let pushedAny = false;
        let batchesProcessed = 0;

        while (batchesProcessed < MAX_BATCHES_PER_CYCLE) {
          if (!networkController.isEffectiveOnline()) {
            this.updateSnapshot({ phase: "offline", isSyncing: false });
            return false;
          }

          const batch = await this.selectNextBatch();
          if (batch.length === 0) {
            break;
          }

          batchesProcessed += 1;
          const markedAt = Date.now();
          const localCursorBeforePush = await getLastServerCursor();

          await db.transaction("rw", db.syncOutbox, async () => {
            for (const op of batch) {
              if (op.seq !== undefined) {
                await db.syncOutbox.update(op.seq, {
                  status: "in_flight",
                  inFlightAt: markedAt,
                });
              }
            }
          });

          try {
            const pushResult = await this.adapter.pushOutboxBatch(batch);

            // 1. Quarantine any 422 / rejected_validation items + cascade domino block
            if (pushResult.quarantined.length > 0) {
              await quarantineOpsWithDominoCascade(pushResult.quarantined);

              // Revert any non-quarantined, non-acknowledged sibling ops in this batch to pending
              const quarantinedSeqs = new Set(
                pushResult.quarantined.map((q) => q.seq),
              );
              const ackSeqSet = new Set(pushResult.acknowledgedSeqs);
              const siblingPendingSeqs = batch
                .map((op) => op.seq)
                .filter(
                  (seq): seq is number =>
                    typeof seq === "number" &&
                    !quarantinedSeqs.has(seq) &&
                    !ackSeqSet.has(seq),
                );
              if (siblingPendingSeqs.length > 0) {
                await db.transaction("rw", db.syncOutbox, async () => {
                  for (const seq of siblingPendingSeqs) {
                    const row = await db.syncOutbox.get(seq);
                    if (row && row.status === "in_flight") {
                      await db.syncOutbox.update(seq, {
                        status: "pending",
                        inFlightAt: null,
                      });
                    }
                  }
                });
              }
            }

            // 2. Acknowledge applied / duplicate_ignored / stale_ignored ops
            const ackSet = new Set(pushResult.acknowledgedSeqs);
            const ackedOps = batch.filter(
              (op) => op.seq !== undefined && ackSet.has(op.seq),
            );

            if (ackedOps.length > 0) {
              const affectedTables = [
                ...new Set(ackedOps.map((op) => op.entityTable)),
              ];
              const txTables = [
                ...affectedTables.map((name) =>
                  db.table<DynamicDomainRecord, string>(name),
                ),
                db.syncOutbox,
                db.appMeta,
              ];

              await db.transaction("rw", txTables, async () => {
                await db.syncOutbox.bulkDelete([...pushResult.acknowledgedSeqs]);

                for (const op of ackedOps) {
                  const table = db.table<DynamicDomainRecord, string>(
                    op.entityTable,
                  );
                  const current = await table.get(op.entityId);
                  if (current && current.updatedAt <= op.clientTimestamp) {
                    await table.put({
                      ...current,
                      syncStatus: "synced",
                      hasEverSynced: true,
                    });
                  }
                }

                await db.appMeta.put({
                  key: LAST_SYNCED_META_KEY,
                  value: pushResult.serverTimestamp,
                });
              });

              pushedAny = true;
            }

            // 3. Apply any server-merged / stale authoritative records immediately
            if (pushResult.authoritativeUpdates.length > 0) {
              await this.applyAuthoritativeUpdates(
                pushResult.authoritativeUpdates,
                dirtyTables,
              );
            }

            // 4. Cursor Fast-Forward Mathematical Invariant (Section 2.5.2)
            let effectiveLocalCursor = localCursorBeforePush;
            if (
              canFastForwardLocalCursor(
                localCursorBeforePush,
                pushResult.serverCursor,
                pushResult.appliedCursors,
                pushResult.quarantined.length > 0,
                pushResult.hasStaleOrMerged,
                pushResult.authoritativeUpdates.length > 0,
              )
            ) {
              effectiveLocalCursor = await setLastServerCursor(
                pushResult.serverCursor,
              );
            }

            this.updateSnapshot({
              lastSyncedAt: pushResult.serverTimestamp,
              localCursor: effectiveLocalCursor,
              serverCursor: Math.max(
                this.snapshot.serverCursor,
                pushResult.serverCursor,
              ),
            });
          } catch (error) {
            if (error instanceof UnauthorizedSyncError) {
              await db.transaction("rw", db.syncOutbox, async () => {
                for (const op of batch) {
                  if (op.seq !== undefined) {
                    await db.syncOutbox.update(op.seq, {
                      status: "pending",
                      inFlightAt: null,
                    });
                  }
                }
              });
              this.notifyUnauthorized(error.message);
              return false;
            }

            if (
              error instanceof OfflineTransportError ||
              !networkController.isEffectiveOnline()
            ) {
              await db.transaction("rw", db.syncOutbox, async () => {
                for (const op of batch) {
                  if (op.seq !== undefined) {
                    await db.syncOutbox.update(op.seq, {
                      status: "pending",
                      inFlightAt: null,
                    });
                  }
                }
              });
              this.updateSnapshot({
                phase: "offline",
                isSyncing: false,
                nextRetryAt: null,
              });
              return false;
            }

            const errMsg =
              error instanceof Error ? error.message : "Lỗi đồng bộ mạng";
            let maxRetryCount = 1;

            await db.transaction("rw", db.syncOutbox, async () => {
              for (const op of batch) {
                if (op.seq !== undefined) {
                  const nextRetry = op.retryCount + 1;
                  if (nextRetry > maxRetryCount) maxRetryCount = nextRetry;
                  await db.syncOutbox.update(op.seq, {
                    status: "failed",
                    inFlightAt: null,
                    retryCount: nextRetry,
                    lastError: errMsg,
                  });
                }
              }
            });

            this.scheduleExponentialBackoff(maxRetryCount, errMsg);
            return false;
          }
        }

        // 5. Pull remote deltas (batched multi-page loop + resetRequired guard)
        let shouldRescheduleReupload = false;
        if (networkController.isEffectiveOnline()) {
          try {
            const pullOutcome = await this.pullRemoteDeltas(dirtyTables);
            shouldRescheduleReupload = pullOutcome.queuedLocalReupload;
          } catch (error) {
            if (error instanceof UnauthorizedSyncError) {
              await invalidateDomainsOnce(dirtyTables);
              this.notifyUnauthorized(error.message);
              return false;
            }

            if (
              error instanceof OfflineTransportError ||
              !networkController.isEffectiveOnline()
            ) {
              this.updateSnapshot({
                phase: "offline",
                isSyncing: false,
                nextRetryAt: null,
              });
              return false;
            }
            const errMsg =
              error instanceof Error
                ? error.message
                : "Không thể kéo dữ liệu mới từ máy chủ";
            await invalidateDomainsOnce(dirtyTables);
            this.scheduleExponentialBackoff(1, errMsg);
            return false;
          }
        }

        // 6. Single consolidated TanStack Query invalidation after push + multi-page pull
        await invalidateDomainsOnce(dirtyTables);

        const syncedAt = Date.now();
        if (!pushedAny && this.snapshot.lastSyncedAt === null) {
          await db.appMeta.put({ key: LAST_SYNCED_META_KEY, value: syncedAt });
          this.updateSnapshot({ lastSyncedAt: syncedAt });
        }

        this.updateSnapshot({
          phase: "idle",
          isSyncing: false,
          lastError: null,
          nextRetryAt: null,
        });

        if (shouldRescheduleReupload) {
          this.pendingReflushTrigger = "mutation";
        }
        return true;
      });

      if (!lockOutcome.acquired) {
        this.updateSnapshot({
          phase: networkController.isEffectiveOnline() ? "idle" : "offline",
          isSyncing: false,
        });
        return false;
      }

      return Boolean(lockOutcome.result);
    } finally {
      this.isFlushing = false;
      const queuedTrigger = this.pendingReflushTrigger;
      this.pendingReflushTrigger = null;
      if (queuedTrigger && networkController.isEffectiveOnline()) {
        void this.flushOutbox(queuedTrigger);
      }
    }
  }

  private async pullRemoteDeltas(
    dirtyTables: Set<EntityTableName>,
  ): Promise<{ readonly queuedLocalReupload: boolean }> {
    let cursor = await getLastServerCursor();
    let pagesFetched = 0;
    let hasMore = true;

    while (hasMore && pagesFetched < MAX_PULL_PAGES_PER_CYCLE) {
      pagesFetched += 1;
      const pullResult = await this.adapter.pullChangesSince(
        cursor,
        PULL_PAGE_LIMIT,
      );

      this.updateSnapshot({
        serverCursor: pullResult.serverCursor,
      });

      if (pullResult.resetRequired) {
        const recovered = await this.handleResetRequiredPull(dirtyTables);
        return recovered;
      }

      if (pullResult.changes.length > 0) {
        await this.applyPulledPageWithProtection(
          pullResult.changes,
          dirtyTables,
        );
      }

      const nextCursor = Math.max(cursor, pullResult.cursor);
      if (nextCursor !== cursor) {
        cursor = await setLastServerCursor(nextCursor);
        this.updateSnapshot({
          localCursor: cursor,
          serverCursor: Math.max(pullResult.serverCursor, cursor),
        });
      }

      hasMore = pullResult.hasMore;
    }

    return { queuedLocalReupload: false };
  }

  private async applyPulledPageWithProtection(
    changes: readonly PullDeltaChange[],
    dirtyTables: Set<EntityTableName>,
  ): Promise<void> {
    const protectionMap = await collectUnresolvedOutboxProtection();
    const txTables = [...getAllDomainTables()];

    await db.transaction("rw", txTables, async () => {
      for (const change of changes) {
        const key = `${change.entityTable}:${change.entityId}`;
        const table = db.table<DynamicDomainRecord, string>(change.entityTable);
        const existingLocal = await table.get(change.entityId);
        const merged = mergeRemoteRecordWithLocalProtection(
          existingLocal,
          change.record,
          protectionMap.get(key),
        );
        if (!merged) continue;
        await table.put(merged);
        dirtyTables.add(change.entityTable);
      }
    });
  }

  /**
   * Anti-data-loss recovery for `resetRequired === true` (Section 2.5.4):
   * - Branch (a): Server is completely empty (`serverCursor === 0 && changes.length === 0`)
   *   while local Dexie has active records -> NEVER wipe Dexie; reset `localCursor = 0`
   *   and enqueue active local records as `CREATE` so phone restores server cleanly.
   * - Branch (b): Server has data (`serverCursor > 0`) -> pull all pages from 0,
   *   reconcile/soft-delete missing local records (protecting unresolved outbox ops),
   *   and update `localCursor = finalNextCursor`.
   */
  private async handleResetRequiredPull(
    dirtyTables: Set<EntityTableName>,
  ): Promise<{ readonly queuedLocalReupload: boolean }> {
    let cursor = 0;
    let hasMore = true;
    let pagesFetched = 0;
    let finalServerCursor = 0;
    let finalNextCursor = 0;
    let lastServerTime = Date.now();
    const allChanges: PullDeltaChange[] = [];

    while (hasMore && pagesFetched < MAX_PULL_PAGES_PER_CYCLE) {
      pagesFetched += 1;
      const page = await this.adapter.pullChangesSince(cursor, PULL_PAGE_LIMIT);
      finalServerCursor = page.serverCursor;
      finalNextCursor = page.cursor;
      lastServerTime = page.serverTimestamp;
      allChanges.push(...page.changes);
      cursor = page.cursor;
      hasMore = page.hasMore && page.changes.length > 0;
    }

    // Branch (a): Server journal was wiped completely empty -> preserve local vault & re-upload
    if (finalServerCursor === 0 && allChanges.length === 0) {
      const protectionMap = await collectUnresolvedOutboxProtection();
      const now = nowSynced();
      let queuedCount = 0;

      const txTables = [...getAllDomainTables(), db.syncOutbox, db.appMeta];
      await db.transaction("rw", txTables, async () => {
        for (const tableName of DOMAIN_TABLE_NAMES) {
          // `/sync/push` forbids `CREATE` on `mediaAttachments`; pending blobs upload via MediaUploadEngine.
          if (tableName === "mediaAttachments") continue;
          const table = db.table<DynamicDomainRecord, string>(tableName);
          const activeRows = await table
            .filter((row) => row.deletedAt === null)
            .toArray();

          for (const row of activeRows) {
            const key = `${tableName}:${row.id}`;
            if (protectionMap.has(key)) continue;

            const updatedRow: DynamicDomainRecord = {
              ...row,
              syncStatus: "pending",
              hasEverSynced: false,
            };
            await table.put(updatedRow);
            await enqueueOutboxOp({
              entityTable: tableName,
              entityId: row.id,
              operation: "CREATE",
              payload: toPlainPayload(updatedRow),
              baseUpdatedAt: null,
              baseSnapshot: null,
              clientTimestamp: now,
            });
            queuedCount += 1;
          }
        }

        await db.appMeta.put({
          key: APP_META_KEYS.LAST_SERVER_CURSOR,
          value: 0,
        });
      });

      this.updateSnapshot({
        localCursor: 0,
        serverCursor: 0,
      });

      return { queuedLocalReupload: queuedCount > 0 };
    }

    // Branch (b): Server has authoritative snapshot -> apply & reconcile missing local rows
    const protectionMap = await collectUnresolvedOutboxProtection();
    const serverKeys = new Set<string>();
    for (const change of allChanges) {
      serverKeys.add(`${change.entityTable}:${change.entityId}`);
    }

    const txTables = [...getAllDomainTables(), db.appMeta];
    await db.transaction("rw", txTables, async () => {
      for (const change of allChanges) {
        const key = `${change.entityTable}:${change.entityId}`;
        const table = db.table<DynamicDomainRecord, string>(change.entityTable);
        const existingLocal = await table.get(change.entityId);
        const merged = mergeRemoteRecordWithLocalProtection(
          existingLocal,
          change.record,
          protectionMap.get(key),
        );
        if (!merged) continue;
        await table.put(merged);
        dirtyTables.add(change.entityTable);
      }

      for (const tableName of DOMAIN_TABLE_NAMES) {
        const table = db.table<DynamicDomainRecord, string>(tableName);
        const activeLocalRows = await table
          .filter((row) => row.deletedAt === null)
          .toArray();

        for (const row of activeLocalRows) {
          const key = `${tableName}:${row.id}`;
          if (serverKeys.has(key) || protectionMap.has(key)) continue;
          // Preserve unuploaded local media attachments still waiting in pendingBlobs
          if (
            tableName === "mediaAttachments" &&
            row.status === "pending_upload"
          ) {
            continue;
          }
          await table.put({
            ...row,
            deletedAt: lastServerTime,
            updatedAt: lastServerTime,
            syncStatus: "synced",
            hasEverSynced: true,
          });
          dirtyTables.add(tableName);
        }
      }

      await db.appMeta.put({
        key: APP_META_KEYS.LAST_SERVER_CURSOR,
        value: finalNextCursor,
      });
    });

    this.updateSnapshot({
      localCursor: finalNextCursor,
      serverCursor: finalServerCursor,
    });

    return { queuedLocalReupload: false };
  }

  private scheduleExponentialBackoff(
    retryCount: number,
    errorMessage: string,
  ): void {
    this.clearRetryTimer();

    const cappedExp = Math.min(retryCount, 8);
    const baseDelay = Math.min(30_000, 1_000 * Math.pow(2, cappedExp));
    const jitter = Math.floor(Math.random() * 600);
    const totalDelayMs = baseDelay + jitter;

    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      this.updateSnapshot({
        phase: "backoff",
        isSyncing: false,
        lastError: errorMessage,
        nextRetryAt: null,
      });
      return;
    }

    const nextRetryAt = Date.now() + totalDelayMs;
    this.updateSnapshot({
      phase: "backoff",
      isSyncing: false,
      lastError: errorMessage,
      nextRetryAt,
    });

    if (typeof window !== "undefined") {
      this.retryTimer = window.setTimeout(() => {
        this.retryTimer = null;
        if (
          document.visibilityState === "visible" &&
          networkController.isEffectiveOnline()
        ) {
          void this.flushOutbox("retry");
        }
      }, totalDelayMs);
    }
  }
}

export const foregroundSyncEngine = new ForegroundSyncEngine();

export function useForegroundSyncState(): ForegroundSyncSnapshot {
  return useSyncExternalStore(
    foregroundSyncEngine.subscribe,
    foregroundSyncEngine.getSnapshot,
    foregroundSyncEngine.getSnapshot,
  );
}
