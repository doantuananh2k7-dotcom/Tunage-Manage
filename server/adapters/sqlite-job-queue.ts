import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Cron } from "croner";
import type { QueueHealthSummary } from "../../shared/contracts";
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
import {
  normalizeSqliteParams,
  openTanageSqlite,
  runInImmediateTransaction,
} from "./sqlite-helpers";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_LOCK_DURATION_MS = 45_000;
const DEFAULT_CLAIM_BATCH_SIZE = 8;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;

interface ClaimedSqliteJobRow {
  readonly safeId: string;
  readonly userId: string;
  readonly jobName: TanageJobName;
  readonly payloadJson: string;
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

export interface SqliteDurableJobQueueOptions {
  readonly dbPath?: string;
  readonly pollIntervalMs?: number;
  readonly lockDurationMs?: number;
  readonly claimBatchSize?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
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
 * Durable SQLite Job Queue Adapter (`JobQueuePort`, `.data/tanage-jobs.sqlite`):
 * - Uses `openTanageSqlite` (WAL + busy_timeout=5000 + synchronous=NORMAL + foreign_keys=ON)
 * - Every read-then-write runs inside `BEGIN IMMEDIATE`
 * - Safe-Upsert via `toSafeQueueJobId` (and deterministic `${safeId}-next` when primary is `active`)
 * - Atomic Stale-Lock Recovery: marks exhausted expired locks `failed` BEFORE reclaiming
 *   expired locks with remaining attempts (`attempts < max_attempts`)
 * - Timezone-accurate Cron scheduling via `croner` (`protect: true`)
 */
export class SqliteDurableJobQueueAdapter implements JobQueuePort {
  readonly backend = "sqlite-durable" as const;

  private readonly dbPath: string;
  private readonly pollIntervalMs: number;
  private readonly lockDurationMs: number;
  private readonly claimBatchSize: number;

  private db: DatabaseSync | null = null;
  private initialized = false;
  private workerRunning = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  private readonly activeExecutions = new Set<Promise<void>>();

  private readonly handlers = new Map<
    TanageJobName,
    (ctx: QueuedJobContext<TanageJobName>) => Promise<void>
  >();
  private readonly crons: RegisteredCronSpec[] = [];

  constructor(options: SqliteDurableJobQueueOptions = {}) {
    const env = options.env ?? process.env;
    this.dbPath =
      options.dbPath ??
      env.TANAGE_JOBS_DB_PATH ??
      path.resolve(process.cwd(), ".data", "tanage-jobs.sqlite");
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
      Math.min(50, Math.floor(options.claimBatchSize ?? DEFAULT_CLAIM_BATCH_SIZE)),
    );
  }

  getDbPath(): string {
    return this.dbPath;
  }

  private ensureDb(): DatabaseSync {
    if (!this.db) {
      this.db = openTanageSqlite(this.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS background_jobs (
          safe_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          job_name TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL,
          run_at_ms INTEGER NOT NULL,
          locked_until_ms INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          last_error TEXT,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_background_jobs_user_id
          ON background_jobs(user_id);
        CREATE INDEX IF NOT EXISTS idx_background_jobs_status_run_at
          ON background_jobs(status, run_at_ms);
        CREATE INDEX IF NOT EXISTS idx_background_jobs_status_locked
          ON background_jobs(status, locked_until_ms);
      `);
    }
    return this.db;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.ensureDb();
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.stopWorker();
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // Ignore already-closed handle
    } finally {
      this.db = null;
      this.initialized = false;
    }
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
            `[tanage-queue:sqlite] Cron "${spec.name}" error:`,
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
    await this.init();
    const db = this.ensureDb();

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
    const payloadJson = JSON.stringify(payload);

    const primaryId = toSafeQueueJobId(options.dedupeKey);
    const successorId = toSuccessorQueueJobId(primaryId);

    const effectiveSafeId = runInImmediateTransaction(db, () => {
      const existing = db
        .prepare(
          "SELECT status, locked_until_ms FROM background_jobs WHERE safe_id = ?",
        )
        .get(...normalizeSqliteParams(primaryId)) as
        | Record<string, unknown>
        | undefined;

      const isActivelyLocked =
        existing !== undefined &&
        existing.status === "active" &&
        typeof existing.locked_until_ms === "number" &&
        existing.locked_until_ms >= nowMs;

      const targetId = isActivelyLocked ? successorId : primaryId;

      db.prepare(
        `INSERT INTO background_jobs (
          safe_id, user_id, job_name, payload_json, status,
          run_at_ms, locked_until_ms, attempts, max_attempts, last_error, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(safe_id) DO UPDATE SET
          user_id = excluded.user_id,
          job_name = excluded.job_name,
          payload_json = excluded.payload_json,
          status = excluded.status,
          run_at_ms = excluded.run_at_ms,
          locked_until_ms = NULL,
          attempts = 0,
          max_attempts = excluded.max_attempts,
          last_error = NULL,
          updated_at_ms = excluded.updated_at_ms
        WHERE background_jobs.status != 'active'
           OR background_jobs.locked_until_ms IS NULL
           OR background_jobs.locked_until_ms < excluded.updated_at_ms`,
      ).run(
        ...normalizeSqliteParams(
          targetId,
          options.userId,
          jobName,
          payloadJson,
          status,
          runAtMs,
          null,
          0,
          maxAttempts,
          null,
          nowMs,
        ),
      );

      if (targetId === primaryId) {
        // Clear any stale non-active successor to prevent duplicate alarm firing
        db.prepare(
          `DELETE FROM background_jobs
           WHERE safe_id = ?
             AND status IN ('waiting', 'delayed', 'completed', 'failed')`,
        ).run(...normalizeSqliteParams(successorId));
      }

      return targetId;
    });

    // Wake local poll loop immediately if this process is also running the worker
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
    await this.init();
    const db = this.ensureDb();
    const primaryId = toSafeQueueJobId(dedupeKey);
    const successorId = toSuccessorQueueJobId(primaryId);

    return runInImmediateTransaction(db, () => {
      const res = db
        .prepare(
          `DELETE FROM background_jobs
           WHERE safe_id IN (?, ?)
             AND status IN ('waiting', 'delayed')`,
        )
        .run(...normalizeSqliteParams(primaryId, successorId));
      return Number(res.changes);
    });
  }

  async cancelUserJobs(
    userId: string,
    jobNamePrefix?: string,
  ): Promise<number> {
    await this.init();
    const db = this.ensureDb();

    return runInImmediateTransaction(db, () => {
      if (jobNamePrefix && jobNamePrefix.length > 0) {
        const res = db
          .prepare(
            `DELETE FROM background_jobs
             WHERE user_id = ?
               AND job_name LIKE ?
               AND status IN ('waiting', 'delayed')`,
          )
          .run(...normalizeSqliteParams(userId, `${jobNamePrefix}%`));
        return Number(res.changes);
      }

      const res = db
        .prepare(
          `DELETE FROM background_jobs
           WHERE user_id = ?
             AND status IN ('waiting', 'delayed')`,
        )
        .run(...normalizeSqliteParams(userId));
      return Number(res.changes);
    });
  }

  async startWorker(): Promise<void> {
    await this.init();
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

  /**
   * Exposed for testing / deterministic drain: runs one atomic stale-lock recovery
   * + claim pass and awaits execution of claimed due jobs.
   */
  async pollAndExecuteOnce(): Promise<number> {
    if (!this.workerRunning || this.pollingInFlight || !this.db) {
      return 0;
    }
    this.pollingInFlight = true;

    try {
      const claimed = this.claimDueBatchAtomic();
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

  private claimDueBatchAtomic(): ClaimedSqliteJobRow[] {
    const db = this.ensureDb();
    const nowMs = Date.now();
    const nextLockedUntilMs = nowMs + this.lockDurationMs;

    return runInImmediateTransaction(db, () => {
      // Step 1 (Mandatory Stale-Lock Exhaustion): finalize expired locks that exhausted attempts
      db.prepare(
        `UPDATE background_jobs
         SET status = 'failed',
             locked_until_ms = NULL,
             last_error = COALESCE(last_error, 'Worker lock expired after reaching max_attempts'),
             updated_at_ms = ?
         WHERE status = 'active'
           AND locked_until_ms < ?
           AND attempts >= max_attempts`,
      ).run(...normalizeSqliteParams(nowMs, nowMs));

      // Step 2: Claim both ready waiting/delayed jobs AND recoverable stale-locked jobs
      const rows = db
        .prepare(
          `SELECT safe_id, user_id, job_name, payload_json, attempts, max_attempts
           FROM background_jobs
           WHERE (status IN ('waiting', 'delayed') AND run_at_ms <= ?)
              OR (status = 'active' AND locked_until_ms < ? AND attempts < max_attempts)
           ORDER BY run_at_ms ASC
           LIMIT ?`,
        )
        .all(...normalizeSqliteParams(nowMs, nowMs, this.claimBatchSize)) as Array<
        Record<string, unknown>
      >;

      if (rows.length === 0) {
        return [];
      }

      const claimStmt = db.prepare(
        `UPDATE background_jobs
         SET status = 'active',
             attempts = attempts + 1,
             locked_until_ms = ?,
             updated_at_ms = ?
         WHERE safe_id = ?`,
      );

      const claimed: ClaimedSqliteJobRow[] = [];
      for (const row of rows) {
        const safeId = String(row.safe_id);
        const attemptsAfterClaim = Number(row.attempts) + 1;
        claimStmt.run(
          ...normalizeSqliteParams(nextLockedUntilMs, nowMs, safeId),
        );
        claimed.push({
          safeId,
          userId: String(row.user_id),
          jobName: String(row.job_name) as TanageJobName,
          payloadJson: String(row.payload_json),
          attempts: attemptsAfterClaim,
          maxAttempts: Number(row.max_attempts),
        });
      }

      return claimed;
    });
  }

  private async executeClaimedJob(row: ClaimedSqliteJobRow): Promise<void> {
    const handler = this.handlers.get(row.jobName);
    if (!handler) {
      this.markJobFinalFailure(
        row.safeId,
        `Không tìm thấy worker handler cho loại job "${row.jobName}".`,
      );
      return;
    }

    let parsedPayload: TanageJobPayloadMap[TanageJobName];
    try {
      parsedPayload = JSON.parse(
        row.payloadJson,
      ) as TanageJobPayloadMap[TanageJobName];
    } catch (error) {
      this.markJobFinalFailure(
        row.safeId,
        `Payload JSON hỏng: ${formatErrorMessage(error)}`,
      );
      return;
    }

    try {
      await handler({
        safeJobId: row.safeId,
        jobName: row.jobName,
        payload: parsedPayload,
        attempts: row.attempts,
        maxAttempts: row.maxAttempts,
      });

      this.markJobCompleted(row.safeId);
    } catch (error) {
      const errMsg = formatErrorMessage(error);
      if (row.attempts < row.maxAttempts) {
        const retryDelayMs = computeRetryDelayMs(row.attempts, error);
        this.rescheduleJobForRetry(row.safeId, retryDelayMs, errMsg);
      } else {
        this.markJobFinalFailure(row.safeId, errMsg);
      }
    }
  }

  private markJobCompleted(safeId: string): void {
    if (!this.db) return;
    runInImmediateTransaction(this.db, () => {
      this.db!.prepare(
        `UPDATE background_jobs
         SET status = 'completed',
             locked_until_ms = NULL,
             last_error = NULL,
             updated_at_ms = ?
         WHERE safe_id = ?`,
      ).run(...normalizeSqliteParams(Date.now(), safeId));
    });
  }

  private rescheduleJobForRetry(
    safeId: string,
    retryDelayMs: number,
    lastError: string,
  ): void {
    if (!this.db) return;
    const nowMs = Date.now();
    const nextRunAtMs = nowMs + Math.max(1_000, retryDelayMs);
    runInImmediateTransaction(this.db, () => {
      this.db!.prepare(
        `UPDATE background_jobs
         SET status = 'delayed',
             run_at_ms = ?,
             locked_until_ms = NULL,
             last_error = ?,
             updated_at_ms = ?
         WHERE safe_id = ?`,
      ).run(...normalizeSqliteParams(nextRunAtMs, lastError, nowMs, safeId));
    });
  }

  private markJobFinalFailure(safeId: string, lastError: string): void {
    if (!this.db) return;
    runInImmediateTransaction(this.db, () => {
      this.db!.prepare(
        `UPDATE background_jobs
         SET status = 'failed',
             locked_until_ms = NULL,
             last_error = ?,
             updated_at_ms = ?
         WHERE safe_id = ?`,
      ).run(...normalizeSqliteParams(lastError, Date.now(), safeId));
    });
  }

  async getHealthSummary(nowMs = Date.now()): Promise<QueueHealthSummary> {
    await this.init();
    const db = this.ensureDb();
    const since24hMs = Math.floor(nowMs) - 86_400_000;

    const waitingRow = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM background_jobs WHERE status IN ('waiting', 'delayed')",
      )
      .get() as Record<string, unknown> | undefined;
    const activeRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM background_jobs WHERE status = 'active'")
      .get() as Record<string, unknown> | undefined;
    const completedRow = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM background_jobs WHERE status = 'completed' AND updated_at_ms >= ?",
      )
      .get(...normalizeSqliteParams(since24hMs)) as
      | Record<string, unknown>
      | undefined;
    const failedRow = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM background_jobs WHERE status = 'failed' AND updated_at_ms >= ?",
      )
      .get(...normalizeSqliteParams(since24hMs)) as
      | Record<string, unknown>
      | undefined;

    return {
      backend: this.backend,
      waitingAndDelayed: Number(waitingRow?.cnt ?? 0),
      active: Number(activeRow?.cnt ?? 0),
      completed24h: Number(completedRow?.cnt ?? 0),
      failed24h: Number(failedRow?.cnt ?? 0),
    };
  }

  async purgeOldJobs(olderThanMs: number): Promise<number> {
    await this.init();
    const db = this.ensureDb();
    const cutoffMs = Math.floor(olderThanMs);

    return runInImmediateTransaction(db, () => {
      const res = db
        .prepare(
          `DELETE FROM background_jobs
           WHERE status IN ('completed', 'failed')
             AND updated_at_ms < ?`,
        )
        .run(...normalizeSqliteParams(cutoffMs));
      return Number(res.changes);
    });
  }
}
