import type { ActiveFocusBroadcast, RealtimeEvent } from "../../shared/contracts";
import type {
  CursorAdvancedBroadcast,
  PresenceSnapshot,
  RealtimeBrokerPort,
  RegisteredSseClient,
  SseEventSink,
} from "../ports";

interface ConnectedClientRecord {
  readonly clientId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly sink: SseEventSink;
  readonly onForceClose?: () => void;
}

/**
 * Layer 5 Strictly Per-User Isolated In-Memory SSE Broker:
 * - Zero global/cross-user channels: `clientsByUser` & `activeFocusByUser` are strictly keyed by `userId`
 * - `connectedDevices`, `sync.cursor_advanced`, and `presence.updated` NEVER cross `userId` boundaries
 * - `disconnectUser(userId, reason)` emits `auth.revoked` and forcefully closes every open SSE stream for that user
 */
export class MemorySseBroker implements RealtimeBrokerPort {
  private readonly clientsByUser = new Map<
    string,
    Map<string, ConnectedClientRecord>
  >();
  private readonly activeFocusByUser = new Map<string, ActiveFocusBroadcast>();

  private getOrCreateClientMap(
    userId: string,
  ): Map<string, ConnectedClientRecord> {
    let clients = this.clientsByUser.get(userId);
    if (!clients) {
      clients = new Map();
      this.clientsByUser.set(userId, clients);
    }
    return clients;
  }

  private countConnectedDevices(
    clients: ReadonlyMap<string, ConnectedClientRecord> | undefined,
  ): number {
    if (!clients || clients.size === 0) return 0;
    const distinctDevices = new Set<string>();
    for (const client of clients.values()) {
      distinctDevices.add(client.deviceId);
    }
    return distinctDevices.size;
  }

  private resolveLiveActiveFocus(
    userId: string,
    nowMs = Date.now(),
  ): ActiveFocusBroadcast | null {
    const focus = this.activeFocusByUser.get(userId) ?? null;
    if (!focus) return null;

    if (
      focus.status === "running" &&
      focus.endAtEpochMs !== null &&
      nowMs >= focus.endAtEpochMs
    ) {
      this.activeFocusByUser.delete(userId);
      return null;
    }

    return focus;
  }

  private broadcastToUser(
    userId: string,
    event: RealtimeEvent,
    excludeClientId?: string,
  ): void {
    const clients = this.clientsByUser.get(userId);
    if (!clients || clients.size === 0) return;

    for (const client of clients.values()) {
      if (excludeClientId && client.clientId === excludeClientId) continue;
      try {
        client.sink(event);
      } catch {
        // Ignore broken sink; stream onAbort cleans up disconnected clients
      }
    }
  }

  private pruneUserChannelIfIdle(userId: string): void {
    const clients = this.clientsByUser.get(userId);
    if (clients && clients.size === 0) {
      this.clientsByUser.delete(userId);
    }
  }

  registerClient(
    userId: string,
    deviceId: string,
    sink: SseEventSink,
    onForceClose?: () => void,
  ): RegisteredSseClient {
    const clients = this.getOrCreateClientMap(userId);
    const prevDeviceCount = this.countConnectedDevices(clients);
    const clientId = `sse_${globalThis.crypto.randomUUID()}`;

    clients.set(clientId, {
      clientId,
      userId,
      deviceId,
      sink,
      onForceClose,
    });

    const nowMs = Date.now();
    const connectedDevices = this.countConnectedDevices(clients);
    const activeFocus = this.resolveLiveActiveFocus(userId, nowMs);

    if (connectedDevices !== prevDeviceCount) {
      this.broadcastToUser(
        userId,
        {
          type: "presence.updated",
          connectedDevices,
          activeFocus,
          serverTime: nowMs,
        },
        clientId,
      );
    }

    let unregistered = false;
    const unregister = () => {
      if (unregistered) return;
      unregistered = true;

      const currentClients = this.clientsByUser.get(userId);
      if (!currentClients) return;

      const beforeCount = this.countConnectedDevices(currentClients);
      currentClients.delete(clientId);
      const afterCount = this.countConnectedDevices(currentClients);

      if (afterCount !== beforeCount && currentClients.size > 0) {
        const leaveNow = Date.now();
        this.broadcastToUser(userId, {
          type: "presence.updated",
          connectedDevices: afterCount,
          activeFocus: this.resolveLiveActiveFocus(userId, leaveNow),
          serverTime: leaveNow,
        });
      }

      this.pruneUserChannelIfIdle(userId);
    };

    return {
      clientId,
      connectedDevices,
      activeFocus,
      unregister,
    };
  }

  publishCursorAdvanced(
    userId: string,
    payload: CursorAdvancedBroadcast,
  ): void {
    const clients = this.clientsByUser.get(userId);
    if (!clients || clients.size === 0) return;

    const event: RealtimeEvent = {
      type: "sync.cursor_advanced",
      cursor: payload.cursor,
      affectedTables: [...payload.affectedTables],
      originDeviceId: payload.originDeviceId,
      serverTime: payload.serverTime,
    };

    this.broadcastToUser(userId, event);
  }

  setActiveFocus(
    userId: string,
    deviceId: string,
    activeFocus: ActiveFocusBroadcast | null,
  ): PresenceSnapshot {
    const nowMs = Date.now();

    if (activeFocus === null) {
      // Only clear if owned by this device (or already expired) so an idle personal device
      // cannot wipe another active personal device's running Pomodoro.
      const current = this.resolveLiveActiveFocus(userId, nowMs);
      if (current === null || current.deviceId === deviceId) {
        this.activeFocusByUser.delete(userId);
      }
    } else if (
      activeFocus.status === "running" &&
      activeFocus.endAtEpochMs !== null &&
      nowMs >= activeFocus.endAtEpochMs
    ) {
      this.activeFocusByUser.delete(userId);
    } else {
      this.activeFocusByUser.set(userId, activeFocus);
    }

    const clients = this.clientsByUser.get(userId);
    const connectedDevices = this.countConnectedDevices(clients);
    const liveFocus = this.resolveLiveActiveFocus(userId, nowMs);

    this.broadcastToUser(userId, {
      type: "presence.updated",
      connectedDevices,
      activeFocus: liveFocus,
      serverTime: nowMs,
    });

    this.pruneUserChannelIfIdle(userId);

    return {
      connectedDevices,
      activeFocus: liveFocus,
    };
  }

  getPresenceSnapshot(userId: string): PresenceSnapshot {
    const clients = this.clientsByUser.get(userId);
    return {
      connectedDevices: this.countConnectedDevices(clients),
      activeFocus: this.resolveLiveActiveFocus(userId, Date.now()),
    };
  }

  disconnectUser(userId: string, reason: string): number {
    this.activeFocusByUser.delete(userId);
    const clients = this.clientsByUser.get(userId);
    if (!clients || clients.size === 0) {
      this.clientsByUser.delete(userId);
      return 0;
    }

    const targets = [...clients.values()];
    this.clientsByUser.delete(userId);

    const revokedEvent: RealtimeEvent = {
      type: "auth.revoked",
      reason:
        reason.trim().slice(0, 240) ||
        "Phiên đăng nhập đã bị thu hồi quyền truy cập.",
      serverTime: Date.now(),
    };

    for (const client of targets) {
      try {
        client.sink(revokedEvent);
      } catch {
        // Ignore broken sink
      }
      try {
        client.onForceClose?.();
      } catch {
        // Ignore close callback failure
      }
    }

    return targets.length;
  }
}
