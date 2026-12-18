import { z } from "zod";
import {
  DeviceIdSchema,
  EntityIdSchema,
  EntityTableNameSchema,
  EpochMsSchema,
  NonNegativeIntSchema,
} from "./primitives.schema";

/* ============================================================================
 * Personal Multi-Device Active Focus (Pomodoro) & SSE Event Contracts
 * Strictly scoped to devices belonging to the same individual owner.
 * ========================================================================== */

export const ActiveFocusStatusSchema = z.enum(["running", "paused"]);

export const ActiveFocusBroadcastSchema = z.object({
  deviceId: DeviceIdSchema,
  focusLabel: z.string().trim().min(1).max(160),
  status: ActiveFocusStatusSchema,
  endAtEpochMs: EpochMsSchema.nullable(),
  remainingSec: z.number().int().min(0).max(86_400),
  updatedAt: EpochMsSchema,
});

export const RealtimeConnectedEventSchema = z.object({
  type: z.literal("connected"),
  clientId: EntityIdSchema,
  serverCursor: NonNegativeIntSchema,
  connectedDevices: NonNegativeIntSchema,
  activeFocus: ActiveFocusBroadcastSchema.nullable(),
  serverTime: EpochMsSchema,
});

export const RealtimeHeartbeatEventSchema = z.object({
  type: z.literal("heartbeat"),
  serverCursor: NonNegativeIntSchema,
  connectedDevices: NonNegativeIntSchema,
  serverTime: EpochMsSchema,
});

export const RealtimeCursorAdvancedEventSchema = z.object({
  type: z.literal("sync.cursor_advanced"),
  cursor: NonNegativeIntSchema,
  affectedTables: z.array(EntityTableNameSchema).min(1),
  originDeviceId: DeviceIdSchema,
  serverTime: EpochMsSchema,
});

export const RealtimePresenceUpdatedEventSchema = z.object({
  type: z.literal("presence.updated"),
  connectedDevices: NonNegativeIntSchema,
  activeFocus: ActiveFocusBroadcastSchema.nullable(),
  serverTime: EpochMsSchema,
});

export const RealtimeAuthRevokedEventSchema = z.object({
  type: z.literal("auth.revoked"),
  reason: z.string().trim().min(1).max(240),
  serverTime: EpochMsSchema,
});

export const RealtimeEventSchema = z.discriminatedUnion("type", [
  RealtimeConnectedEventSchema,
  RealtimeHeartbeatEventSchema,
  RealtimeCursorAdvancedEventSchema,
  RealtimePresenceUpdatedEventSchema,
  RealtimeAuthRevokedEventSchema,
]);

/* ============================================================================
 * SSE Stream Query Params (EventSource cannot attach custom HTTP headers)
 * & Active Focus Broadcast Request/Response Contracts
 * ========================================================================== */

export const RealtimeStreamQuerySchema = z.object({
  deviceId: DeviceIdSchema,
  cursor: z.coerce.number().int().min(0).default(0),
});

export const RealtimeFocusUpdateRequestSchema = z.object({
  deviceId: DeviceIdSchema,
  activeFocus: ActiveFocusBroadcastSchema.nullable(),
});

export const RealtimeFocusUpdateResponseSchema = z.object({
  ok: z.literal(true),
  connectedDevices: NonNegativeIntSchema,
  activeFocus: ActiveFocusBroadcastSchema.nullable(),
  serverTime: EpochMsSchema,
});

/* ============================================================================
 * Exported Realtime Types
 * ========================================================================== */

export type ActiveFocusStatus = z.infer<typeof ActiveFocusStatusSchema>;
export type ActiveFocusBroadcast = z.infer<typeof ActiveFocusBroadcastSchema>;
export type RealtimeConnectedEvent = z.infer<
  typeof RealtimeConnectedEventSchema
>;
export type RealtimeHeartbeatEvent = z.infer<
  typeof RealtimeHeartbeatEventSchema
>;
export type RealtimeCursorAdvancedEvent = z.infer<
  typeof RealtimeCursorAdvancedEventSchema
>;
export type RealtimePresenceUpdatedEvent = z.infer<
  typeof RealtimePresenceUpdatedEventSchema
>;
export type RealtimeAuthRevokedEvent = z.infer<
  typeof RealtimeAuthRevokedEventSchema
>;
export type RealtimeEvent = z.infer<typeof RealtimeEventSchema>;
export type RealtimeStreamQuery = z.infer<typeof RealtimeStreamQuerySchema>;
export type RealtimeFocusUpdateRequest = z.infer<
  typeof RealtimeFocusUpdateRequestSchema
>;
export type RealtimeFocusUpdateResponse = z.infer<
  typeof RealtimeFocusUpdateResponseSchema
>;
