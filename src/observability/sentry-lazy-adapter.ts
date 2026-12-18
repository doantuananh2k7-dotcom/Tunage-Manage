import * as Sentry from "@sentry/react";
import {
  scrubClientRoutePath,
  scrubClientSensitiveText,
} from "./url-scrubber";

export interface LazySentryInitParams {
  readonly dsn: string;
  readonly release: string;
  readonly environment: string;
}

export interface LazySentryClientHandle {
  captureException(error: unknown): void;
}

/**
 * Isolated lazy chunk entry for `@sentry/react` v11.
 * Dynamically imported ONLY when `VITE_SENTRY_DSN` is non-empty and browser is idle,
 * keeping initial load and Service Worker precache 100% free of Sentry SDK bytes.
 */
export function initLazySentryClient(
  params: LazySentryInitParams,
): LazySentryClientHandle {
  Sentry.init({
    dsn: params.dsn,
    release: params.release,
    environment: params.environment,
    // Sentry v11 Zero-PII dataCollection (disables cookies, headers, bodies, query, userInfo)
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: 0.05,
    beforeSend(event) {
      if (event.user) {
        event.user = event.user.id ? { id: String(event.user.id) } : undefined;
      }
      if (event.request) {
        delete event.request.cookies;
        delete event.request.headers;
        delete event.request.data;
        if (typeof event.request.url === "string") {
          event.request.url = scrubClientRoutePath(event.request.url);
        }
        if (typeof event.request.query_string === "string") {
          event.request.query_string = "";
        }
      }
      if (typeof event.message === "string") {
        event.message = scrubClientSensitiveText(event.message);
      }
      if (event.exception?.values) {
        for (const ex of event.exception.values) {
          if (typeof ex.value === "string") {
            ex.value = scrubClientSensitiveText(ex.value);
          }
        }
      }
      return event;
    },
    beforeBreadcrumb(breadcrumb) {
      if (typeof breadcrumb.message === "string") {
        breadcrumb.message = scrubClientSensitiveText(breadcrumb.message);
      }
      if (breadcrumb.data) {
        for (const [key, val] of Object.entries(breadcrumb.data)) {
          if (typeof val === "string") {
            breadcrumb.data[key] = scrubClientSensitiveText(val);
          }
        }
      }
      return breadcrumb;
    },
  });

  return {
    captureException(error: unknown) {
      Sentry.captureException(error);
    },
  };
}
