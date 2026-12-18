import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inArray, sql } from "drizzle-orm";
import type {
  HealthLiveResponse,
  HealthReadyResponse,
  HealthServerRole,
  MediaDbBackend,
  MediaStorageBackend,
} from "../../shared/contracts";
import { appSystemMeta } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  CheckReadinessOptions,
  ReadinessCheckOutcome,
  SystemHealthPort,
} from "../ports";
import { resolveServerBuildSha } from "./build-info";

/* ============================================================================
 * Tanage Layer 8 — PostgreSQL System Health & Worker Heartbeat Adapter
 * - Caches `SELECT 1` + worker heartbeat probes for 3,000ms (DDoS protection)
 * - Coalesces concurrent readiness checks via single-flight promise
 * - Verifies BOTH heartbeat freshness (<= 180s) AND `buildSha` match in prod so
 *   a stale heartbeat from a previous deployment never fools auto-rollback
 * - Touches `/tmp/tanage-worker.alive` on boot (0s) and every heartbeat (45s)
 *   for Docker Compose's dedicated `tanage-worker` container healthcheck
 * ========================================================================== */

export const WORKER_HEARTBEAT_MS_META_KEY = "worker_last_heartbeat_ms";
export const WORKER_HEARTBEAT_SHA_META_KEY = "worker_last_heartbeat_sha";
export const DEFAULT_READINESS_CACHE_TTL_MS = 3_000;
export const DEFAULT_WORKER_HEARTBEAT_MAX_AGE_MS = 180_000;

export function resolveDefaultWorkerAliveFilePath(): string {
  if (process.platform === "win32") {
    return path.join(os.tmpdir(), "tanage-worker.alive");
  }
  return "/tmp/tanage-worker.alive";
}

export interface PgSystemHealthOptions {
  readonly db: TanagePgDatabase;
  readonly dbBackend: MediaDbBackend;
  readonly storageBackend: MediaStorageBackend;
  readonly serverRole: HealthServerRole;
  readonly buildSha?: string;
  readonly isProduction?: boolean;
  readonly cacheTtlMs?: number;
  readonly workerHeartbeatMaxAgeMs?: number;
  readonly workerAliveFilePath?: string;
}

interface CachedProbeSnapshot {
  readonly checkedAtMs: number;
  readonly overallOk: boolean;
  readonly database: {
    readonly ok: boolean;
    readonly backend: MediaDbBackend;
    readonly latencyMs: number;
  };
  readonly workerHeartbeat: {
    readonly ok: boolean;
    readonly status: "ok" | "degraded" | "skipped";
    readonly lastHeartbeatMs: number | null;
    readonly ageMs: number | null;
    readonly workerBuildSha: string | null;
    readonly buildShaMatched: boolean;
  };
  readonly objectStorage: {
    readonly ok: boolean;
    readonly backend: MediaStorageBackend;
  };
}

export class PgSystemHealthAdapter implements SystemHealthPort {
  private readonly db: TanagePgDatabase;
  private readonly dbBackend: MediaDbBackend;
  private readonly storageBackend: MediaStorageBackend;
  private readonly serverRole: HealthServerRole;
  private readonly buildSha: string;
  private readonly isProduction: boolean;
  private readonly cacheTtlMs: number;
  private readonly workerHeartbeatMaxAgeMs: number;
  private readonly workerAliveFilePath: string;

  private cachedProbe: CachedProbeSnapshot | null = null;
  private inFlightProbe: Promise<CachedProbeSnapshot> | null = null;

  constructor(options: PgSystemHealthOptions) {
    this.db = options.db;
    this.dbBackend = options.dbBackend;
    this.storageBackend = options.storageBackend;
    this.serverRole = options.serverRole;
    this.buildSha = options.buildSha ?? resolveServerBuildSha();
    this.isProduction =
      options.isProduction ?? process.env.NODE_ENV === "production";
    this.cacheTtlMs = Math.max(
      0,
      Math.floor(options.cacheTtlMs ?? DEFAULT_READINESS_CACHE_TTL_MS),
    );
    this.workerHeartbeatMaxAgeMs = Math.max(
      5_000,
      Math.floor(
        options.workerHeartbeatMaxAgeMs ?? DEFAULT_WORKER_HEARTBEAT_MAX_AGE_MS,
      ),
    );
    this.workerAliveFilePath =
      options.workerAliveFilePath ?? resolveDefaultWorkerAliveFilePath();
  }

  getLiveStatus(nowMs = Date.now()): HealthLiveResponse {
    return {
      ok: true,
      service: "tanage-api",
      status: "live",
      timestampMs: Math.floor(nowMs),
    };
  }

  async recordWorkerHeartbeat(
    nowMs: number,
    recordedSha?: string,
  ): Promise<void> {
    const stampedMs = Math.floor(nowMs);
    const effectiveSha = (recordedSha?.trim() || this.buildSha).slice(0, 64);

    await this.db
      .insert(appSystemMeta)
      .values([
        {
          key: WORKER_HEARTBEAT_MS_META_KEY,
          value: String(stampedMs),
          updatedAt: stampedMs,
        },
        {
          key: WORKER_HEARTBEAT_SHA_META_KEY,
          value: effectiveSha,
          updatedAt: stampedMs,
        },
      ])
      .onConflictDoUpdate({
        target: appSystemMeta.key,
        set: {
          value: sql`excluded.value`,
          updatedAt: sql`excluded.updated_at`,
        },
      });

    // Touch worker liveness sentinel file for Docker `tanage-worker` container healthcheck
    try {
      fs.mkdirSync(path.dirname(this.workerAliveFilePath), { recursive: true });
      fs.writeFileSync(
        this.workerAliveFilePath,
        `${stampedMs}:${effectiveSha}\n`,
        "utf8",
      );
    } catch {
      // Non-fatal on restricted non-Docker test environments
    }

    // Invalidate cached probe immediately so newly recorded heartbeat becomes visible right away
    this.cachedProbe = null;
  }

  async checkReadiness(
    options: CheckReadinessOptions = {},
  ): Promise<ReadinessCheckOutcome> {
    const nowMs = Date.now();
    const useCache =
      !options.forceRefresh &&
      this.cachedProbe !== null &&
      nowMs - this.cachedProbe.checkedAtMs < this.cacheTtlMs;

    let snapshot: CachedProbeSnapshot;
    if (useCache && this.cachedProbe) {
      snapshot = this.cachedProbe;
    } else if (this.inFlightProbe) {
      snapshot = await this.inFlightProbe;
    } else {
      this.inFlightProbe = this.runFreshProbe();
      try {
        snapshot = await this.inFlightProbe;
        this.cachedProbe = snapshot;
      } finally {
        this.inFlightProbe = null;
      }
    }

    const basePayload: HealthReadyResponse = {
      ok: snapshot.overallOk,
      status: snapshot.overallOk ? "ready" : "degraded",
      timestampMs: snapshot.checkedAtMs,
    };

    const payload: HealthReadyResponse = options.includeDetails
      ? {
          ...basePayload,
          details: {
            buildSha: this.buildSha,
            serverRole: this.serverRole,
            checks: {
              database: snapshot.database,
              workerHeartbeat: snapshot.workerHeartbeat,
              objectStorage: snapshot.objectStorage,
            },
          },
        }
      : basePayload;

    return {
      httpStatus: snapshot.overallOk ? 200 : 503,
      payload,
    };
  }

  private async runFreshProbe(): Promise<CachedProbeSnapshot> {
    const checkedAtMs = Date.now();
    let dbOk = false;
    let latencyMs = 0;

    let lastHeartbeatMs: number | null = null;
    let workerBuildSha: string | null = null;

    const dbStart = Date.now();
    try {
      await this.db.execute(sql`SELECT 1`);
      dbOk = true;
      latencyMs = Math.max(0, Date.now() - dbStart);

      const rows = await this.db
        .select({
          key: appSystemMeta.key,
          value: appSystemMeta.value,
        })
        .from(appSystemMeta)
        .where(
          inArray(appSystemMeta.key, [
            WORKER_HEARTBEAT_MS_META_KEY,
            WORKER_HEARTBEAT_SHA_META_KEY,
          ]),
        );

      for (const row of rows) {
        if (row.key === WORKER_HEARTBEAT_MS_META_KEY) {
          const parsed = Number.parseInt(row.value, 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            lastHeartbeatMs = parsed;
          }
        } else if (row.key === WORKER_HEARTBEAT_SHA_META_KEY) {
          const trimmed = row.value.trim();
          if (trimmed.length > 0) {
            workerBuildSha = trimmed.slice(0, 64);
          }
        }
      }
    } catch {
      dbOk = false;
      latencyMs = Math.max(0, Date.now() - dbStart);
    }

    const ageMs =
      lastHeartbeatMs !== null ? Math.max(0, checkedAtMs - lastHeartbeatMs) : null;
    const isFresh = ageMs !== null && ageMs <= this.workerHeartbeatMaxAgeMs;
    const buildShaMatched =
      workerBuildSha !== null && workerBuildSha === this.buildSha;

    // Require BOTH fresh heartbeat AND exact buildSha match in production so stale
    // heartbeats from the previous container version cannot pass deploy readiness.
    const workerOk =
      dbOk && isFresh && (!this.isProduction || buildShaMatched);

    const objectStorageOk = true;
    const overallOk = dbOk && workerOk && objectStorageOk;

    return {
      checkedAtMs,
      overallOk,
      database: {
        ok: dbOk,
        backend: this.dbBackend,
        latencyMs,
      },
      workerHeartbeat: {
        ok: workerOk,
        status: workerOk ? "ok" : "degraded",
        lastHeartbeatMs,
        ageMs,
        workerBuildSha,
        buildShaMatched,
      },
      objectStorage: {
        ok: objectStorageOk,
        backend: this.storageBackend,
      },
    };
  }
}
