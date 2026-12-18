import { z } from "zod";
import { EntityIdSchema, EpochMsSchema, NonNegativeIntSchema } from "./primitives.schema";

/* ============================================================================
 * Identity, Passkey WebAuthn Info & 10-Seat Personal Allowlist Contracts
 * Pure TypeScript + Zod — ZERO shared-workspace / group-data schemas.
 * ========================================================================== */

export const MAX_ALLOWED_SEATS = 10 as const;

export const AccountRoleSchema = z.enum(["owner", "member"]);

export const NormalizedEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email("Địa chỉ email không hợp lệ")
  .max(254, "Địa chỉ email quá dài");

export const AllowlistSeatStatusSchema = z.enum([
  "invited",
  "claimed",
  "revoked",
]);

export const WebAuthnHintModeSchema = z.enum([
  "ready",
  "raw_ip_unsupported",
  "insecure_context",
]);

export const WebAuthnClientInfoSchema = z.object({
  rpId: z.string().min(1).max(255),
  expectedOrigins: z.array(z.string().min(1).max(512)),
  hintMode: WebAuthnHintModeSchema,
});

export const AuthUserSummarySchema = z.object({
  id: EntityIdSchema,
  email: NormalizedEmailSchema,
  name: z.string().trim().min(1).max(80),
  role: AccountRoleSchema,
  createdAt: EpochMsSchema,
});

export const AuthMeResponseSchema = z.object({
  ok: z.literal(true),
  authenticated: z.boolean(),
  user: AuthUserSummarySchema.nullable(),
  webauthn: WebAuthnClientInfoSchema,
  seatsUsed: z.number().int().min(0).max(MAX_ALLOWED_SEATS).optional(),
  maxSeats: z.number().int().positive().optional(),
});

export const AllowlistSeatSchema = z.object({
  email: NormalizedEmailSchema,
  displayName: z
    .string()
    .trim()
    .min(1, "Tên hiển thị không được rỗng")
    .max(60, "Tên hiển thị tối đa 60 ký tự"),
  role: AccountRoleSchema,
  inviteCode: z.string().trim().min(1).max(32).nullable(),
  requireInviteCodeOnFirstClaim: z.boolean(),
  status: AllowlistSeatStatusSchema,
  claimedByUserId: EntityIdSchema.nullable(),
  addedAt: z.number().int(),
  claimedAt: z.number().int().nullable(),
});

export const CreateAllowlistInviteRequestSchema = z.object({
  email: NormalizedEmailSchema,
  displayName: z
    .string()
    .trim()
    .min(1, "Vui lòng nhập tên người được cấp quyền")
    .max(60, "Tên hiển thị tối đa 60 ký tự"),
  requireInviteCodeOnFirstClaim: z.boolean().default(false),
});

export const VerifyAllowlistPrecheckRequestSchema = z.object({
  email: NormalizedEmailSchema,
  inviteCode: z.string().trim().max(32).optional(),
});

export const VerifyAllowlistPrecheckResponseSchema = z.object({
  ok: z.literal(true),
  email: NormalizedEmailSchema,
  displayName: z.string().trim().min(1).max(60),
  status: z.enum(["invited", "claimed"]),
  requireInviteCodeOnFirstClaim: z.boolean(),
  inviteGrantIssued: z.boolean(),
});

export const AllowlistListResponseSchema = z.object({
  ok: z.literal(true),
  seatsUsed: NonNegativeIntSchema,
  maxSeats: z.number().int().positive(),
  seats: z.array(AllowlistSeatSchema),
});

export const CreateAllowlistInviteResponseSchema = z.object({
  ok: z.literal(true),
  seat: AllowlistSeatSchema,
  seatsUsed: NonNegativeIntSchema,
  maxSeats: z.number().int().positive(),
});

export const RevokeAllowlistParamSchema = z.object({
  email: NormalizedEmailSchema,
});

export const RevokeAllowlistSeatResponseSchema = z.object({
  ok: z.literal(true),
  seat: AllowlistSeatSchema,
  seatsUsed: NonNegativeIntSchema,
  maxSeats: z.number().int().positive(),
  revokedSessionsCount: NonNegativeIntSchema,
  revokedPasskeysCount: NonNegativeIntSchema,
  disconnectedRealtimeCount: NonNegativeIntSchema,
});

/* ============================================================================
 * Exported Auth & Allowlist Types
 * ========================================================================== */

export type AccountRole = z.infer<typeof AccountRoleSchema>;
export type AllowlistSeatStatus = z.infer<typeof AllowlistSeatStatusSchema>;
export type WebAuthnHintMode = z.infer<typeof WebAuthnHintModeSchema>;
export type WebAuthnClientInfo = z.infer<typeof WebAuthnClientInfoSchema>;
export type AuthUserSummary = z.infer<typeof AuthUserSummarySchema>;
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;
export type AllowlistSeat = z.infer<typeof AllowlistSeatSchema>;
export type CreateAllowlistInviteRequest = z.infer<
  typeof CreateAllowlistInviteRequestSchema
>;
export type VerifyAllowlistPrecheckRequest = z.infer<
  typeof VerifyAllowlistPrecheckRequestSchema
>;
export type VerifyAllowlistPrecheckResponse = z.infer<
  typeof VerifyAllowlistPrecheckResponseSchema
>;
export type AllowlistListResponse = z.infer<typeof AllowlistListResponseSchema>;
export type CreateAllowlistInviteResponse = z.infer<
  typeof CreateAllowlistInviteResponseSchema
>;
export type RevokeAllowlistParam = z.infer<typeof RevokeAllowlistParamSchema>;
export type RevokeAllowlistSeatResponse = z.infer<
  typeof RevokeAllowlistSeatResponseSchema
>;
