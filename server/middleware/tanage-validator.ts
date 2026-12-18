import { zValidator } from "@hono/zod-validator";
import type {
  Env,
  MiddlewareHandler,
  TypedResponse,
  ValidationTargets,
} from "hono";
import type { InferInput } from "hono/validator";
import type { z } from "zod";
import type { ApiErrorEnvelope } from "../../shared/contracts";
import type { TanageAppEnv } from "../ports";

type TanageValidationInput<
  Target extends keyof ValidationTargets,
  TSchema extends z.ZodType,
> = {
  in: undefined extends z.input<TSchema>
    ? {
        [K in Target]?: [z.input<TSchema>] extends [ValidationTargets[K]]
          ? z.input<TSchema>
          : InferInput<z.input<TSchema>, K>;
      }
    : {
        [K in Target]: [z.input<TSchema>] extends [ValidationTargets[K]]
          ? z.input<TSchema>
          : InferInput<z.input<TSchema>, K>;
      };
  out: { [K in Target]: z.output<TSchema> };
};

export type TanageValidationErrorResponse = Response &
  TypedResponse<ApiErrorEnvelope, 422, "json">;

/**
 * Generic-preserving wrapper around `@hono/zod-validator` (Hono RPC Rule 3).
 * Preserves full input/output validation inference AND exact 422 `ApiErrorEnvelope`
 * typing across `hc<TanageApiApp>` without relying on unexported internal types.
 */
export function tanageValidator<
  Target extends keyof ValidationTargets,
  TSchema extends z.ZodType,
  E extends Env = TanageAppEnv,
  P extends string = string,
>(
  target: Target,
  schema: TSchema,
): MiddlewareHandler<
  E,
  P,
  TanageValidationInput<Target, TSchema>,
  TanageValidationErrorResponse
> {
  const middleware = zValidator(target, schema, (result, c) => {
    if (!result.success) {
      const existingRequestId = c.get("requestId" as never) as
        | string
        | undefined;
      const requestId =
        typeof existingRequestId === "string" && existingRequestId.length > 0
          ? existingRequestId
          : globalThis.crypto.randomUUID();

      const issues = result.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      }));

      const envelope: ApiErrorEnvelope = {
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message:
            issues[0]?.message ??
            "Dữ liệu không đạt kiểm duyệt hợp đồng Tanage.",
          requestId,
          issues,
        },
      };

      return c.json(envelope, 422);
    }
    return undefined;
  });

  return middleware as unknown as MiddlewareHandler<
    E,
    P,
    TanageValidationInput<Target, TSchema>,
    TanageValidationErrorResponse
  >;
}
