import { useLiveQuery } from "dexie-react-hooks";
import Dexie from "dexie";
import { APP_META_KEYS, db, getClockOffsetMs } from "@/db/tanage-db";
import type { SyncOutboxItem } from "@/db/tanage-db";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import type { SyncTransportMode } from "@/stores/device-settings-store";
import { useForegroundSyncState } from "@/sync/foreground-sync";
import { useNetworkStatus } from "@/sync/network-controller";
import { useRealtimeState } from "@/sync/realtime-client";
import type { RealtimeConnectionStatus } from "@/sync/realtime-client";

export type SyncBadgeTone =
  | "synced"
  | "syncing"
  | "offline_queued"
  | "error"
  | "quarantined";

export interface SyncTelemetrySnapshot {
  readonly pendingCount: number;
  readonly inFlightCount: number;
  readonly failedCount: number;
  readonly quarantinedCount: number;
  readonly blockedCount: number;
  readonly totalQueuedCount: number;
  readonly quarantinedItems: readonly SyncOutboxItem[];
  readonly isEffectiveOnline: boolean;
  readonly simulatedOffline: boolean;
  readonly browserOnline: boolean;
  readonly isSyncing: boolean;
  readonly syncTransportMode: SyncTransportMode;
  readonly sseStatus: RealtimeConnectionStatus;
  readonly connectedDevices: number;
  readonly localCursor: number;
  readonly serverCursor: number;
  readonly clockOffsetMs: number;
  readonly deviceId: string | null;
  readonly connGen: number;
  readonly lastSyncedAt: number | null;
  readonly lastError: string | null;
  readonly nextRetryAt: number | null;
  readonly badgeTone: SyncBadgeTone;
  readonly badgeLabel: string;
}

/**
 * The ONLY permitted useLiveQuery hook in the entire Tanage codebase.
 * Directly observes `db.syncOutbox` & `db.appMeta` for real-time TopGlassHeader
 * & Settings telemetry without interfering with TanStack Query domain caches.
 */
export function useSyncTelemetry(): SyncTelemetrySnapshot {
  const network = useNetworkStatus();
  const syncEngine = useForegroundSyncState();
  const realtime = useRealtimeState();
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);

  const liveVaultMeta = useLiveQuery(
    async () => {
      const [
        pendingCount,
        inFlightCount,
        failedCount,
        quarantinedRows,
        blockedRows,
        cursorRow,
        offsetRow,
        deviceRow,
      ] = await Promise.all([
        db.syncOutbox
          .where("[status+seq]")
          .between(["pending", Dexie.minKey], ["pending", Dexie.maxKey])
          .count(),
        db.syncOutbox
          .where("[status+seq]")
          .between(["in_flight", Dexie.minKey], ["in_flight", Dexie.maxKey])
          .count(),
        db.syncOutbox
          .where("[status+seq]")
          .between(["failed", Dexie.minKey], ["failed", Dexie.maxKey])
          .count(),
        db.syncOutbox
          .where("[status+seq]")
          .between(["quarantined", Dexie.minKey], ["quarantined", Dexie.maxKey])
          .toArray(),
        db.syncOutbox
          .where("[status+seq]")
          .between(
            ["blocked_by_quarantine", Dexie.minKey],
            ["blocked_by_quarantine", Dexie.maxKey],
          )
          .toArray(),
        db.appMeta.get(APP_META_KEYS.LAST_SERVER_CURSOR),
        db.appMeta.get(APP_META_KEYS.CLOCK_OFFSET_MS),
        db.appMeta.get(APP_META_KEYS.DEVICE_ID),
      ]);

      const quarantinedItems = [...quarantinedRows, ...blockedRows].sort(
        (a, b) => (a.seq ?? 0) - (b.seq ?? 0),
      );

      return {
        pendingCount,
        inFlightCount,
        failedCount,
        quarantinedCount: quarantinedRows.length,
        blockedCount: blockedRows.length,
        totalQueuedCount: pendingCount + inFlightCount + failedCount,
        quarantinedItems,
        localCursor:
          typeof cursorRow?.value === "number" && Number.isFinite(cursorRow.value)
            ? Math.floor(cursorRow.value)
            : 0,
        clockOffsetMs:
          typeof offsetRow?.value === "number" && Number.isFinite(offsetRow.value)
            ? Math.round(offsetRow.value)
            : getClockOffsetMs(),
        deviceId:
          typeof deviceRow?.value === "string" ? deviceRow.value : null,
      };
    },
    [],
    {
      pendingCount: 0,
      inFlightCount: 0,
      failedCount: 0,
      quarantinedCount: 0,
      blockedCount: 0,
      totalQueuedCount: 0,
      quarantinedItems: [] as SyncOutboxItem[],
      localCursor: syncEngine.localCursor,
      clockOffsetMs: getClockOffsetMs(),
      deviceId: realtime.localDeviceId,
    },
  );

  const isSyncing = syncEngine.isSyncing || liveVaultMeta.inFlightCount > 0;
  const effectiveServerCursor = Math.max(
    syncEngine.serverCursor,
    realtime.serverCursor,
    liveVaultMeta.localCursor,
  );

  let badgeTone: SyncBadgeTone;
  let badgeLabel: string;

  if (liveVaultMeta.quarantinedCount > 0) {
    badgeTone = "quarantined";
    badgeLabel = `${liveVaultMeta.quarantinedCount} mục cách ly lỗi`;
  } else if (!network.isEffectiveOnline) {
    badgeTone = "offline_queued";
    badgeLabel =
      liveVaultMeta.totalQueuedCount > 0
        ? `Ngoại tuyến • ${liveVaultMeta.totalQueuedCount} thay đổi chờ mạng`
        : network.simulatedOffline
          ? "Giả lập Offline"
          : "Ngoại tuyến";
  } else if (isSyncing) {
    badgeTone = "syncing";
    badgeLabel = "Đang đồng bộ ngầm";
  } else if (liveVaultMeta.failedCount > 0) {
    badgeTone = "error";
    badgeLabel = `${liveVaultMeta.failedCount} mục chờ thử lại`;
  } else if (liveVaultMeta.totalQueuedCount > 0) {
    badgeTone = "syncing";
    badgeLabel = `${liveVaultMeta.totalQueuedCount} thay đổi đang chờ`;
  } else if (syncTransportMode === "loopback") {
    badgeTone = "synced";
    badgeLabel = "Đã lưu · Loopback";
  } else if (realtime.status === "connected") {
    badgeTone = "synced";
    badgeLabel =
      realtime.connectedDevices > 1
        ? `SSE Live · ${realtime.connectedDevices} máy`
        : "Đã đồng bộ · Live";
  } else {
    badgeTone = "synced";
    badgeLabel = "Đã lưu & đồng bộ";
  }

  return {
    pendingCount: liveVaultMeta.pendingCount,
    inFlightCount: liveVaultMeta.inFlightCount,
    failedCount: liveVaultMeta.failedCount,
    quarantinedCount: liveVaultMeta.quarantinedCount,
    blockedCount: liveVaultMeta.blockedCount,
    totalQueuedCount: liveVaultMeta.totalQueuedCount,
    quarantinedItems: liveVaultMeta.quarantinedItems,
    isEffectiveOnline: network.isEffectiveOnline,
    simulatedOffline: network.simulatedOffline,
    browserOnline: network.browserOnline,
    isSyncing,
    syncTransportMode,
    sseStatus: realtime.status,
    connectedDevices: realtime.connectedDevices,
    localCursor: liveVaultMeta.localCursor,
    serverCursor: effectiveServerCursor,
    clockOffsetMs: liveVaultMeta.clockOffsetMs,
    deviceId: liveVaultMeta.deviceId ?? realtime.localDeviceId,
    connGen: realtime.connGen,
    lastSyncedAt: syncEngine.lastSyncedAt,
    lastError: syncEngine.lastError,
    nextRetryAt: syncEngine.nextRetryAt,
    badgeTone,
    badgeLabel,
  };
}
