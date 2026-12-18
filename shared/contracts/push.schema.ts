import { z } from "zod";
import {
  EpochMsSchema,
  NonNegativeIntSchema,
  PillarTabIdSchema,
} from "./primitives.schema";

/* ============================================================================
 * Tanage Layer 6 — Strictly Personal & Tutoring Declarative Web Push (8030),
 * Per-User Notification Preferences & Server Executive Digest Contracts.
 * Pure TypeScript + Zod — ZERO DOM / ZERO node:* / ZERO cross-user group bells.
 * ========================================================================== */

export const PreClassLeadMinutesSchema = z.union([
  z.literal(10),
  z.literal(15),
  z.literal(30),
]);

export const QuietHoursSchema = z.object({
  enabled: z.boolean().default(true),
  startHm: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Giờ bắt đầu phải có định dạng HH:mm")
    .default("23:00"),
  endHm: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Giờ kết thúc phải có định dạng HH:mm")
    .default("06:30"),
});

export const WebPushKeysSchema = z.object({
  p256dh: z.string().min(16, "Khóa p256dh không hợp lệ"),
  auth: z.string().min(8, "Khóa auth không hợp lệ"),
});

export const PushSubscriptionPayloadSchema = z.object({
  endpoint: z.string().url("Push endpoint phải là URL hợp lệ"),
  expirationTime: z.number().nullable().optional(),
  keys: WebPushKeysSchema,
});

export const NotificationPreferencesSchema = z.object({
  enabled: z.boolean(),
  preClassLeadMinutes: PreClassLeadMinutesSchema.default(15),
  pomodoroPushEnabled: z.boolean().default(true),
  deadlineAndTuitionAlerts: z.boolean().default(true),
  weeklySundayDigest: z.boolean().default(true),
  quietHours: QuietHoursSchema,
});

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  preClassLeadMinutes: 15,
  pomodoroPushEnabled: true,
  deadlineAndTuitionAlerts: true,
  weeklySundayDigest: true,
  quietHours: {
    enabled: true,
    startHm: "23:00",
    endHm: "06:30",
  },
};

export const UpsertPushDeviceRequestSchema = z.object({
  deviceId: z.string().min(4, "deviceId tối thiểu 4 ký tự"),
  deviceLabel: z
    .string()
    .trim()
    .min(1, "Tên thiết bị không được rỗng")
    .max(80, "Tên thiết bị tối đa 80 ký tự"),
  appOrigin: z.string().url("appOrigin phải là URL nguồn hợp lệ"),
  vapidPublicKeyUsed: z.string().min(40, "Khóa công khai VAPID không hợp lệ"),
  subscription: PushSubscriptionPayloadSchema,
  preferences: NotificationPreferencesSchema,
});

export const UpdatePushPreferencesRequestSchema = z.object({
  deviceId: z.string().min(4).optional(),
  preferences: NotificationPreferencesSchema,
});

export const UnsubscribePushDeviceRequestSchema = z.object({
  deviceId: z.string().min(4).optional(),
  endpoint: z.string().url().optional(),
});

export const TestPushBellRequestSchema = z.object({
  delaySeconds: z.union([z.literal(0), z.literal(6)]).default(6),
  targetTab: PillarTabIdSchema.default("tutoring"),
});

/* ============================================================================
 * RFC 8030 Declarative Web Push Envelope (W3C & Safari 18.4+ / 27.0 Standard)
 * Top-level `web_push: 8030`, `app_badge`, and `mutable: false`.
 * ========================================================================== */

export const DeclarativePushKindSchema = z.enum([
  "pomodoro_done",
  "class_reminder",
  "tutoring_reminder",
  "deadline_alert",
  "tuition_due",
  "weekly_digest",
  "test_bell",
]);

export const DeclarativeWebPushNotificationDataSchema = z.object({
  targetPath: z.string(),
  kind: DeclarativePushKindSchema,
  entityId: z.string().optional(),
  eventId: z.string(),
});

export const DeclarativeWebPushNotificationSchema = z.object({
  title: z.string().min(1).max(120),
  lang: z.string().default("vi-VN"),
  dir: z.enum(["ltr", "rtl", "auto"]).default("ltr"),
  body: z.string().min(1).max(380),
  navigate: z.string().url(),
  tag: z.string().max(64).optional(),
  icon: z.string().url().optional(),
  badge: z.string().url().optional(),
  silent: z.literal(false).default(false),
  app_badge: z.number().int().min(0).optional(),
  data: DeclarativeWebPushNotificationDataSchema,
});

export const DeclarativeWebPushPayloadSchema = z.object({
  web_push: z.literal(8030),
  app_badge: z.number().int().min(0).optional(),
  mutable: z.literal(false).default(false),
  notification: DeclarativeWebPushNotificationSchema,
});

/* ============================================================================
 * Server-Computed Personal Executive Digest & Queue Health Contracts
 * ========================================================================== */

export const QueueBackendKindSchema = z.enum([
  "bullmq-redis",
  "sqlite-durable",
  "postgres-durable",
]);

export const QueueHealthSummarySchema = z.object({
  backend: QueueBackendKindSchema,
  waitingAndDelayed: z.number().int(),
  active: z.number().int(),
  completed24h: z.number().int(),
  failed24h: z.number().int(),
});

export const AtRiskCourseSummarySchema = z.object({
  courseId: z.string(),
  name: z.string(),
  absentCount: z.number().int(),
  maxAllowed: z.number().int(),
});

export const ServerExecutiveDigestSchema = z.object({
  generatedAt: z.number().int(),
  weekRangeLabel: z.string(),
  totalSpentWeek: z.number(),
  budgetRemainingToday: z.number(),
  focusMinutesWeek: z.number(),
  atRiskCourses: z.array(AtRiskCourseSummarySchema),
  upcomingDeadlines48h: z.number().int(),
  pendingTuitionTotal: z.number(),
  dueTuitionClassesCount: z.number().int(),
  recommendedAppBadge: z.number().int().min(0),
  activePushDevicesCount: z.number().int(),
  queueHealth: QueueHealthSummarySchema,
});

/* ============================================================================
 * Push & Brain RPC Response Envelopes (Safe Device Summary — Never Leaks Keys)
 * ========================================================================== */

export const PushDeviceSummarySchema = z.object({
  deviceId: z.string(),
  deviceLabel: z.string(),
  appOrigin: z.string().url(),
  vapidPublicKey: z.string(),
  preferences: NotificationPreferencesSchema,
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
  lastSuccessAt: EpochMsSchema.nullable(),
  failureCount: NonNegativeIntSchema,
  endpointHost: z.string(),
});

export const VapidPublicKeyResponseSchema = z.object({
  ok: z.literal(true),
  vapidPublicKey: z.string().min(40),
  declarativeWebPush: z.literal(8030),
});

export const PushStatusResponseSchema = z.object({
  ok: z.literal(true),
  vapidPublicKey: z.string().min(40),
  devices: z.array(PushDeviceSummarySchema),
  effectivePreferences: NotificationPreferencesSchema,
});

export const PushSubscribeResponseSchema = z.object({
  ok: z.literal(true),
  device: PushDeviceSummarySchema,
  scheduledRemindersCount: NonNegativeIntSchema,
});

export const PushPreferencesResponseSchema = z.object({
  ok: z.literal(true),
  updatedDevicesCount: NonNegativeIntSchema,
  preferences: NotificationPreferencesSchema,
  rescheduledRemindersCount: NonNegativeIntSchema,
});

export const PushUnsubscribeResponseSchema = z.object({
  ok: z.literal(true),
  removedCount: NonNegativeIntSchema,
});

export const TestPushBellResponseSchema = z.object({
  ok: z.literal(true),
  scheduledJobId: z.string(),
  runAtMs: EpochMsSchema,
  delaySeconds: z.union([z.literal(0), z.literal(6)]),
  targetTab: PillarTabIdSchema,
  activeDevicesCount: NonNegativeIntSchema,
});

export const BrainDigestResponseSchema = z.object({
  ok: z.literal(true),
  digest: ServerExecutiveDigestSchema,
});

export const BrainSendDigestResponseSchema = z.object({
  ok: z.literal(true),
  scheduledJobId: z.string(),
  activeDevicesCount: NonNegativeIntSchema,
  digest: ServerExecutiveDigestSchema,
});

/* ============================================================================
 * Exported Types
 * ========================================================================== */

export type PreClassLeadMinutes = z.infer<typeof PreClassLeadMinutesSchema>;
export type QuietHours = z.infer<typeof QuietHoursSchema>;
export type WebPushKeys = z.infer<typeof WebPushKeysSchema>;
export type PushSubscriptionPayload = z.infer<
  typeof PushSubscriptionPayloadSchema
>;
export type NotificationPreferences = z.infer<
  typeof NotificationPreferencesSchema
>;
export type UpsertPushDeviceRequest = z.infer<
  typeof UpsertPushDeviceRequestSchema
>;
export type UpdatePushPreferencesRequest = z.infer<
  typeof UpdatePushPreferencesRequestSchema
>;
export type UnsubscribePushDeviceRequest = z.infer<
  typeof UnsubscribePushDeviceRequestSchema
>;
export type TestPushBellRequest = z.infer<typeof TestPushBellRequestSchema>;
export type DeclarativePushKind = z.infer<typeof DeclarativePushKindSchema>;
export type DeclarativeWebPushNotificationData = z.infer<
  typeof DeclarativeWebPushNotificationDataSchema
>;
export type DeclarativeWebPushNotification = z.infer<
  typeof DeclarativeWebPushNotificationSchema
>;
export type DeclarativeWebPushPayload = z.infer<
  typeof DeclarativeWebPushPayloadSchema
>;
export type QueueBackendKind = z.infer<typeof QueueBackendKindSchema>;
export type QueueHealthSummary = z.infer<typeof QueueHealthSummarySchema>;
export type AtRiskCourseSummary = z.infer<typeof AtRiskCourseSummarySchema>;
export type ServerExecutiveDigest = z.infer<typeof ServerExecutiveDigestSchema>;
export type PushDeviceSummary = z.infer<typeof PushDeviceSummarySchema>;
export type VapidPublicKeyResponse = z.infer<
  typeof VapidPublicKeyResponseSchema
>;
export type PushStatusResponse = z.infer<typeof PushStatusResponseSchema>;
export type PushSubscribeResponse = z.infer<typeof PushSubscribeResponseSchema>;
export type PushPreferencesResponse = z.infer<
  typeof PushPreferencesResponseSchema
>;
export type PushUnsubscribeResponse = z.infer<
  typeof PushUnsubscribeResponseSchema
>;
export type TestPushBellResponse = z.infer<typeof TestPushBellResponseSchema>;
export type BrainDigestResponse = z.infer<typeof BrainDigestResponseSchema>;
export type BrainSendDigestResponse = z.infer<
  typeof BrainSendDigestResponseSchema
>;
