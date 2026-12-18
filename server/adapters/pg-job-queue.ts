import { and, asc, count, eq, gte, inArray, like, lt, lte, sql } from "drizzle-orm";
import { Cron } from "croner";
import type { QueueHealthSummary } from "../../shared/contracts";
import { backgroundJobs } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import { RetryablePushDeliveryError } from "../ports";
import type {
  EnqueueJobOptions,
  EnqueuedJobReceipt,
  JobQueuePort,
  QueuedJobContext,
  TanageJobHandler,
  TanageJobName,
  TanageJobPayloadMap,
} from "../ports";
import { toSafeQueueJobId, toSuccessorQueueJobId } from "./job-id-normalizer";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_LOCK_DURATION_MS = 45_000;
const DEFAULT_CLAIM_BATCH_SIZE = 8;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;

interface ClaimedPgJobRow {
  readonly safeId: string;
  readonly userId: string;
  readonly jobName: TanageJobName;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly maxAttempts: number;
}

interface RegisteredCronSpec {
  readonly name: string;
  readonly expression: string;
  readonly timezone: string;
  readonly task: () => Promise<void> | void;
  cron: Cron | null;
}

export interface PgJobQueueOptions {
  readonly db: TanagePgDatabase;
  readonly pollIntervalMs?: number;
  readonly lockDurationMs?: number;
  readonly claimBatchSize?: number;
}

function computeRetryDelayMs(attempts: number, error: unknown): number {
  if (
    error instanceof RetryablePushDeliveryError &&
    typeof error.retryAfterSec === "number" &&
    error.retryAfterSec > 0
  ) {
    return Math.min(MAX_BACKOFF_MS, error.retryAfterSec * 1000);
  }
  const exp = BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(MAX_BACKOFF_MS, Math.round(exp));
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

/**
 * Layer 7 PostgreSQL Durable Job Queue (`JobQueuePort`, `backend = "postgres-durable"`):
 * - 100% Drizzle Query Builder (works identically on Postgres.js & embedded PGlite)
 * - Active-Job Protection: never overwrites an actively locked `safe_id`; schedules
 *   updates into the single deterministic successor slot `${safeId}-next` via UPSERT
 * - Two-step Stale-Lock Recovery before each claim cycle:
 *   1. Exhausted stale locks (`attempts >= max_attempts`) -> finalized `'failed'` (`locked_until_ms = NULL`)
 *   2. Recoverable stale locks (`attempts < max_attempts`) -> returned to `'waiting'` (`locked_until_ms = NULL`)
 * - Contention-free claiming via `.for("update", { skipLocked: true })`
 */
export class PgJobQueueAdapter implements JobQueuePort {
  readonly backend = "postgres-durable" as const;

  private readonly db: TanagePgDatabase;
  private readonly pollIntervalMs: number;
  private readonly lockDurationMs: number;
  private readonly claimBatchSize: number;

  private workerRunning = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  private readonly activeExecutions = new Set<Promise<void>>();
  private readonly handlers = new Map<
    TanageJobName,
    (ctx: QueuedJobContext<TanageJobName>) => Promise<void>
  >();
  private readonly crons: RegisteredCronSpec[] = [];

  constructor(options: PgJobQueueOptions) {
    this.db = options.db;
    this.pollIntervalMs = Math.max(
      250,
      Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.lockDurationMs = Math.max(
      5_000,
      Math.floor(options.lockDurationMs ?? DEFAULT_LOCK_DURATION_MS),
    );
    this.claimBatchSize = Math.max(
      1,
      Math.min(
        50,
        Math.floor(options.claimBatchSize ?? DEFAULT_CLAIM_BATCH_SIZE),
      ),
    );
  }

  async init(): Promise<void> {
    // Schema managed via Drizzle SQL migrations
  }

  async close(): Promise<void> {
    await this.stopWorker();
  }

  registerHandler<K extends TanageJobName>(
    jobName: K,
    handler: TanageJobHandler<K>,
  ): void {
    this.handlers.set(
      jobName,
      handler as (ctx: QueuedJobContext<TanageJobName>) => Promise<void>,
    );
  }

  registerCron(
    name: string,
    expression: string,
    timezone: string,
    task: () => Promise<void> | void,
  ): void {
    const spec: RegisteredCronSpec = {
      name,
      expression,
      timezone,
      task,
      cron: null,
    };
    this.crons.push(spec);
    if (this.workerRunning) {
      this.activateCronSpec(spec);
    }
  }

  private activateCronSpec(spec: RegisteredCronSpec): void {
    if (spec.cron) return;
    spec.cron = new Cron(
      spec.expression,
      {
        timezone: spec.timezone,
        protect: true,
      },
      async () => {
        try {
          await spec.task();
        } catch (error) {
          console.error(
            `[tanage-queue:pg] Cron "${spec.name}" error:`,
            error,
          );
        }
      },
    );
  }

  async enqueue<K extends TanageJobName>(
    jobName: K,
    payload: TanageJobPayloadMap[K],
    options: EnqueueJobOptions,
  ): Promise<EnqueuedJobReceipt> {
    const nowMs = Date.now();
    const rawDelayMs =
      options.delayMs !== undefined
        ? options.delayMs
        : options.runAtMs !== undefined
          ? options.runAtMs - nowMs
          : 0;
    const safeDelayMs = Math.max(0, Math.round(rawDelayMs));
    const runAtMs = nowMs + safeDelayMs;
    const status = safeDelayMs > 0 ? "delayed" : "waiting";
    const maxAttempts = Math.max(
      1,
      Math.min(20, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
    );
    const payloadObj = payload as unknown as Record<string, unknown>;

    const primaryId = toSafeQueueJobId(options.dedupeKey);
    const successorId = toSuccessorQueueJobId(primaryId);

    const effectiveSafeId = await this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({
          status: backgroundJobs.status,
          lockedUntilMs: backgroundJobs.lockedUntilMs,
        })
        .from(backgroundJobs)
        .where(eq(backgroundJobs.safeId, primaryId))
        .for("update");

      const isActivelyLocked =
        existing !== undefined &&
        existing.status === "active" &&
        existing.lockedUntilMs !== null &&
        Number(existing.lockedUntilMs) >= nowMs;

      const targetId = isActivelyLocked ? successorId : primaryId;

      await tx
        .insert(backgroundJobs)
        .values({
          safeId: targetId,
          userId: options.userId,
          jobName,
          payloadJson: payloadObj,
          status,
          runAtMs,
          lockedUntilMs: null,
          attempts: 0,
          maxAttempts,
          lastError: null,
          updatedAtMs: nowMs,
        })
        .onConflictDoUpdate({
          target: backgroundJobs.safeId,
          set: {
            userId: options.userId,
            jobName,
            payloadJson: payloadObj,
            status,
            runAtMs,
            lockedUntilMs: null,
            attempts: 0,
            maxAttempts,
            lastError: null,
            updatedAtMs: nowMs,
          },
        });

      if (targetId === primaryId) {
        await tx
          .delete(backgroundJobs)
          .where(
            and(
              eq(backgroundJobs.safeId, successorId),
              inArray(backgroundJobs.status, [
                "waiting",
                "delayed",
                "completed",
                "failed",
              ]),
            ),
          );
      }

      return targetId;
    });

    if (this.workerRunning && safeDelayMs === 0) {
      queueMicrotask(() => {
        void this.pollAndExecuteOnce();
      });
    }

    return {
      safeJobId: effectiveSafeId,
      runAtMs,
    };
  }

  async cancelByDedupeKey(dedupeKey: string): Promise<number> {
    const primaryId = toSafeQueueJobId(dedupeKey);
    const successorId = toSuccessorQueueJobId(primaryId);

    const deleted = await this.db
      .delete(backgroundJobs)
      .where(
        and(
          inArray(backgroundJobs.safeId, [primaryId, successorId]),
          inArray(backgroundJobs.status, ["waiting", "delayed"]),
        ),
      )
      .returning({ safeId: backgroundJobs.safeId });

    return deleted.length;
  }

  async cancelUserJobs(
    userId: string,
    jobNamePrefix?: string,
  ): Promise<number> {
    const whereClause =
      jobNamePrefix && jobNamePrefix.length > 0
        ? and(
            eq(backgroundJobs.userId, userId),
            like(backgroundJobs.jobName, `${jobNamePrefix}%`),
            inArray(backgroundJobs.status, ["waiting", "delayed"]),
          )
        : and(
            eq(backgroundJobs.userId, userId),
            inArray(backgroundJobs.status, ["waiting", "delayed"]),
          );

    const deleted = await this.db
      .delete(backgroundJobs)
      .where(whereClause)
      .returning({ safeId: backgroundJobs.safeId });

    return deleted.length;
  }

  async startWorker(): Promise<void> {
    if (this.workerRunning) return;
    this.workerRunning = true;

    for (const spec of this.crons) {
      this.activateCronSpec(spec);
    }

    this.pollTimer = setInterval(() => {
      void this.pollAndExecuteOnce();
    }, this.pollIntervalMs);

    void this.pollAndExecuteOnce();
  }

  async stopWorker(): Promise<void> {
    this.workerRunning = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const spec of this.crons) {
      if (spec.cron) {
        spec.cron.stop();
        spec.cron = null;
      }
    }
    if (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
  }

  async pollAndExecuteOnce(): Promise<number> {
    if (!this.workerRunning || this.pollingInFlight) {
      return 0;
    }
    this.pollingInFlight = true;

    try {
      const claimed = await this.claimDueBatchAtomic();
      if (claimed.length === 0) return 0;

      const runners = claimed.map((row) => {
        const promise = this.executeClaimedJob(row).finally(() => {
          this.activeExecutions.delete(promise);
        });
        this.activeExecutions.add(promise);
        return promise;
      });

      await Promise.allSettled(runners);
      return claimed.length;
    } finally {
      this.pollingInFlight = false;
    }
  }

  private async claimDueBatchAtomic(): Promise<ClaimedPgJobRow[]> {
    const nowMs = Date.now();
    const nextLockedUntilMs = nowMs + this.lockDurationMs;

    return this.db.transaction(async (tx) => {
      // Step 1a: Finalize stale active locks that reached or exceeded `max_attempts`
      await tx
        .update(backgroundJobs)
        .set({
          status: "failed",
          lockedUntilMs: null,
          lastError: sql`COALESCE(${backgroundJobs.lastError}, 'Worker lock expired after reaching max_attempts')`,
          updatedAtMs: nowMs,
        })
        .where(
          and(
            eq(backgroundJobs.status, "active"),
            lt(backgroundJobs.lockedUntilMs, nowMs),
            gte(backgroundJobs.attempts, backgroundJobs.maxAttempts),
          ),
        );

      // Step 1b: Reclaim stale active locks with remaining attempts back to `'waiting'`
      await tx
        .update(backgroundJobs)
        .set({
          status: "waiting",
          lockedUntilMs: null,
          updatedAtMs: nowMs,
        })
        .where(
          and(
            eq(backgroundJobs.status, "active"),
            lt(backgroundJobs.lockedUntilMs, nowMs),
            lt(backgroundJobs.attempts, backgroundJobs.maxAttempts),
          ),
        );

      // Step 2: Claim due `'waiting' | 'delayed'` jobs with `FOR UPDATE SKIP LOCKED`
      const dueRows = await tx
        .select()
        .from(backgroundJobs)
        .where(
          and(
            inArray(backgroundJobs.status, ["waiting", "delayed"]),
            lte(backgroundJobs.runAtMs, nowMs),
          ),
        )
        .orderBy(asc(backgroundJobs.runAtMs))
        .limit(this.claimBatchSize)
        .for("update", { skipLocked: true });

      if (dueRows.length === 0) {
        return [];
      }

      const claimed: ClaimedPgJobRow[] = [];
      for (const row of dueRows) {
        const nextAttempts = Number(row.attempts) + 1;
        await tx
          .update(backgroundJobs)
          .set({
            status: "active",
            attempts: nextAttempts,
            lockedUntilMs: nextLockedUntilMs,
            updatedAtMs: nowMs,
          })
          .where(eq(backgroundJobs.safeId, row.safeId));

        claimed.push({
          safeId: row.safeId,
          userId: row.userId,
          jobName: row.jobName as TanageJobName,
          payload: row.payloadJson,
          attempts: nextAttempts,
          maxAttempts: Number(row.maxAttempts),
        });
      }

      return claimed;
    });
  }

  private async executeClaimedJob(row: ClaimedPgJobRow): Promise<void> {
    const handler = this.handlers.get(row.jobName);
    if (!handler) {
      await this.markJobFinalFailure(
        row.safeId,
        `Không tìm thấy worker handler cho loại job "${row.jobName}".`,
      );
      return;
    }

    try {
      await handler({
        safeJobId: row.safeId,
        jobName: row.jobName,
        payload: row.payload as unknown as TanageJobPayloadMap[TanageJobName],
        attempts: row.attempts,
        maxAttempts: row.maxAttempts,
      });

      await this.markJobCompleted(row.safeId);
    } catch (error) {
      const errMsg = formatErrorMessage(error);
      if (row.attempts < row.maxAttempts) {
        const retryDelayMs = computeRetryDelayMs(row.attempts, error);
        await this.rescheduleJobForRetry(row.safeId, retryDelayMs, errMsg);
      } else {
        await this.markJobFinalFailure(row.safeId, errMsg);
      }
    }
  }

  private async markJobCompleted(safeId: string): Promise<void> {
    await this.db
      .update(backgroundJobs)
      .set({
        status: "completed",
        lockedUntilMs: null,
        lastError: null,
        updatedAtMs: Date.now(),
      })
      .where(eq(backgroundJobs.safeId, safeId));
  }

  private async rescheduleJobForRetry(
    safeId: string,
    retryDelayMs: number,
    lastError: string,
  ): Promise<void> {
    const nowMs = Date.now();
    await this.db
      .update(backgroundJobs)
      .set({
        status: "delayed",
        runAtMs: nowMs + Math.max(1_000, retryDelayMs),
        lockedUntilMs: null,
        lastError,
        updatedAtMs: nowMs,
      })
      .where(eq(backgroundJobs.safeId, safeId));
  }

  private async markJobFinalFailure(
    safeId: string,
    lastError: string,
  ): Promise<void> {
    await this.db
      .update(backgroundJobs)
      .set({
        status: "failed",
        lockedUntilMs: null,
        lastError,
        updatedAtMs: Date.now(),
      })
      .where(eq(backgroundJobs.safeId, safeId));
  }

  async getHealthSummary(nowMs = Date.now()): Promise<QueueHealthSummary> {
    const since24hMs = Math.floor(nowMs) - 86_400_000;

    const [waitingRes, activeRes, completedRes, failedRes] = await Promise.all([
      this.db
        .select({ cnt: count() })
        .from(backgroundJobs)
        .where(inArray(backgroundJobs.status, ["waiting", "delayed"])),
      this.db
        .select({ cnt: count() })
        .from(backgroundJobs)
        .where(eq(backgroundJobs.status, "active")),
      this.db
        .select({ cnt: count() })
        .from(backgroundJobs)
        .where(
          and(
            eq(backgroundJobs.status, "completed"),
            gte(backgroundJobs.updatedAtMs, since24hMs),
          ),
        ),
      this.db
        .select({ cnt: count() })
        .from(backgroundJobs)
        .where(
          and(
            eq(backgroundJobs.status, "failed"),
            gte(backgroundJobs.updatedAtMs, since24hMs),
          ),
        ),
    ]);

    return {
      backend: this.backend,
      waitingAndDelayed: Number(waitingRes[0]?.cnt ?? 0),
      active: Number(activeRes[0]?.cnt ?? 0),
      completed24h: Number(completedRes[0]?.cnt ?? 0),
      failed24h: Number(failedRes[0]?.cnt ?? 0),
    };
  }

  async purgeOldJobs(olderThanMs: number): Promise<number> {
    const cutoffMs = Math.floor(olderThanMs);
    const deleted = await this.db
      .delete(backgroundJobs)
      .where(
        and(
          inArray(backgroundJobs.status, ["completed", "failed"]),
          lt(backgroundJobs.updatedAtMs, cutoffMs),
        ),
      )
      .returning({ safeId: backgroundJobs.safeId });

    return deleted.length;
  }
}
