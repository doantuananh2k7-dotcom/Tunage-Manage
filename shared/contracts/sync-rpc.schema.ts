import { z } from "zod";
import { MediaAttachmentRecordSchema } from "./media.schema";
import {
  AcademicDeadlineRecordSchema,
  CourseScheduleRecordSchema,
  DailyVitalsRecordSchema,
  ENTITY_PATCH_SCHEMAS,
  ENTITY_RECORD_SCHEMAS,
  ExpenseRecordSchema,
  FlashcardRecordSchema,
  GradeSimPresetRecordSchema,
  ReadingLinkRecordSchema,
  SkillTrackRecordSchema,
  SnippetBugRecordSchema,
  TimeBlockRecordSchema,
  TutoringClassRecordSchema,
  TutoringSessionRecordSchema,
  ValidatedEntityRecordSchema,
} from "./entities.schema";
import {
  DeviceIdSchema,
  EntityIdSchema,
  EntityTableNameSchema,
  EpochMsSchema,
  NonNegativeIntSchema,
  PositiveEpochMsSchema,
  SyncOperationKindSchema,
} from "./primitives.schema";
import type { EntityTableName } from "./primitives.schema";

/* ============================================================================
 * Additive Numeric Delta Registry (Atomic Server-Side Accumulation)
 * ========================================================================== */

export const ADDITIVE_NUMERIC_FIELDS_BY_TABLE: Readonly<
  Record<EntityTableName, readonly string[]>
> = {
  timeBlocks: [],
  expenses: [],
  dailyVitals: ["waterMl", "focusMinutes"],
  courses: ["attendedCount", "absentCount"],
  deadlines: [],
  gradeSimPresets: [],
  flashcards: [],
  snippets: [],
  skillTracks: ["doneUnits"],
  readingLinks: [],
  tutoringClasses: ["taughtInCycle", "unpaidAmount"],
  tutoringSessions: [],
  mediaAttachments: [],
};

/* ============================================================================
 * Lowercase HTTP Header Contract (Hono RPC Rule 4)
 * ========================================================================== */

export const SyncDeviceHeaderSchema = z.object({
  "x-tanage-device-id": DeviceIdSchema,
});

/* ============================================================================
 * Push Batch Request & Response Schemas
 * ========================================================================== */

export const DeleteTombstonePayloadSchema = z.object({
  id: EntityIdSchema,
  deletedAt: PositiveEpochMsSchema,
  updatedAt: EpochMsSchema.optional(),
});

const OutboxPushOperationBaseSchema = z.object({
  opId: EntityIdSchema,
  seq: z.number().int().min(1),
  entityTable: EntityTableNameSchema,
  entityId: EntityIdSchema,
  operation: SyncOperationKindSchema,
  clientTimestamp: EpochMsSchema,
  baseUpdatedAt: EpochMsSchema.nullable(),
  changedFields: z.array(z.string().min(1).max(64)).max(64).optional(),
  numericDeltas: z
    .record(z.string().min(1).max(64), z.number().finite())
    .optional(),
  payload: z.record(z.string(), z.unknown()),
});

export const OutboxPushOperationSchema =
  OutboxPushOperationBaseSchema.superRefine((op, ctx) => {
    const fullSchema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const patchSchema = ENTITY_PATCH_SCHEMAS[op.entityTable];

    if (op.operation === "CREATE") {
      const parsed = fullSchema.safeParse(op.payload);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["payload", ...issue.path],
            message: issue.message,
          });
        }
        return;
      }
      if (parsed.data.id !== op.entityId) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "id"],
          message: "payload.id phải trùng khớp với entityId",
        });
      }
      return;
    }

    if (op.operation === "UPDATE") {
      const parsed = patchSchema.safeParse(op.payload);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["payload", ...issue.path],
            message: issue.message,
          });
        }
        return;
      }
      if (parsed.data.id !== undefined && parsed.data.id !== op.entityId) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "id"],
          message: "payload.id phải trùng khớp với entityId",
        });
      }
      if (op.numericDeltas) {
        const allowedFields = new Set(
          ADDITIVE_NUMERIC_FIELDS_BY_TABLE[op.entityTable],
        );
        for (const field of Object.keys(op.numericDeltas)) {
          if (!allowedFields.has(field)) {
            ctx.addIssue({
              code: "custom",
              path: ["numericDeltas", field],
              message: `Trường "${field}" không hỗ trợ cộng dồn numericDeltas trên bảng "${op.entityTable}"`,
            });
          }
        }
      }
      return;
    }

    // operation === "DELETE": accept full record OR minimal tombstone { id, deletedAt }
    const tombstoneParsed = DeleteTombstonePayloadSchema.safeParse(op.payload);
    if (tombstoneParsed.success) {
      if (tombstoneParsed.data.id !== op.entityId) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "id"],
          message: "payload.id phải trùng khớp với entityId",
        });
      }
      return;
    }

    const fullParsed = fullSchema.safeParse(op.payload);
    if (fullParsed.success) {
      if (fullParsed.data.id !== op.entityId) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "id"],
          message: "payload.id phải trùng khớp với entityId",
        });
      }
      return;
    }

    ctx.addIssue({
      code: "custom",
      path: ["payload"],
      message:
        "Thao tác DELETE yêu cầu bản ghi đầy đủ hoặc tombstone hợp lệ { id, deletedAt }",
    });
  });

export const SyncPushBatchRequestSchema = z.object({
  deviceId: DeviceIdSchema,
  operations: z
    .array(OutboxPushOperationSchema)
    .min(1, "Lô đồng bộ phải chứa ít nhất 1 thao tác")
    .max(50, "Mỗi lô đồng bộ tối đa 50 thao tác"),
});

export const SyncPushOutcomeSchema = z.enum([
  "applied",
  "duplicate_ignored",
  "stale_ignored",
  "rejected_validation",
]);

export const SyncPushItemResultSchema = z.object({
  opId: EntityIdSchema,
  outcome: SyncPushOutcomeSchema,
  serverCursor: NonNegativeIntSchema,
  effectiveUpdatedAt: EpochMsSchema.optional(),
  authoritativeRecord: ValidatedEntityRecordSchema.nullable().optional(),
  reason: z.string().optional(),
});

export const SyncPushBatchResponseSchema = z.object({
  ok: z.literal(true),
  serverTime: EpochMsSchema,
  serverCursor: NonNegativeIntSchema,
  results: z.array(SyncPushItemResultSchema),
});

/* ============================================================================
 * Pull Delta Query & Response Schemas
 * ========================================================================== */

export const SyncPullQuerySchema = z.object({
  sinceCursor: z.coerce.number().int().min(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const SyncChangeEntrySchema = z.discriminatedUnion("entityTable", [
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("timeBlocks"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: TimeBlockRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("expenses"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: ExpenseRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("dailyVitals"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: DailyVitalsRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("courses"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: CourseScheduleRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("deadlines"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: AcademicDeadlineRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("gradeSimPresets"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: GradeSimPresetRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("flashcards"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: FlashcardRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("snippets"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: SnippetBugRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("skillTracks"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: SkillTrackRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("readingLinks"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: ReadingLinkRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("tutoringClasses"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: TutoringClassRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("tutoringSessions"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: TutoringSessionRecordSchema,
  }),
  z.object({
    cursor: z.number().int().min(1),
    entityTable: z.literal("mediaAttachments"),
    entityId: EntityIdSchema,
    updatedAt: EpochMsSchema,
    record: MediaAttachmentRecordSchema,
  }),
]);

export const SyncPullResponseSchema = z.object({
  ok: z.literal(true),
  serverTime: EpochMsSchema,
  serverCursor: NonNegativeIntSchema,
  nextCursor: NonNegativeIntSchema,
  hasMore: z.boolean(),
  resetRequired: z.boolean(),
  changes: z.array(SyncChangeEntrySchema),
});

/* ============================================================================
 * Health Check & Standardized API Error Envelope (400 / 422 / 500)
 * ========================================================================== */

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.literal("tanage-api"),
  version: z.string(),
  serverTime: EpochMsSchema,
  serverCursor: NonNegativeIntSchema,
  connectedDevices: NonNegativeIntSchema,
});

export const ApiErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "BAD_REQUEST",
  "INTERNAL_ERROR",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "PAYLOAD_TOO_LARGE",
  "STORAGE_QUOTA_EXCEEDED",
  "FORBIDDEN_NOT_INVITED",
  "FORBIDDEN_INVALID_INVITE_CODE",
  "FORBIDDEN_SEAT_REVOKED",
  "FORBIDDEN_SEATS_FULL",
  "FORBIDDEN_INSUFFICIENT_ROLE",
  "FORBIDDEN_SELF_REVOKE",
  "TOO_MANY_REQUESTS",
]);

export const ApiErrorIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});

export const ApiErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: ApiErrorCodeSchema,
    message: z.string(),
    requestId: z.string().optional(),
    issues: z.array(ApiErrorIssueSchema).optional(),
  }),
});

/* ============================================================================
 * Exported Sync RPC Types
 * ========================================================================== */

export type SyncDeviceHeader = z.infer<typeof SyncDeviceHeaderSchema>;
export type DeleteTombstonePayload = z.infer<
  typeof DeleteTombstonePayloadSchema
>;
export type OutboxPushOperation = z.infer<typeof OutboxPushOperationSchema>;
export type SyncPushBatchRequest = z.infer<typeof SyncPushBatchRequestSchema>;
export type SyncPushOutcome = z.infer<typeof SyncPushOutcomeSchema>;
export type SyncPushItemResult = z.infer<typeof SyncPushItemResultSchema>;
export type SyncPushBatchResponse = z.infer<typeof SyncPushBatchResponseSchema>;
export type SyncPullQuery = z.infer<typeof SyncPullQuerySchema>;
export type SyncChangeEntry = z.infer<typeof SyncChangeEntrySchema>;
export type SyncPullResponse = z.infer<typeof SyncPullResponseSchema>;
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;
export type ApiErrorIssue = z.infer<typeof ApiErrorIssueSchema>;
export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;
