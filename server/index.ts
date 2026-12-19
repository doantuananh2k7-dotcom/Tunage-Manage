import "./instrument";

import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { BetterAuthAdapter } from "./adapters/better-auth-adapter";
import { resolveServerBuildSha } from "./adapters/build-info";
import { BullMqJobQueueAdapter } from "./adapters/bullmq-job-queue";
import { RedisDurableRateLimiter } from "./adapters/durable-rate-limiter";
import { createEnvAiChatRouter } from "./adapters/env-ai-router";
import { MemorySseBroker } from "./adapters/memory-sse-broker";
import {
  createOtpDeliveryAdapter,
  toOtpDeliveryHook,
} from "./adapters/otp-delivery-adapter";
import {
  OwnerAuthAdapter,
  PgAuthRateLimitStore,
} from "./adapters/owner-auth-adapter";
import { PgAllowlistStore } from "./adapters/pg-allowlist-store";
import { PgChatRateLimiter } from "./adapters/pg-chat-rate-limiter";
import { PgJobQueueAdapter } from "./adapters/pg-job-queue";
import { PgJournalStore } from "./adapters/pg-journal-store";
import {
  PgMediaVault,
  createObjectStorageAdapter,
} from "./adapters/pg-media-vault";
import { PgPushSubscriptionStore } from "./adapters/pg-push-subscription-store";
import { PgRateLimiter } from "./adapters/pg-rate-limiter";
import { PgSystemHealthAdapter } from "./adapters/pg-system-health";
import { createPinoLogger } from "./adapters/pino-logger";
import { createErrorTrackerFromEnv } from "./adapters/sentry-error-tracker";
import { VapidWebPushGateway } from "./adapters/vapid-web-push-adapter";
import { createApiApp } from "./app";
import {
  closeDatabase,
  initDatabase,
  parseTanageServerRole,
} from "./db/client";
import { runLegacyImporter } from "./db/legacy-importer";
import { withStartupMigrationLock } from "./db/migrate";
import { appSystemMeta } from "./db/schema";
import type { JobQueuePort, RateLimiterPort } from "./ports";
import { createProductionPwaApp } from "./static-pwa";
import { createTanageWorker } from "./workers/tanage-worker";
import type { TanageWorkerController } from "./workers/tanage-worker";

/**
 * Local structural typing for Bun's runtime global (`Bun.serve`) so `server/index.ts`
 * runs natively on both Node.js (>= 22.13 / 24) and Bun (>= 1.4+) without installing `@types/bun`
 * or breaking `tsc -p tsconfig.server.json` (`"types": ["node"]`).
 */
interface MinimalBunSocketAddress {
  readonly address?: string;
}

interface MinimalBunServer {
  readonly port?: number;
  readonly hostname?: string;
  requestIP?(request: Request): MinimalBunSocketAddress | null;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
}

interface MinimalBunServeGlobal {
  serve(options: {
    readonly fetch: (
      request: Request,
      server: MinimalBunServer,
    ) => Response | Promise<Response>;
    readonly port: number;
    readonly hostname: string;
    readonly idleTimeout?: number;
  }): MinimalBunServer;
}

function getBunRuntime(): MinimalBunServeGlobal | undefined {
  return (globalThis as unknown as { Bun?: MinimalBunServeGlobal }).Bun;
}

const DEFAULT_PORT = 8787;
const parsedPort = Number.parseInt(process.env.PORT ?? "", 10);
const port =
  Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535
    ? parsedPort
    : DEFAULT_PORT;
const hostname = process.env.HOST ?? "0.0.0.0";
const serverRole = parseTanageServerRole(process.env.TANAGE_SERVER_ROLE);
const isWorkerOnly = serverRole === "worker";
const isProduction = process.env.NODE_ENV === "production";
const redisUrl = process.env.REDIS_URL?.trim() || "";
const buildSha = resolveServerBuildSha(process.env);

const logger = createPinoLogger({
  service: isWorkerOnly ? "tanage-worker" : "tanage-api",
  serverRole,
  buildSha,
});
const errorTracker = createErrorTrackerFromEnv();

async function main(): Promise<void> {
  // 1. Run SQL migrations & Layer 5/6 legacy importer inside ONE shared startup advisory lock
  await withStartupMigrationLock(async (ctx) => {
    await ctx.runMigrations();
    if (ctx.serverRole === "all" || ctx.serverRole === "api") {
      await runLegacyImporter(ctx.db);
    } else {
      // Worker waits on the same startup lock then verifies schema readiness
      await ctx.db
        .select({ key: appSystemMeta.key })
        .from(appSystemMeta)
        .limit(1);
    }
  });

  // 2. Initialize runtime singleton database handle (Postgres.js OR embedded PGlite)
  const dbHandle = await initDatabase();
  const db = dbHandle.db;

  // 3. Instantiate PostgreSQL-backed hexagonal adapters
  const allowlistStore = new PgAllowlistStore({
    db,
    readOnly: isWorkerOnly,
  });
  await allowlistStore.init();

  const pushStore = new PgPushSubscriptionStore({ db });
  await pushStore.init();

  const pushGateway = new VapidWebPushGateway({
    pushStore,
  });

  const otpDelivery = createOtpDeliveryAdapter();
  const authGateway = new BetterAuthAdapter({
    db,
    allowlistStore,
    pushStore,
    otpDeliveryHook: toOtpDeliveryHook(otpDelivery),
  });
  await authGateway.init();

  const jobQueue: JobQueuePort =
    redisUrl.length > 0
      ? new BullMqJobQueueAdapter({ redisUrl })
      : new PgJobQueueAdapter({ db });
  await jobQueue.init();

  const rateLimiter: RateLimiterPort =
    redisUrl.length > 0
      ? new RedisDurableRateLimiter({ redisUrl })
      : new PgRateLimiter({ db });
  await rateLimiter.init();

  const authRateLimitStore = new PgAuthRateLimitStore({ db });
  await authRateLimitStore.init();
  const ownerAuth = new OwnerAuthAdapter({
    rateLimitStore: authRateLimitStore,
  });

  const chatRateLimiter = new PgChatRateLimiter({ db });
  await chatRateLimiter.init();
  const aiChatRouter = createEnvAiChatRouter();

  const journalStore = new PgJournalStore({
    db,
    jobQueue,
  });
  await journalStore.init();

  const realtimeBroker = new MemorySseBroker();

  const objectStorage = createObjectStorageAdapter({
    localSigningSecret: authGateway.getSecret(),
  });

  const mediaVault = new PgMediaVault({
    db,
    dbBackend: dbHandle.backend,
    storage: objectStorage,
    realtimeBroker,
    jobQueue,
  });

  const systemHealth = new PgSystemHealthAdapter({
    db,
    dbBackend: dbHandle.backend,
    storageBackend: mediaVault.storageBackend,
    serverRole,
    buildSha,
    isProduction,
  });

  // 4. Start Background Worker & Crons (`all` or `worker`)
  let workerController: TanageWorkerController | null = null;
  if (serverRole === "all" || serverRole === "worker") {
    workerController = createTanageWorker({
      journalStore,
      allowlistStore,
      authGateway,
      pushStore,
      pushGateway,
      jobQueue,
      rateLimiter,
      mediaVault,
      systemHealth,
      logger,
      errorTracker,
      buildSha,
    });
    await workerController.start();
  }

  // 5. Start HTTP API Server (`all` or `api`)
  let stopHttpServer: (() => Promise<void>) | null = null;

  if (serverRole === "all" || serverRole === "api") {
    const bunGlobal = getBunRuntime();
    const bunRemoteAddrMap = new WeakMap<Request, string | null>();

    const apiApp = createApiApp({
      journalStore,
      realtimeBroker,
      authGateway,
      allowlistStore,
      pushStore,
      pushGateway,
      jobQueue,
      rateLimiter,
      chatRateLimiter,
      aiChatRouter,
      ownerAuth,
      mediaVault,
      logger,
      errorTracker,
      systemHealth,
      buildSha,
      apiVersion: "8.0.0",
      resolveRemoteAddr: (ctx) => {
        const honoCtx = ctx as Context;
        if (bunGlobal) {
          return bunRemoteAddrMap.get(honoCtx.req.raw) ?? null;
        }
        try {
          const info = getConnInfo(honoCtx);
          return info.remote.address ?? null;
        } catch {
          return null;
        }
      },
    });

    const distDir = path.resolve(process.cwd(), "dist");
    const serveStaticPwa = isProduction && fs.existsSync(distDir);
    const activeHttpApp = serveStaticPwa
      ? createProductionPwaApp(apiApp, { distDir })
      : apiApp;

    if (bunGlobal && typeof bunGlobal.serve === "function") {
      const bunServer = bunGlobal.serve({
        hostname,
        port,
        idleTimeout: 255,
        fetch(request, server) {
          const remoteIp = server.requestIP?.(request)?.address ?? null;
          bunRemoteAddrMap.set(request, remoteIp);
          return activeHttpApp.fetch(request);
        },
      });

      stopHttpServer = async () => {
        await bunServer.stop(false);
      };

      const webauthnCfg = authGateway.getWebAuthnConfig();
      logger.info(
        {
          runtime: "bun",
          role: serverRole,
          listen: `http://${bunServer.hostname ?? hostname}:${bunServer.port ?? port}`,
          dbBackend: dbHandle.backend,
          storageBackend: mediaVault.storageBackend,
          queueBackend: jobQueue.backend,
          vapidSource: pushGateway.getVapidConfig().source,
          otpProvider: otpDelivery.isEmailProviderConfigured()
            ? "resend"
            : "dev-console",
          sentryEnabled: errorTracker.enabled,
          staticPwaMounted: serveStaticPwa,
          webauthnRpId: webauthnCfg.rpId,
        },
        "Tanage Layer 8 HTTP server listening",
      );
    } else {
      const nodeServer = serve(
        {
          fetch: activeHttpApp.fetch,
          hostname,
          port,
        },
        (info) => {
          const webauthnCfg = authGateway.getWebAuthnConfig();
          logger.info(
            {
              runtime: "node",
              role: serverRole,
              listen: `http://${info.address}:${info.port}`,
              dbBackend: dbHandle.backend,
              storageBackend: mediaVault.storageBackend,
              queueBackend: jobQueue.backend,
              vapidSource: pushGateway.getVapidConfig().source,
              otpProvider: otpDelivery.isEmailProviderConfigured()
                ? "resend"
                : "dev-console",
              sentryEnabled: errorTracker.enabled,
              staticPwaMounted: serveStaticPwa,
              activeSeats: allowlistStore.countActiveSeats(),
              maxSeats: allowlistStore.getMaxSeats(),
              webauthnRpId: webauthnCfg.rpId,
            },
            "Tanage Layer 8 HTTP server listening",
          );
        },
      );

      stopHttpServer = () =>
        new Promise<void>((resolve) => {
          nodeServer.close(() => resolve());
        });
    }
  } else {
    logger.info(
      {
        role: serverRole,
        dbBackend: dbHandle.backend,
        storageBackend: mediaVault.storageBackend,
        queueBackend: jobQueue.backend,
        sentryEnabled: errorTracker.enabled,
      },
      "Tanage Layer 8 Worker-Only process started",
    );
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, role: serverRole },
      "Received shutdown signal; draining HTTP, worker, telemetry, queue & database",
    );

    void (async () => {
      if (stopHttpServer) {
        await stopHttpServer().catch(() => undefined);
      }
      if (workerController) {
        await workerController.stop().catch(() => undefined);
      }
      await Promise.allSettled([
        jobQueue.close(),
        rateLimiter.close(),
        chatRateLimiter.close(),
        pushStore.close(),
        journalStore.close(),
        allowlistStore.close(),
        authGateway.close(),
      ]);
      // Flush Sentry events BEFORE closing the database handle and exiting
      await errorTracker.flush(2_000).catch(() => undefined);
      await closeDatabase().catch(() => undefined);
      process.exit(0);
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGBREAK", () => shutdown("SIGBREAK"));
}

void main().catch(async (err: unknown) => {
  logger.error({ err }, "Fatal startup error");
  errorTracker.captureException(err, {
    tags: { phase: "startup", role: serverRole },
  });
  await errorTracker.flush(2_000).catch(() => undefined);
  await closeDatabase().catch(() => undefined);
  process.exit(1);
});
