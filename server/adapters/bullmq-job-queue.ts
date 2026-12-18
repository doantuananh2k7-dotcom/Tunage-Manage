import { Queue, Worker } from "bullmq";
import type { ConnectionOptions, Job } from "bullmq";
import { Cron } from "croner";
import type { QueueHealthSummary } from "../../shared/contracts";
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

const DEFAULT_QUEUE_NAME = "tanage-jobs";
const DEFAULT_MAX_ATTEMPTS = 5;
const REPLACEABLE_JOB_STATES = new Set<string>([
  "delayed",
  "waiting",
  "prioritized",
  "completed",
  "failed",
]);

interface RegisteredCronSpec {
  readonly name: string;
  readonly expression: string;
  readonly timezone: string;
  readonly task: () => Promise<void> | void;
  cron: Cron | null;
}

export interface BullMqJobQueueOptions {
  readonly redisUrl: string;
  readonly queueName?: string;
  readonly concurrency?: number;
}

/**
 * Parses a standard `redis://` or `rediss://` URL into BullMQ `ConnectionOptions`
 * with `maxRetriesPerRequest: null` (required by BullMQ blocking worker connections).
 */
export function parseRedisUrlToConnectionOptions(
  redisUrl: string,
): ConnectionOptions {
  const parsed = new URL(redisUrl.trim());
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  const dbPath = parsed.pathname.replace(/^\//, "");
  const db = dbPath.length > 0 ? Number.parseInt(dbPath, 10) : undefined;

  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number.isFinite(port) ? port : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db !== undefined && Number.isFinite(db) ? { db } : {}),
    ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

/**
 * BullMQ + Redis Durable Job Queue Adapter (`JobQueuePort`):
 * - Lazily initialized ONLY when `REDIS_URL` is configured (zero Redis connections otherwise)
 * - Enforces BullMQ-safe job IDs via `toSafeQueueJobId` (NEVER contains `:` or pure integers)
 * - True Upsert protocol: checks `existing = await queue.getJob(safeId)` -> `existing.getState()`
 *   -> removes replaceable states before re-adding with updated delay/payload, or routes to
 *   deterministic successor `${safeId}-next` when `state === "active"`
 * - `cancelByDedupeKey` cancels BOTH `safeId` AND `${safeId}-next` to guarantee zero ghost alarms
 */
export class BullMqJobQueueAdapter implements JobQueuePort {
  readonly backend = "bullmq-redis" as const;

  private readonly connection: ConnectionOptions;
  private readonly queueName: string;
  private readonly concurrency: number;

  private queue: Queue<TanageJobPayloadMap[TanageJobName], void, TanageJobName> | null =
    null;
  private worker: Worker<TanageJobPayloadMap[TanageJobName], void, TanageJobName> | null =
    null;
  private workerRunning = false;

  private readonly handlers = new Map<
    TanageJobName,
    (ctx: QueuedJobContext<TanageJobName>) => Promise<void>
  >();
  private readonly crons: RegisteredCronSpec[] = [];

  constructor(options: BullMqJobQueueOptions) {
    if (!options.redisUrl || options.redisUrl.trim().length === 0) {
      throw new Error(
        "[tanage-queue:bullmq] REDIS_URL bắt buộc phải được cấu hình khi khởi tạo BullMqJobQueueAdapter.",
      );
    }
    this.connection = parseRedisUrlToConnectionOptions(options.redisUrl);
    this.queueName = options.queueName ?? DEFAULT_QUEUE_NAME;
    this.concurrency = Math.max(
      1,
      Math.min(32, Math.floor(options.concurrency ?? 10)),
    );
  }

  private ensureQueue(): Queue<
    TanageJobPayloadMap[TanageJobName],
    void,
    TanageJobName
  > {
    if (!this.queue) {
      this.queue = new Queue<
        TanageJobPayloadMap[TanageJobName],
        void,
        TanageJobName
      >(this.queueName, {
        connection: this.connection,
        defaultJobOptions: {
          attempts: DEFAULT_MAX_ATTEMPTS,
          backoff: {
            type: "exponential",
            delay: 5_000,
          },
          removeOnComplete: {
            age: 3_600,
            count: 500,
          },
          removeOnFail: {
            age: 86_400,
            count: 500,
          },
        },
      });
    }
    return this.queue;
  }

  async init(): Promise<void> {
    this.ensureQueue();
  }

  async close(): Promise<void> {
    await this.stopWorker();
    if (this.queue) {
      try {
        await this.queue.close();
      } catch {
        // Ignore shutdown errors
      } finally {
        this.queue = null;
      }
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
            `[tanage-queue:bullmq] Cron "${spec.name}" error:`,
            error,
          );
        }
      },
    );
  }

  private async removeIfReplaceable(
    queue: Queue<TanageJobPayloadMap[TanageJobName], void, TanageJobName>,
    jobId: string,
  ): Promise<"removed" | "active" | "missing"> {
    const existing = await queue.getJob(jobId);
    if (!existing) return "missing";
    const state = await existing.getState();
    if (state === "active") {
      return "active";
    }
    if (REPLACEABLE_JOB_STATES.has(state)) {
      try {
        await existing.remove();
      } catch {
        // Race: job may have transitioned concurrently
      }
    }
    return "removed";
  }

  async enqueue<K extends TanageJobName>(
    jobName: K,
    payload: TanageJobPayloadMap[K],
    options: EnqueueJobOptions,
  ): Promise<EnqueuedJobReceipt> {
    const queue = this.ensureQueue();
    const nowMs = Date.now();
    const rawDelayMs =
      options.delayMs !== undefined
        ? options.delayMs
        : options.runAtMs !== undefined
          ? options.runAtMs - nowMs
          : 0;
    const safeDelayMs = Math.max(0, Math.round(rawDelayMs));
    const runAtMs = nowMs + safeDelayMs;
    const maxAttempts = Math.max(
      1,
      Math.min(20, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
    );

    const primaryId = toSafeQueueJobId(options.dedupeKey);
    const successorId = toSuccessorQueueJobId(primaryId);

    const primaryStatus = await this.removeIfReplaceable(queue, primaryId);
    let targetId = primaryId;

    if (primaryStatus === "active") {
      targetId = successorId;
      await this.removeIfReplaceable(queue, successorId);
    } else {
      // Clear any leftover non-active successor so only the updated primary runs
      await this.removeIfReplaceable(queue, successorId);
    }

    await queue.add(jobName, payload, {
      jobId: targetId,
      delay: safeDelayMs,
      attempts: maxAttempts,
      backoff: {
        type: "exponential",
        delay: 5_000,
      },
    });

    return {
      safeJobId: targetId,
      runAtMs,
    };
  }

  async cancelByDedupeKey(dedupeKey: string): Promise<number> {
    const queue = this.ensureQueue();
    const primaryId = toSafeQueueJobId(dedupeKey);
    const successorId = toSuccessorQueueJobId(primaryId);

    let removedCount = 0;
    for (const candidateId of [primaryId, successorId]) {
      const existing = await queue.getJob(candidateId);
      if (!existing) continue;
      const state = await existing.getState();
      if (state === "active") continue;
      if (REPLACEABLE_JOB_STATES.has(state)) {
        try {
          await existing.remove();
          removedCount += 1;
        } catch {
          // Ignore concurrent state transition
        }
      }
    }

    return removedCount;
  }

  async cancelUserJobs(
    userId: string,
    jobNamePrefix?: string,
  ): Promise<number> {
    const queue = this.ensureQueue();
    const jobs = await queue.getJobs(["delayed", "waiting", "prioritized"]);
    let removedCount = 0;

    for (const job of jobs) {
      if (!job || !job.data) continue;
      const dataUserId =
        typeof (job.data as { userId?: unknown }).userId === "string"
          ? (job.data as { userId: string }).userId
          : "";
      if (dataUserId !== userId) continue;
      if (jobNamePrefix && !job.name.startsWith(jobNamePrefix)) continue;

      try {
        await job.remove();
        removedCount += 1;
      } catch {
        // Ignore if job transitioned to active concurrently
      }
    }

    return removedCount;
  }

  async startWorker(): Promise<void> {
    this.ensureQueue();
    if (this.workerRunning) return;
    this.workerRunning = true;

    this.worker = new Worker<
      TanageJobPayloadMap[TanageJobName],
      void,
      TanageJobName
    >(
      this.queueName,
      async (
        job: Job<TanageJobPayloadMap[TanageJobName], void, TanageJobName>,
      ) => {
        const handler = this.handlers.get(job.name);
        if (!handler) {
          throw new Error(
            `Không tìm thấy worker handler cho loại job "${job.name}".`,
          );
        }
        await handler({
          safeJobId: job.id ?? toSafeQueueJobId(job.name),
          jobName: job.name,
          payload: job.data,
          attempts: job.attemptsStarted || job.attemptsMade + 1,
          maxAttempts: job.opts.attempts ?? DEFAULT_MAX_ATTEMPTS,
        });
      },
      {
        connection: this.connection,
        concurrency: this.concurrency,
      },
    );

    this.worker.on("error", (err) => {
      console.error("[tanage-queue:bullmq] Worker error:", err);
    });

    for (const spec of this.crons) {
      this.activateCronSpec(spec);
    }
  }

  async stopWorker(): Promise<void> {
    this.workerRunning = false;
    for (const spec of this.crons) {
      if (spec.cron) {
        spec.cron.stop();
        spec.cron = null;
      }
    }
    if (this.worker) {
      try {
        await this.worker.close();
      } catch {
        // Ignore shutdown errors
      } finally {
        this.worker = null;
      }
    }
  }

  async getHealthSummary(): Promise<QueueHealthSummary> {
    const queue = this.ensureQueue();
    const counts = await queue.getJobCounts(
      "waiting",
      "delayed",
      "prioritized",
      "active",
      "completed",
      "failed",
    );

    return {
      backend: this.backend,
      waitingAndDelayed:
        (counts.waiting ?? 0) +
        (counts.delayed ?? 0) +
        (counts.prioritized ?? 0),
      active: counts.active ?? 0,
      completed24h: counts.completed ?? 0,
      failed24h: counts.failed ?? 0,
    };
  }

  async purgeOldJobs(olderThanMs: number): Promise<number> {
    const queue = this.ensureQueue();
    const graceMs = Math.max(0, Date.now() - Math.floor(olderThanMs));
    const [cleanedCompleted, cleanedFailed] = await Promise.all([
      queue.clean(graceMs, 500, "completed"),
      queue.clean(graceMs, 500, "failed"),
    ]);
    return cleanedCompleted.length + cleanedFailed.length;
  }
}
