import type {
  AcademicDeadlineRecord,
  AccountRole,
  ActiveFocusBroadcast,
  AllowlistSeat,
  ApiErrorCode,
  AuthUserSummary,
  ConfirmUploadRequest,
  ConfirmUploadResponse,
  CourseScheduleRecord,
  CreateAllowlistInviteRequest,
  DailyVitalsRecord,
  DeclarativeWebPushPayload,
  DeleteMediaResponse,
  DomainTableRecordMap,
  DownloadUrlResponse,
  EntityTableName,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  HealthLiveResponse,
  HealthReadyResponse,
  HealthServerRole,
  MediaAttachmentRecord,
  MediaDbBackend,
  MediaStorageBackend,
  NotificationPreferences,
  PillarTabId,
  PresignUploadRequest,
  PresignUploadResponse,
  QueueBackendKind,
  QueueHealthSummary,
  ReadingLinkRecord,
  RealtimeEvent,
  SkillTrackRecord,
  SnippetBugRecord,
  StorageQuotaSummary,
  SyncPullResponse,
  SyncPushBatchRequest,
  SyncPushBatchResponse,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
  WebAuthnClientInfo,
} from "../shared/contracts";

/* ============================================================================
 * Hexagonal Ports (Pure TypeScript — ZERO node:* / ZERO web-push / ZERO bullmq
 * ZERO croner / ZERO better-auth / ZERO process / ZERO Buffer)
 * Strict Layer 5 & 6 Multi-Tenant Personal Isolation by mandatory `userId`.
 * ========================================================================== */

export type TanageAuthVariables = {
  requestId: string;
  authUser: AuthUserSummary;
  logger?: LoggerPort;
};

export type TanageAuthedEnv = {
  Variables: TanageAuthVariables;
};

export type TanageAppEnv = {
  Variables: {
    requestId: string;
    authUser?: AuthUserSummary;
    logger?: LoggerPort;
  };
};

/* ============================================================================
 * Sync Journal Port (Strict Per-User Isolated Personal Vaults)
 * ========================================================================== */

export interface UserVaultSnapshot {
  readonly userId: string;
  readonly serverCursor: number;
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly expenses: readonly ExpenseRecord[];
  readonly dailyVitals: readonly DailyVitalsRecord[];
  readonly courses: readonly CourseScheduleRecord[];
  readonly deadlines: readonly AcademicDeadlineRecord[];
  readonly gradeSimPresets: readonly GradeSimPresetRecord[];
  readonly flashcards: readonly FlashcardRecord[];
  readonly snippets: readonly SnippetBugRecord[];
  readonly skillTracks: readonly SkillTrackRecord[];
  readonly readingLinks: readonly ReadingLinkRecord[];
  readonly tutoringClasses: readonly TutoringClassRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
  readonly mediaAttachments: readonly MediaAttachmentRecord[];
}

export interface SyncPushBatchOutcome {
  readonly response: SyncPushBatchResponse;
  readonly affectedTables: readonly EntityTableName[];
  readonly cursorAdvanced: boolean;
}

export interface SyncJournalPort {
  applyPushBatch(
    userId: string,
    request: SyncPushBatchRequest,
    actorRole?: AccountRole,
  ): Promise<SyncPushBatchOutcome>;
  pullChangesSince(
    userId: string,
    sinceCursor: number,
    limit: number,
    actorRole?: AccountRole,
  ): Promise<SyncPullResponse>;
  getServerCursor(userId: string, actorRole?: AccountRole): Promise<number>;
  claimLegacyForOwner(ownerUserId: string): Promise<boolean>;
  getUserVaultSnapshot(userId: string): Promise<UserVaultSnapshot>;
  getEntityRecord<K extends EntityTableName>(
    userId: string,
    table: K,
    entityId: string,
  ): Promise<DomainTableRecordMap[K] | null>;
}

/* ============================================================================
 * Realtime SSE Broker Port (Strict Per-User Isolated Multi-Device Channels)
 * ========================================================================== */

export type SseEventSink = (event: RealtimeEvent) => void;

export interface PresenceSnapshot {
  readonly connectedDevices: number;
  readonly activeFocus: ActiveFocusBroadcast | null;
}

export interface RegisteredSseClient {
  readonly clientId: string;
  readonly connectedDevices: number;
  readonly activeFocus: ActiveFocusBroadcast | null;
  readonly unregister: () => void;
}

export interface CursorAdvancedBroadcast {
  readonly cursor: number;
  readonly affectedTables: readonly EntityTableName[];
  readonly originDeviceId: string;
  readonly serverTime: number;
}

export interface RealtimeBrokerPort {
  registerClient(
    userId: string,
    deviceId: string,
    sink: SseEventSink,
    onForceClose?: () => void,
  ): RegisteredSseClient;
  publishCursorAdvanced(
    userId: string,
    payload: CursorAdvancedBroadcast,
  ): void;
  setActiveFocus(
    userId: string,
    deviceId: string,
    activeFocus: ActiveFocusBroadcast | null,
  ): PresenceSnapshot;
  getPresenceSnapshot(userId: string): PresenceSnapshot;
  disconnectUser(userId: string, reason: string): number;
}

/* ============================================================================
 * 10-Seat Personal Allowlist Store Port (O(1) RAM Verification + Persistence)
 * ========================================================================== */

export type AllowlistMemberVerification =
  | {
      readonly ok: true;
      readonly seat: AllowlistSeat;
    }
  | {
      readonly ok: false;
      readonly code: "FORBIDDEN_NOT_INVITED" | "FORBIDDEN_SEAT_REVOKED";
      readonly message: string;
    };

export type AllowlistPrecheckResult =
  | {
      readonly ok: true;
      readonly seat: AllowlistSeat;
      readonly status: "invited" | "claimed";
      readonly requiresInviteCode: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "FORBIDDEN_NOT_INVITED"
        | "FORBIDDEN_SEAT_REVOKED"
        | "FORBIDDEN_INVALID_INVITE_CODE";
      readonly message: string;
    };

export type AddAllowlistSeatResult =
  | {
      readonly ok: true;
      readonly seat: AllowlistSeat;
      readonly seatsUsed: number;
      readonly maxSeats: number;
      readonly reactivated: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "FORBIDDEN_SEATS_FULL" | "BAD_REQUEST";
      readonly message: string;
    };

export type RevokeAllowlistSeatResult =
  | {
      readonly ok: true;
      readonly seat: AllowlistSeat;
      readonly previousClaimedUserId: string | null;
      readonly seatsUsed: number;
      readonly maxSeats: number;
    }
  | {
      readonly ok: false;
      readonly code: "FORBIDDEN_SELF_REVOKE" | "BAD_REQUEST";
      readonly message: string;
    };

export interface AllowlistStorePort {
  init(): Promise<void>;
  close(): Promise<void>;
  reloadIfDiskChanged(): Promise<boolean>;
  normalizeEmail(email: string): string;
  getSeatByEmail(email: string): AllowlistSeat | null;
  getSeatByUserId(userId: string): AllowlistSeat | null;
  isEmailActive(email: string): boolean;
  isUserActive(userId: string): boolean;
  verifyActiveMember(
    email: string,
    userId?: string,
  ): AllowlistMemberVerification;
  verifyInvitePrecheck(
    email: string,
    inviteCode?: string,
  ): AllowlistPrecheckResult;
  markSeatClaimed(
    email: string,
    userId: string,
    displayName?: string,
  ): Promise<AllowlistSeat | null>;
  listSeats(): readonly AllowlistSeat[];
  countActiveSeats(): number;
  getMaxSeats(): number;
  addOrReinviteSeat(
    input: CreateAllowlistInviteRequest,
  ): Promise<AddAllowlistSeatResult>;
  revokeSeat(
    email: string,
    actorEmail: string,
  ): Promise<RevokeAllowlistSeatResult>;
}

/* ============================================================================
 * Auth Gateway Port & Stateless OTP Delivery Port
 * ========================================================================== */

export interface AuthSessionSnapshot {
  readonly sessionId: string;
  readonly expiresAt: number;
  readonly user: AuthUserSummary;
}

export interface RevokeUserSessionsResult {
  readonly revokedSessionsCount: number;
  readonly revokedPasskeysCount: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

export interface OtpDeliveryPayload {
  readonly email: string;
  readonly otp: string;
  readonly type:
    | "sign-in"
    | "email-verification"
    | "forget-password"
    | "change-email";
  readonly displayName: string;
  readonly role: AccountRole;
}

export type OtpDeliveryHook = (
  payload: OtpDeliveryPayload,
) => Promise<void> | void;

export interface OtpDeliveryPort {
  sendOtp(payload: OtpDeliveryPayload): Promise<void>;
}

export interface AuthGatewayPort {
  init(): Promise<void>;
  close(): Promise<void>;
  handleAuthRequest(
    rawReq: Request,
    connRemoteAddr?: string | null,
  ): Promise<Response>;
  getSessionFromHeaders(headers: Headers): Promise<AuthSessionSnapshot | null>;
  revokeAllUserSessions(userId: string): Promise<RevokeUserSessionsResult>;
  purgeExpiredSessions(nowMs?: number): Promise<number>;
  getTrustedOrigins(): readonly string[];
  getWebAuthnClientInfo(request?: Request): WebAuthnClientInfo;
  consumeOtpRateLimit(clientIp: string, email: string): RateLimitDecision;
  createInviteGrantCookie(email: string, isSecure: boolean): string;
  verifyInviteGrantFromHeaders(headers: Headers, email: string): boolean;
  isLoopbackAddress(remoteAddr?: string | null): boolean;
  resolveTrustedPublicOrigin(
    rawReq: Request,
    connRemoteAddr?: string | null,
  ): string;
}

/* ============================================================================
 * Layer 6 — Strict Per-User Push Subscriptions & VAPID Push Gateway Ports
 * ========================================================================== */

export interface StoredPushSubscription {
  readonly endpoint: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly appOrigin: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly vapidPublicKey: string;
  readonly preferences: NotificationPreferences;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastSuccessAt: number | null;
  readonly failureCount: number;
}

export interface UpsertStoredPushSubscriptionInput {
  readonly endpoint: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly appOrigin: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly vapidPublicKey: string;
  readonly preferences: NotificationPreferences;
}

export interface PushSubscriptionStorePort {
  init(): Promise<void>;
  close(): Promise<void>;
  upsertSubscription(
    input: UpsertStoredPushSubscriptionInput,
  ): Promise<StoredPushSubscription>;
  updatePreferences(
    userId: string,
    preferences: NotificationPreferences,
    deviceId?: string,
  ): Promise<number>;
  deleteByEndpoint(endpoint: string, userId?: string): Promise<number>;
  deleteByUserAndDevice(userId: string, deviceId: string): Promise<number>;
  deleteAllForUser(userId: string): Promise<number>;
  listByUser(userId: string): Promise<readonly StoredPushSubscription[]>;
  getByEndpoint(endpoint: string): Promise<StoredPushSubscription | null>;
  listDistinctUserIdsWithEnabledPush(): Promise<readonly string[]>;
  recordDeliverySuccess(endpoint: string, deliveredAtMs: number): Promise<void>;
  recordDeliveryFailure(endpoint: string): Promise<number>;
}

export type PushUrgency = "very-low" | "low" | "normal" | "high";

export interface PushSendOptions {
  readonly ttlSeconds?: number;
  readonly urgency?: PushUrgency;
  readonly topic?: string;
}

export type PushDeliveryResult =
  | {
      readonly ok: true;
      readonly statusCode: number;
    }
  | {
      readonly ok: false;
      readonly outcome: "gone";
      readonly statusCode: 404 | 410;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly outcome: "permanent_error";
      readonly statusCode: number;
      readonly message: string;
    };

/**
 * Thrown exclusively on transient Push Service failures (HTTP 429, 5xx, network timeout)
 * so the 2-stage durable job queue retries ONLY the affected `deliver.single_push` endpoint.
 */
export class RetryablePushDeliveryError extends Error {
  readonly statusCode: number;
  readonly retryAfterSec?: number;

  constructor(message: string, statusCode: number, retryAfterSec?: number) {
    super(message);
    this.name = "RetryablePushDeliveryError";
    this.statusCode = statusCode;
    this.retryAfterSec = retryAfterSec;
  }
}

export interface PushGatewayPort {
  getVapidPublicKey(): string;
  sendDeclarativePush(
    subscription: StoredPushSubscription,
    envelope: DeclarativeWebPushPayload,
    options?: PushSendOptions,
  ): Promise<PushDeliveryResult>;
}

/* ============================================================================
 * Layer 6 — 2-Stage Durable Job Queue Port (BullMQ Redis / SQLite Fallback)
 * Stage 1 (`orchestrate.*`): Strict single-userId JIT Revalidation -> fan-out
 * Stage 2 (`deliver.single_push`): 1 job = 1 endpoint isolated retry boundary
 * ========================================================================== */

export interface OrchestratePomodoroAlarmPayload {
  readonly userId: string;
  readonly focusLabel: string;
  readonly expectedEndAtEpochMs: number;
  readonly originDeviceId?: string;
}

export interface OrchestrateCourseReminderPayload {
  readonly userId: string;
  readonly courseId: string;
  readonly occurrenceDateKey: string;
  readonly expectedStartEpochMs: number;
}

export interface OrchestrateTutoringReminderPayload {
  readonly userId: string;
  readonly sessionId: string;
  readonly expectedStartEpochMs: number;
}

export interface OrchestrateDeadlineAlertPayload {
  readonly userId: string;
  readonly deadlineId: string;
  readonly expectedDueEpochMs: number;
}

export interface OrchestrateWeeklyDigestPayload {
  readonly userId: string;
  readonly weekKey: string;
  readonly manual?: boolean;
}

export interface OrchestrateTestBellPayload {
  readonly userId: string;
  readonly targetTab: PillarTabId;
  readonly requestedAtMs: number;
  readonly delaySeconds: 0 | 6;
}

export interface DeliverSinglePushPayload {
  readonly userId: string;
  readonly eventId: string;
  readonly endpoint: string;
  readonly envelope: DeclarativeWebPushPayload;
  readonly ttlSeconds: number;
  readonly urgency: PushUrgency;
  readonly topic?: string;
}

export interface MediaPurgeObjectPayload {
  readonly userId: string;
  readonly attachmentId: string;
  readonly objectKey: string;
}

export interface TanageJobPayloadMap {
  readonly "orchestrate.pomodoro_alarm": OrchestratePomodoroAlarmPayload;
  readonly "orchestrate.course_reminder": OrchestrateCourseReminderPayload;
  readonly "orchestrate.tutoring_reminder": OrchestrateTutoringReminderPayload;
  readonly "orchestrate.deadline_alert": OrchestrateDeadlineAlertPayload;
  readonly "orchestrate.weekly_digest": OrchestrateWeeklyDigestPayload;
  readonly "orchestrate.test_bell": OrchestrateTestBellPayload;
  readonly "deliver.single_push": DeliverSinglePushPayload;
  readonly "media-purge-object": MediaPurgeObjectPayload;
}

export type TanageJobName = keyof TanageJobPayloadMap;

export interface EnqueueJobOptions {
  readonly dedupeKey: string;
  readonly userId: string;
  readonly delayMs?: number;
  readonly runAtMs?: number;
  readonly maxAttempts?: number;
}

export interface EnqueuedJobReceipt {
  readonly safeJobId: string;
  readonly runAtMs: number;
}

export interface QueuedJobContext<K extends TanageJobName = TanageJobName> {
  readonly safeJobId: string;
  readonly jobName: K;
  readonly payload: TanageJobPayloadMap[K];
  readonly attempts: number;
  readonly maxAttempts: number;
}

export type TanageJobHandler<K extends TanageJobName = TanageJobName> = (
  ctx: QueuedJobContext<K>,
) => Promise<void>;

export interface JobQueuePort {
  readonly backend: QueueBackendKind;
  init(): Promise<void>;
  close(): Promise<void>;
  enqueue<K extends TanageJobName>(
    jobName: K,
    payload: TanageJobPayloadMap[K],
    options: EnqueueJobOptions,
  ): Promise<EnqueuedJobReceipt>;
  cancelByDedupeKey(dedupeKey: string): Promise<number>;
  cancelUserJobs(userId: string, jobNamePrefix?: string): Promise<number>;
  registerHandler<K extends TanageJobName>(
    jobName: K,
    handler: TanageJobHandler<K>,
  ): void;
  startWorker(): Promise<void>;
  stopWorker(): Promise<void>;
  registerCron(
    name: string,
    expression: string,
    timezone: string,
    task: () => Promise<void> | void,
  ): void;
  getHealthSummary(nowMs?: number): Promise<QueueHealthSummary>;
  purgeOldJobs(olderThanMs: number): Promise<number>;
}

/* ============================================================================
 * Layer 6 — Durable Cross-Process Rate Limiter Port (SQLite or Redis)
 * ========================================================================== */

export interface RateLimiterPort {
  init(): Promise<void>;
  close(): Promise<void>;
  consume(
    key: string,
    maxRequests: number,
    windowMs: number,
    nowMs?: number,
  ): Promise<RateLimitDecision>;
  purgeExpired(nowMs?: number): Promise<number>;
}

/* ============================================================================
 * Layer 7 — Isolated Personal Media Vault Port (Pure TS + Web Streams ONLY)
 * ZERO drizzle-orm / postgres / pglite / aws4fetch / node:* / process / Buffer
 * ========================================================================== */

export type MediaVaultFailureStatus = 400 | 401 | 403 | 404 | 410 | 413 | 422 | 429;

export type MediaVaultResult<T> =
  | {
      readonly ok: true;
      readonly data: T;
    }
  | {
      readonly ok: false;
      readonly status: MediaVaultFailureStatus;
      readonly code: ApiErrorCode;
      readonly message: string;
    };

export interface PresignUploadForUserInput {
  readonly userId: string;
  readonly request: PresignUploadRequest;
  readonly publicBaseOrigin: string;
}

export interface ConfirmUploadForUserInput {
  readonly userId: string;
  readonly request: ConfirmUploadRequest;
  readonly originDeviceId?: string;
}

export interface GetDownloadUrlForUserInput {
  readonly userId: string;
  readonly attachmentId: string;
  readonly download: boolean;
  readonly publicBaseOrigin: string;
}

export interface SoftDeleteMediaForUserInput {
  readonly userId: string;
  readonly attachmentId: string;
  readonly originDeviceId?: string;
}

export interface LocalPutStreamInput {
  readonly token: string;
  readonly contentType: string | null;
  readonly contentLength: number | null;
  readonly body: ReadableStream<Uint8Array> | null;
}

export type LocalPutStreamResult =
  | {
      readonly ok: true;
      readonly byteSize: number;
      readonly etag: string;
    }
  | {
      readonly ok: false;
      readonly status: MediaVaultFailureStatus;
      readonly code: ApiErrorCode;
      readonly message: string;
    };

export interface LocalGetStreamInput {
  readonly token: string;
  readonly download: boolean;
}

export type LocalGetStreamResult =
  | {
      readonly ok: true;
      readonly stream: ReadableStream<Uint8Array>;
      readonly contentType: string;
      readonly contentLength: number;
      readonly contentDisposition: string;
      readonly cacheControl: string;
      readonly contentSecurityPolicy: string;
    }
  | {
      readonly ok: false;
      readonly status: MediaVaultFailureStatus;
      readonly code: ApiErrorCode;
      readonly message: string;
    };

export interface MediaReclaimSummary {
  readonly reclaimedPendingCount: number;
  readonly purgedDeletedCount: number;
}

export interface MediaVaultPort {
  readonly storageBackend: MediaStorageBackend;
  getQuotaSummary(userId: string): Promise<StorageQuotaSummary>;
  presignUpload(
    input: PresignUploadForUserInput,
  ): Promise<MediaVaultResult<PresignUploadResponse>>;
  confirmUpload(
    input: ConfirmUploadForUserInput,
  ): Promise<MediaVaultResult<ConfirmUploadResponse>>;
  getDownloadUrl(
    input: GetDownloadUrlForUserInput,
  ): Promise<MediaVaultResult<DownloadUrlResponse>>;
  softDeleteAttachment(
    input: SoftDeleteMediaForUserInput,
  ): Promise<MediaVaultResult<DeleteMediaResponse>>;
  handleLocalPut(input: LocalPutStreamInput): Promise<LocalPutStreamResult>;
  handleLocalGet(input: LocalGetStreamInput): Promise<LocalGetStreamResult>;
  purgeAttachmentObjectIfDeleted(
    userId: string,
    attachmentId: string,
    objectKey: string,
  ): Promise<boolean>;
  reclaimExpiredAndSoftDeletedObjects(
    nowMs?: number,
  ): Promise<MediaReclaimSummary>;
}

/* ============================================================================
 * Layer 8 — Privacy-Safe Observability & Health Ports (Pure TypeScript)
 * ZERO pino / @sentry/node / drizzle-orm / postgres / node:* / process / Buffer
 * ========================================================================== */

export type LogContext = Readonly<Record<string, unknown>>;

export interface LoggerPort {
  debug(context: LogContext, message: string): void;
  info(context: LogContext, message: string): void;
  warn(context: LogContext, message: string): void;
  error(context: LogContext, message: string): void;
  child(bindings: LogContext): LoggerPort;
}

export interface ErrorCaptureContext {
  readonly requestId?: string;
  readonly userId?: string;
  readonly routePath?: string;
  readonly method?: string;
  readonly statusCode?: number;
  readonly tags?: Readonly<Record<string, string>>;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface ErrorTrackerPort {
  readonly enabled: boolean;
  captureException(error: unknown, context?: ErrorCaptureContext): void;
  captureMessage(
    message: string,
    level?: "info" | "warning" | "error",
    context?: ErrorCaptureContext,
  ): void;
  flush(timeoutMs?: number): Promise<boolean>;
}

export interface CheckReadinessOptions {
  readonly includeDetails?: boolean;
  readonly forceRefresh?: boolean;
}

export interface ReadinessCheckOutcome {
  readonly httpStatus: 200 | 503;
  readonly payload: HealthReadyResponse;
}

export interface SystemHealthPort {
  getLiveStatus(nowMs?: number): HealthLiveResponse;
  checkReadiness(
    options?: CheckReadinessOptions,
  ): Promise<ReadinessCheckOutcome>;
  recordWorkerHeartbeat(nowMs: number, buildSha?: string): Promise<void>;
}

export function createNoopLogger(): LoggerPort {
  const noop: LoggerPort = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => noop,
  };
  return noop;
}

export function createNoopErrorTracker(): ErrorTrackerPort {
  return {
    enabled: false,
    captureException: () => undefined,
    captureMessage: () => undefined,
    flush: async () => true,
  };
}

export interface NoopSystemHealthOptions {
  readonly buildSha?: string;
  readonly serverRole?: HealthServerRole;
  readonly dbBackend?: MediaDbBackend;
  readonly storageBackend?: MediaStorageBackend;
}

export function createNoopSystemHealth(
  options: NoopSystemHealthOptions = {},
): SystemHealthPort {
  const buildSha = options.buildSha ?? "local-dev";
  const serverRole = options.serverRole ?? "all";
  const dbBackend = options.dbBackend ?? "pglite";
  const storageBackend = options.storageBackend ?? "local-signed";
  let lastHeartbeatMs: number | null = Date.now();
  let lastHeartbeatSha: string | null = buildSha;

  return {
    getLiveStatus(nowMs = Date.now()): HealthLiveResponse {
      return {
        ok: true,
        service: "tanage-api",
        status: "live",
        timestampMs: Math.floor(nowMs),
      };
    },
    async checkReadiness(
      checkOptions: CheckReadinessOptions = {},
    ): Promise<ReadinessCheckOutcome> {
      const nowMs = Date.now();
      const base: HealthReadyResponse = {
        ok: true,
        status: "ready",
        timestampMs: nowMs,
      };
      if (!checkOptions.includeDetails) {
        return { httpStatus: 200, payload: base };
      }
      return {
        httpStatus: 200,
        payload: {
          ...base,
          details: {
            buildSha,
            serverRole,
            checks: {
              database: {
                ok: true,
                backend: dbBackend,
                latencyMs: 0,
              },
              workerHeartbeat: {
                ok: true,
                status: "ok",
                lastHeartbeatMs,
                ageMs:
                  lastHeartbeatMs !== null
                    ? Math.max(0, nowMs - lastHeartbeatMs)
                    : null,
                workerBuildSha: lastHeartbeatSha,
                buildShaMatched: lastHeartbeatSha === buildSha,
              },
              objectStorage: {
                ok: true,
                backend: storageBackend,
              },
            },
          },
        },
      };
    },
    async recordWorkerHeartbeat(
      nowMs: number,
      recordedSha?: string,
    ): Promise<void> {
      lastHeartbeatMs = Math.floor(nowMs);
      lastHeartbeatSha = recordedSha ?? buildSha;
    },
  };
}

/* ============================================================================
 * Cloud Owner Auth Port (HMAC-SHA256 HttpOnly Cookie, Scrypt, Dual Rate-Limit)
 * ========================================================================== */

export interface OwnerSessionPayload {
  readonly sub: "owner";
  readonly iat: number;
  readonly exp: number;
  readonly v: number;
}

export interface OwnerSessionCheckResult {
  readonly authenticated: boolean;
  readonly payload: OwnerSessionPayload | null;
  readonly refreshed: boolean;
  readonly setCookieHeader?: string;
}

export interface OwnerLoginOutcome {
  readonly ok: boolean;
  readonly status: 200 | 400 | 401 | 429 | 503;
  readonly message?: string;
  readonly retryAfterSec?: number;
  readonly rateLimitScope?: "ip" | "global";
  readonly setCookieHeader?: string;
  readonly session?: OwnerSessionPayload;
}

export interface OwnerAuthPort {
  isConfigured(): boolean;
  checkSession(request: Request, nowMs?: number): OwnerSessionCheckResult;
  loginWithPassword(
    request: Request,
    password: string,
    remoteAddr?: string | null,
    nowMs?: number,
  ): Promise<OwnerLoginOutcome>;
  buildLogoutCookie(request: Request): string;
}

/* ============================================================================
 * TA-Bot AI Chat Ports (Dedicated `chat_ratelimit` + Multi-Provider Router)
 * ========================================================================== */

export interface ChatRateLimitDecision {
  readonly allowed: boolean;
  readonly count: number;
  readonly remaining: number;
  readonly retryAfterSec: number;
  readonly resetAtMs: number;
}

export interface ChatRateLimiterPort {
  init(): Promise<void>;
  close(): Promise<void>;
  consume(
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs?: number,
  ): Promise<ChatRateLimitDecision>;
}

export interface AiChatRouterPort {
  getStatus(): {
    readonly aiConfigured: boolean;
    readonly providerCount: number;
    readonly primaryProvider: string | null;
  };
  generateCompletion(req: {
    readonly systemPrompt: string;
    readonly history: ReadonlyArray<{
      readonly role: "user" | "assistant";
      readonly content: string;
    }>;
    readonly userMessage: string;
    readonly image?: {
      readonly mimeType: "image/jpeg" | "image/png" | "image/webp";
      readonly base64Data: string;
    } | null;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly text: string;
    readonly providerUsed: string;
    readonly modelUsed: string;
    readonly latencyMs: number;
    readonly attemptsUsed: number;
  }>;
  pingProviders(): Promise<
    ReadonlyArray<{
      readonly name: string;
      readonly type: "gemini" | "openai";
      readonly model: string;
      readonly supportsVision: boolean;
      readonly status:
        | "OK"
        | "INVALID_KEY_401"
        | "RATE_LIMITED_429"
        | "TIMEOUT"
        | "UPSTREAM_5XX"
        | "NETWORK_ERROR";
      readonly latencyMs: number;
    }>
  >;
}

/* ============================================================================
 * Composition Root Dependencies
 * ========================================================================== */

export interface ApiDeps {
  readonly journalStore: SyncJournalPort;
  readonly realtimeBroker: RealtimeBrokerPort;
  readonly authGateway: AuthGatewayPort;
  readonly allowlistStore: AllowlistStorePort;
  readonly pushStore: PushSubscriptionStorePort;
  readonly pushGateway: PushGatewayPort;
  readonly jobQueue: JobQueuePort;
  readonly rateLimiter: RateLimiterPort;
  readonly chatRateLimiter?: ChatRateLimiterPort;
  readonly aiChatRouter?: AiChatRouterPort;
  readonly ownerAuth?: OwnerAuthPort;
  readonly mediaVault?: MediaVaultPort;
  readonly logger?: LoggerPort;
  readonly errorTracker?: ErrorTrackerPort;
  readonly systemHealth?: SystemHealthPort;
  readonly buildSha?: string;
  readonly resolveRemoteAddr?: (context: unknown) => string | null;
  readonly apiVersion?: string;
}
