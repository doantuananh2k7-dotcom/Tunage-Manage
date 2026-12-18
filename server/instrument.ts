import fs from "node:fs";
import path from "node:path";
import * as Sentry from "@sentry/node";
import { resolveServerBuildSha } from "./adapters/build-info";
import { scrubSensitiveText } from "./domain/sensitive-scrubber";

/* ============================================================================
 * Tanage Layer 8 — Top-of-Process ESM Instrumentation (`server/instrument.ts`)
 * MUST be imported as the VERY FIRST line of `server/index.ts` before any HTTP
 * or database imports so ESM hoisting never defeats `@sentry/node` v11 hooks.
 * Strictly zero-PII: `sendDefaultPii: false` + full URL/token/email scrubbing.
 * ========================================================================== */

let envLoaded = false;
let sentryInitialized = false;

export function loadOptionalServerEnvFiles(): void {
  if (envLoaded) return;
  envLoaded = true;

  const loadEnv = (
    process as NodeJS.Process & { loadEnvFile?: (filePath?: string) => void }
  ).loadEnvFile;
  if (typeof loadEnv !== "function") return;

  // Load `.env.production` (prod only), `.env.local`, then `.env`
  // (existing process.env values injected by Docker/host are never overwritten)
  const envFiles =
    process.env.NODE_ENV === "production"
      ? [".env.production", ".env.local", ".env"]
      : [".env.local", ".env"];

  for (const filename of envFiles) {
    const fullPath = path.resolve(process.cwd(), filename);
    if (fs.existsSync(fullPath)) {
      try {
        loadEnv(fullPath);
      } catch {
        // Non-fatal; startup logger will still proceed with existing process.env
      }
    }
  }
}

function parseSampleRate(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return fallback;
  }
  return parsed;
}

export function initServerSentry(): boolean {
  loadOptionalServerEnvFiles();

  if (sentryInitialized) return true;
  const dsn = process.env.SENTRY_DSN?.trim() || "";
  if (dsn.length === 0) {
    return false;
  }

  const buildSha = resolveServerBuildSha(process.env);
  const environment =
    process.env.SENTRY_ENVIRONMENT?.trim() ||
    process.env.NODE_ENV ||
    "development";

  Sentry.init({
    dsn,
    release: `tanage@${buildSha}`,
    environment,
    // Sentry v11 Zero-PII dataCollection (replaces legacy sendDefaultPii: false)
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: parseSampleRate(
      process.env.SENTRY_TRACES_SAMPLE_RATE,
      0.05,
    ),
    beforeSend(event) {
      if (event.user) {
        event.user = event.user.id ? { id: String(event.user.id) } : undefined;
      }

      if (event.request) {
        delete event.request.cookies;
        delete event.request.data;
        if (event.request.headers) {
          const cleanHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(event.request.headers)) {
            const lower = k.toLowerCase();
            if (
              lower === "authorization" ||
              lower === "cookie" ||
              lower === "set-cookie" ||
              lower === "x-api-key"
            ) {
              continue;
            }
            cleanHeaders[k] = scrubSensitiveText(String(v));
          }
          event.request.headers = cleanHeaders;
        }
        if (typeof event.request.url === "string") {
          event.request.url = scrubSensitiveText(event.request.url);
        }
        if (typeof event.request.query_string === "string") {
          event.request.query_string = scrubSensitiveText(
            event.request.query_string,
          );
        }
      }

      if (typeof event.message === "string") {
        event.message = scrubSensitiveText(event.message);
      }

      if (event.exception?.values) {
        for (const ex of event.exception.values) {
          if (typeof ex.value === "string") {
            ex.value = scrubSensitiveText(ex.value);
          }
        }
      }

      if (event.breadcrumbs) {
        for (const crumb of event.breadcrumbs) {
          if (typeof crumb.message === "string") {
            crumb.message = scrubSensitiveText(crumb.message);
          }
          if (crumb.data) {
            for (const [k, v] of Object.entries(crumb.data)) {
              if (typeof v === "string") {
                crumb.data[k] = scrubSensitiveText(v);
              }
            }
          }
        }
      }

      return event;
    },
    beforeBreadcrumb(breadcrumb) {
      if (typeof breadcrumb.message === "string") {
        breadcrumb.message = scrubSensitiveText(breadcrumb.message);
      }
      if (breadcrumb.data) {
        for (const [k, v] of Object.entries(breadcrumb.data)) {
          if (typeof v === "string") {
            breadcrumb.data[k] = scrubSensitiveText(v);
          }
        }
      }
      return breadcrumb;
    },
  });

  sentryInitialized = true;
  return true;
}

export function isServerSentryInitialized(): boolean {
  return sentryInitialized;
}

// Execute immediately on module load (before HTTP/DB modules initialize)
initServerSentry();
