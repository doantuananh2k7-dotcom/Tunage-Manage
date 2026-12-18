import { z } from "zod";
import {
  MediaDbBackendSchema,
  MediaStorageBackendSchema,
} from "./media.schema";
import { EpochMsSchema, NonNegativeIntSchema } from "./primitives.schema";

/* ============================================================================
 * Tanage Layer 8 — Privacy-Safe Observability, Health Probes & Client Telemetry
 * Pure TypeScript + Zod — ZERO PII fields (never accepts captions, emails,
 * secrets, invite codes, push keys, or presigned URL query credentials).
 * ========================================================================== */

export const HealthServerRoleSchema = z.enum(["all", "api", "worker"]);
export const HealthCheckStatusSchema = z.enum(["ok", "degraded", "skipped"]);

export const HealthLiveResponseSchema = z.object({
  ok: z.literal(true),
  service: z.literal("tanage-api"),
  status: z.literal("live"),
  timestampMs: EpochMsSchema,
});

export const DatabaseHealthCheckSchema = z.object({
  ok: z.boolean(),
  backend: MediaDbBackendSchema,
  latencyMs: NonNegativeIntSchema,
});

export const WorkerHeartbeatHealthCheckSchema = z.object({
  ok: z.boolean(),
  status: HealthCheckStatusSchema,
  lastHeartbeatMs: EpochMsSchema.nullable(),
  ageMs: NonNegativeIntSchema.nullable(),
  workerBuildSha: z.string().max(64).nullable(),
  buildShaMatched: z.boolean(),
});

export const ObjectStorageHealthCheckSchema = z.object({
  ok: z.boolean(),
  backend: MediaStorageBackendSchema,
});

export const HealthReadyDetailsSchema = z.object({
  buildSha: z.string().min(1).max(64),
  serverRole: HealthServerRoleSchema,
  checks: z.object({
    database: DatabaseHealthCheckSchema,
    workerHeartbeat: WorkerHeartbeatHealthCheckSchema,
    objectStorage: ObjectStorageHealthCheckSchema,
  }),
});

export const HealthReadyResponseSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["ready", "degraded"]),
  timestampMs: EpochMsSchema,
  details: HealthReadyDetailsSchema.optional(),
});

export const ClientErrorKindSchema = z.enum([
  "runtime_error",
  "unhandled_rejection",
  "react_boundary",
  "chunk_load_error",
  "sw_update_error",
]);

export const PwaDisplayModeTelemetrySchema = z.enum([
  "standalone",
  "browser",
  "unknown",
]);

export const ClientErrorReportSchema = z.object({
  kind: ClientErrorKindSchema,
  name: z.string().trim().min(1).max(120).default("Error"),
  message: z
    .string()
    .trim()
    .min(1, "Thông điệp lỗi không được rỗng")
    .max(1000, "Thông điệp lỗi tối đa 1000 ký tự"),
  stack: z.string().max(4000).optional(),
  routePath: z.string().trim().max(256).optional(),
  buildSha: z.string().trim().max(64).optional(),
  pwaDisplayMode: PwaDisplayModeTelemetrySchema.optional(),
  userAgentFamily: z.string().trim().max(120).optional(),
  occurredAtMs: EpochMsSchema.optional(),
});

export const ClientErrorReportResponseSchema = z.object({
  ok: z.literal(true),
  accepted: z.literal(true),
  requestId: z.string().min(1).max(128),
  serverTime: EpochMsSchema,
});

/* ============================================================================
 * Exported Telemetry & Health Types
 * ========================================================================== */

export type HealthServerRole = z.infer<typeof HealthServerRoleSchema>;
export type HealthCheckStatus = z.infer<typeof HealthCheckStatusSchema>;
export type HealthLiveResponse = z.infer<typeof HealthLiveResponseSchema>;
export type DatabaseHealthCheck = z.infer<typeof DatabaseHealthCheckSchema>;
export type WorkerHeartbeatHealthCheck = z.infer<
  typeof WorkerHeartbeatHealthCheckSchema
>;
export type ObjectStorageHealthCheck = z.infer<
  typeof ObjectStorageHealthCheckSchema
>;
export type HealthReadyDetails = z.infer<typeof HealthReadyDetailsSchema>;
export type HealthReadyResponse = z.infer<typeof HealthReadyResponseSchema>;
export type ClientErrorKind = z.infer<typeof ClientErrorKindSchema>;
export type PwaDisplayModeTelemetry = z.infer<
  typeof PwaDisplayModeTelemetrySchema
>;
export type ClientErrorReport = z.infer<typeof ClientErrorReportSchema>;
export type ClientErrorReportResponse = z.infer<
  typeof ClientErrorReportResponseSchema
>;
