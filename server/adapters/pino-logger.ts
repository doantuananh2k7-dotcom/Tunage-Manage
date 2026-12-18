import { createRequire } from "node:module";
import pino from "pino";
import type { Logger as PinoInstance, LoggerOptions } from "pino";
import {
  scrubErrorObject,
  scrubSensitiveText,
  scrubSensitiveValue,
} from "../domain/sensitive-scrubber";
import type { LogContext, LoggerPort } from "../ports";
import { resolveServerBuildSha } from "./build-info";

/* ============================================================================
 * Tanage Layer 8 — Privacy-Safe Pino v10 Logger Adapter (`LoggerPort`)
 * - Multi-level `redact` removes credentials, push keys, presigned URLs, emails
 * - Custom `err` & `req` serializers run `scrubSensitiveText` over URLs/stacks
 * - Always logs errors under canonical `{ err }` key
 * - Safely activates `pino-pretty` ONLY when `NODE_ENV !== "production"` and
 *   the optional devDependency is resolvable
 * ========================================================================== */

const PINO_REDACT_PATHS: readonly string[] = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  "*.password",
  "*.*.password",
  "*.inviteCode",
  "*.*.inviteCode",
  "*.p256dh",
  "*.*.p256dh",
  "*.auth",
  "*.*.auth",
  "*.uploadUrl",
  "*.*.uploadUrl",
  "*.downloadUrl",
  "*.*.downloadUrl",
  "*.microThumbDataUrl",
  "*.*.microThumbDataUrl",
  "*.token",
  "*.*.token",
  "*.secret",
  "*.*.secret",
  "*.email",
  "*.*.email",
  "*.otp",
  "*.*.otp",
  "*.caption",
  "*.*.caption",
];

function serializeScrubbedErr(rawErr: unknown): Record<string, unknown> {
  if (rawErr instanceof Error) {
    const serialized = pino.stdSerializers.err(rawErr);
    const scrubbed = scrubErrorObject(rawErr);
    return {
      ...serialized,
      type: scrubSensitiveText(serialized.type || rawErr.name || "Error"),
      message: scrubbed.message,
      stack: scrubbed.stack,
      ...(scrubbed.cause !== undefined ? { cause: scrubbed.cause } : {}),
    };
  }
  return {
    type: typeof rawErr,
    message: scrubSensitiveText(String(rawErr)),
  };
}

function serializeScrubbedReq(rawReq: unknown): Record<string, unknown> {
  if (!rawReq || typeof rawReq !== "object") {
    return {};
  }
  const reqObj = rawReq as {
    method?: unknown;
    url?: unknown;
    remoteAddress?: unknown;
  };
  return {
    method: typeof reqObj.method === "string" ? reqObj.method : undefined,
    url:
      typeof reqObj.url === "string"
        ? scrubSensitiveText(reqObj.url)
        : undefined,
    remoteAddress:
      typeof reqObj.remoteAddress === "string"
        ? reqObj.remoteAddress
        : undefined,
  };
}

function canUsePinoPretty(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (env.NODE_ENV === "production") return false;
  if (env.PINO_PRETTY?.trim().toLowerCase() === "false") return false;
  try {
    const localRequire = createRequire(import.meta.url);
    localRequire.resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
}

function normalizeLogContext(context: LogContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (key === "err") {
      out.err =
        value instanceof Error ? value : new Error(scrubSensitiveText(String(value)));
      continue;
    }
    out[key] = scrubSensitiveValue(value);
  }
  return out;
}

function wrapPinoInstance(instance: PinoInstance): LoggerPort {
  return {
    debug(context, message) {
      instance.debug(normalizeLogContext(context), scrubSensitiveText(message));
    },
    info(context, message) {
      instance.info(normalizeLogContext(context), scrubSensitiveText(message));
    },
    warn(context, message) {
      instance.warn(normalizeLogContext(context), scrubSensitiveText(message));
    },
    error(context, message) {
      instance.error(normalizeLogContext(context), scrubSensitiveText(message));
    },
    child(bindings) {
      return wrapPinoInstance(instance.child(normalizeLogContext(bindings)));
    },
  };
}

export interface CreatePinoLoggerOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly service?: string;
  readonly serverRole?: string;
  readonly buildSha?: string;
}

export function createPinoLogger(
  options: CreatePinoLoggerOptions = {},
): LoggerPort {
  const env = options.env ?? process.env;
  const level = env.LOG_LEVEL?.trim() || (env.NODE_ENV === "production" ? "info" : "info");
  const buildSha = options.buildSha ?? resolveServerBuildSha(env);

  const pinoOptions: LoggerOptions = {
    level,
    base: {
      service: options.service ?? "tanage-server",
      ...(options.serverRole ? { role: options.serverRole } : {}),
      buildSha,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: "[REDACTED]",
    },
    serializers: {
      err: serializeScrubbedErr,
      req: serializeScrubbedReq,
    },
  };

  if (canUsePinoPretty(env)) {
    pinoOptions.transport = {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "SYS:HH:MM:ss.l",
        ignore: "pid,hostname",
      },
    };
  }

  const rootInstance = pino(pinoOptions);
  return wrapPinoInstance(rootInstance);
}
