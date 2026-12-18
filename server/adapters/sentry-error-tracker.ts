import * as Sentry from "@sentry/node";
import {
  scrubSensitiveText,
  scrubSensitiveValue,
  scrubUrlPath,
} from "../domain/sensitive-scrubber";
import { isServerSentryInitialized } from "../instrument";
import { createNoopErrorTracker } from "../ports";
import type { ErrorCaptureContext, ErrorTrackerPort } from "../ports";

/* ============================================================================
 * Tanage Layer 8 — Privacy-Safe Sentry v11 Error Tracker Adapter
 * Implements `ErrorTrackerPort`. Falls back to `createNoopErrorTracker()` when
 * `SENTRY_DSN` is unset (zero overhead, zero outbound network traffic).
 * ========================================================================== */

function applyScopeContext(
  scope: Sentry.Scope,
  context?: ErrorCaptureContext,
): void {
  if (!context) return;

  if (context.userId) {
    // Strictly anonymous ID only — NEVER email, username, or IP address
    scope.setUser({ id: context.userId });
  }
  if (context.requestId) {
    scope.setTag("requestId", context.requestId);
  }
  if (context.method) {
    scope.setTag("http.method", context.method);
  }
  if (context.routePath) {
    scope.setTag("http.route", scrubUrlPath(context.routePath));
  }
  if (typeof context.statusCode === "number") {
    scope.setTag("http.status_code", String(context.statusCode));
  }
  if (context.tags) {
    for (const [key, value] of Object.entries(context.tags)) {
      scope.setTag(key, scrubSensitiveText(value));
    }
  }
  if (context.extra) {
    const scrubbedExtra = scrubSensitiveValue(context.extra);
    if (scrubbedExtra && typeof scrubbedExtra === "object") {
      for (const [key, value] of Object.entries(
        scrubbedExtra as Record<string, unknown>,
      )) {
        scope.setExtra(key, value);
      }
    }
  }
}

export class SentryErrorTrackerAdapter implements ErrorTrackerPort {
  readonly enabled = true;

  captureException(error: unknown, context?: ErrorCaptureContext): void {
    const safeError =
      error instanceof Error
        ? Object.assign(new Error(scrubSensitiveText(error.message)), {
            name: scrubSensitiveText(error.name || "Error"),
            stack: error.stack ? scrubSensitiveText(error.stack) : undefined,
          })
        : new Error(scrubSensitiveText(String(error)));

    Sentry.withScope((scope) => {
      applyScopeContext(scope, context);
      Sentry.captureException(safeError);
    });
  }

  captureMessage(
    message: string,
    level: "info" | "warning" | "error" = "error",
    context?: ErrorCaptureContext,
  ): void {
    Sentry.withScope((scope) => {
      scope.setLevel(level);
      applyScopeContext(scope, context);
      Sentry.captureMessage(scrubSensitiveText(message), level);
    });
  }

  async flush(timeoutMs = 2_000): Promise<boolean> {
    try {
      return await Sentry.flush(timeoutMs);
    } catch {
      return false;
    }
  }
}

export function createErrorTrackerFromEnv(): ErrorTrackerPort {
  if (!isServerSentryInitialized()) {
    return createNoopErrorTracker();
  }
  return new SentryErrorTrackerAdapter();
}
