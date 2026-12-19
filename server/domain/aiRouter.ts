import type {
  ChatImageAttachment,
  ChatProviderPingCode,
  ChatProviderPingResult,
} from "../../shared/contracts";

/* ============================================================================
 * Tanage TA-Bot — Multi-Provider Resilient AI Router (`aiRouter.ts`)
 * Pure Hexagonal Domain Module (ZERO node:* / ZERO process.* / ZERO Buffer.*).
 *
 * Key Guarantees:
 * 1. Flexible config via `AI_PROVIDERS_JSON` OR simple env vars (`GEMINI_API_KEYS`,
 *    `GEMINI_MODEL`, `OPENAI_API_KEYS`, `OPENAI_BASE_URL`, `OPENAI_MODEL`,
 *    `AI_PRIMARY_PROVIDER`).
 * 2. Random Cold-Start Key Offset + Round-Robin rotation per provider.
 * 3. Wall-Clock Deadline Budget (`WALL_CLOCK_BUDGET_MS = 25_000`,
 *    `PER_ATTEMPT_MAX_MS = 12_000`, `MAX_ATTEMPTS_PER_REQUEST = 4`,
 *    early stop when remaining < `3_000ms`).
 * 4. Vision filtering (`supportsVision: false` skipped when image attached).
 * 5. Reasoning model compatibility (Gemini 3/4 `thinkingConfig: { thinkingLevel: 'LOW' }`,
 *    `maxOutputTokens: 4096`, omit unsupported `temperature`, strip `part.thought === true`).
 * 6. Fast fallback:
 *    - 503 Overloaded / 404 -> immediately switch to `fallbackModels` (do not burn keys!)
 *    - 429 Rate Limit -> rotate key, then cross-fallback to next provider
 *    - 400 JSON mode unsupported -> retry once with JSON mode disabled
 * 7. Safe parallel `pingProviders()` (Promise.allSettled, 1 key/provider, 8s timeout)
 *    with strict error enum sanitization — NEVER leaks raw upstream body/headers/keys.
 * ========================================================================== */

export const WALL_CLOCK_BUDGET_MS = 25_000 as const;
export const PER_ATTEMPT_MAX_MS = 12_000 as const;
export const MAX_ATTEMPTS_PER_REQUEST = 4 as const;
export const MIN_REMAINING_MS_FOR_RETRY = 3_000 as const;
export const PING_TIMEOUT_MS = 8_000 as const;

export const DEFAULT_GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta" as const;
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1" as const;
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash" as const;
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini" as const;

export type AiProviderType = "gemini" | "openai";

export interface AiProviderConfig {
  readonly name: string;
  readonly type: AiProviderType;
  readonly baseUrl: string;
  readonly model: string;
  readonly fallbackModels: readonly string[];
  readonly apiKeys: readonly string[];
  readonly supportsVision: boolean;
  readonly supportsJsonMode: boolean;
}

export interface AiChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface AiCompletionRequest {
  readonly systemPrompt: string;
  readonly history: readonly AiChatMessage[];
  readonly userMessage: string;
  readonly image?: ChatImageAttachment | null;
  readonly signal?: AbortSignal;
}

export interface AiCompletionResult {
  readonly text: string;
  readonly providerUsed: string;
  readonly modelUsed: string;
  readonly latencyMs: number;
  readonly attemptsUsed: number;
}

export interface AiRouterPublicStatus {
  readonly aiConfigured: boolean;
  readonly providerCount: number;
  readonly primaryProvider: string | null;
}

export class AiRouterError extends Error {
  readonly code:
    | "AI_NOT_CONFIGURED"
    | "NO_VISION_PROVIDER"
    | "BUDGET_EXHAUSTED"
    | "UPSTREAM_FAILED";
  readonly status: 400 | 502 | 503 | 504;
  readonly attemptsUsed: number;
  readonly lastSanitizedStatus: ChatProviderPingCode;

  constructor(options: {
    readonly code:
      | "AI_NOT_CONFIGURED"
      | "NO_VISION_PROVIDER"
      | "BUDGET_EXHAUSTED"
      | "UPSTREAM_FAILED";
    readonly status: 400 | 502 | 503 | 504;
    readonly message: string;
    readonly attemptsUsed: number;
    readonly lastSanitizedStatus: ChatProviderPingCode;
  }) {
    super(options.message);
    this.name = "AiRouterError";
    this.code = options.code;
    this.status = options.status;
    this.attemptsUsed = options.attemptsUsed;
    this.lastSanitizedStatus = options.lastSanitizedStatus;
  }
}

export interface AiRouterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly providers?: readonly AiProviderConfig[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly rng?: () => number;
  readonly wallClockBudgetMs?: number;
  readonly perAttemptMaxMs?: number;
  readonly maxAttempts?: number;
  readonly minRemainingMsForRetry?: number;
  readonly pingTimeoutMs?: number;
}

/* ============================================================================
 * Env Parsing & Normalization Helpers
 * ========================================================================== */

export function splitEnvList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[,;\r\n]+/)) {
    const cleaned = token.trim();
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const candidate = (raw ?? "").trim() || fallback;
  return candidate.replace(/\/+$/, "");
}

function parseJsonProviders(rawJson: string | undefined): AiProviderConfig[] {
  if (!rawJson || !rawJson.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const results: AiProviderConfig[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      const type: AiProviderType | null =
        rec.type === "gemini" || rec.type === "openai" ? rec.type : null;
      if (!type) continue;

      const rawKeys = Array.isArray(rec.apiKeys)
        ? rec.apiKeys.filter(
            (k): k is string => typeof k === "string" && k.trim().length > 0,
          ).map((k) => k.trim())
        : typeof rec.apiKey === "string" && rec.apiKey.trim().length > 0
          ? [rec.apiKey.trim()]
          : typeof rec.apiKeys === "string"
            ? splitEnvList(rec.apiKeys)
            : [];
      if (rawKeys.length === 0) continue;

      const modelList =
        typeof rec.model === "string" ? splitEnvList(rec.model) : [];
      const explicitFallbacks = Array.isArray(rec.fallbackModels)
        ? rec.fallbackModels
            .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
            .map((m) => m.trim())
        : typeof rec.fallbackModels === "string"
          ? splitEnvList(rec.fallbackModels)
          : [];

      const primaryModel =
        modelList[0] ??
        (type === "gemini" ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENAI_MODEL);
      const fallbackModels = [
        ...modelList.slice(1),
        ...explicitFallbacks,
      ].filter((m, idx, arr) => m !== primaryModel && arr.indexOf(m) === idx);

      const name =
        typeof rec.name === "string" && rec.name.trim().length > 0
          ? rec.name.trim()
          : `${type}-${i + 1}`;

      results.push({
        name,
        type,
        baseUrl: normalizeBaseUrl(
          typeof rec.baseUrl === "string" ? rec.baseUrl : undefined,
          type === "gemini" ? DEFAULT_GEMINI_BASE_URL : DEFAULT_OPENAI_BASE_URL,
        ),
        model: primaryModel,
        fallbackModels,
        apiKeys: rawKeys,
        supportsVision:
          typeof rec.supportsVision === "boolean" ? rec.supportsVision : true,
        supportsJsonMode:
          typeof rec.supportsJsonMode === "boolean"
            ? rec.supportsJsonMode
            : true,
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function parseProvidersFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): AiProviderConfig[] {
  const providers: AiProviderConfig[] = parseJsonProviders(
    env.AI_PROVIDERS_JSON,
  );
  const existingNames = new Set(providers.map((p) => p.name.toLowerCase()));

  // Simple Gemini env configuration
  const geminiKeys = splitEnvList(env.GEMINI_API_KEYS || env.GEMINI_API_KEY);
  if (geminiKeys.length > 0 && !existingNames.has("gemini")) {
    const geminiModels = splitEnvList(env.GEMINI_MODEL);
    const primaryModel = geminiModels[0] ?? DEFAULT_GEMINI_MODEL;
    providers.push({
      name: "gemini",
      type: "gemini",
      baseUrl: normalizeBaseUrl(env.GEMINI_BASE_URL, DEFAULT_GEMINI_BASE_URL),
      model: primaryModel,
      fallbackModels: geminiModels.slice(1),
      apiKeys: geminiKeys,
      supportsVision: true,
      supportsJsonMode: true,
    });
    existingNames.add("gemini");
  }

  // Simple OpenAI-compatible env configuration (OpenAI / OpenRouter / Groq / etc.)
  const openaiKeys = splitEnvList(env.OPENAI_API_KEYS || env.OPENAI_API_KEY);
  if (openaiKeys.length > 0 && !existingNames.has("openai")) {
    const openaiModels = splitEnvList(env.OPENAI_MODEL);
    const primaryModel = openaiModels[0] ?? DEFAULT_OPENAI_MODEL;
    providers.push({
      name: "openai",
      type: "openai",
      baseUrl: normalizeBaseUrl(env.OPENAI_BASE_URL, DEFAULT_OPENAI_BASE_URL),
      model: primaryModel,
      fallbackModels: openaiModels.slice(1),
      apiKeys: openaiKeys,
      supportsVision: true,
      supportsJsonMode: true,
    });
    existingNames.add("openai");
  }

  // Reorder according to `AI_PRIMARY_PROVIDER` (matches provider `name` or `type`)
  const preferred = env.AI_PRIMARY_PROVIDER?.trim().toLowerCase();
  if (preferred && providers.length > 1) {
    const exactNameIdx = providers.findIndex(
      (p) => p.name.toLowerCase() === preferred,
    );
    const typeIdx =
      exactNameIdx !== -1
        ? exactNameIdx
        : providers.findIndex((p) => p.type.toLowerCase() === preferred);
    if (typeIdx > 0) {
      const [chosen] = providers.splice(typeIdx, 1);
      if (chosen) {
        providers.unshift(chosen);
      }
    }
  }

  return providers;
}

/* ============================================================================
 * Model Capabilities & Reasoning Model Detection
 * ========================================================================== */

export function isGeminiThinkingReasoningModel(model: string): boolean {
  const lower = model.toLowerCase();
  return (
    /(?:^|[-/])gemini-(?:3|4)(?:[.\-/]|$)/.test(lower) ||
    lower.includes("thinking")
  );
}

function isGeminiTemperatureUnsupportedModel(model: string): boolean {
  const lower = model.toLowerCase();
  return (
    /(?:^|[-/])gemini-(?:3|4)(?:[.\-/]|$)/.test(lower) ||
    lower.includes("thinking")
  );
}

function isOpenAiReasoningModel(model: string): boolean {
  const lower = model.toLowerCase();
  return (
    /(?:^|\/)(?:o1|o3|o4)(?:[-.]|$)/.test(lower) ||
    /(?:^|\/)gpt-5(?:[-.]|$)/.test(lower) ||
    lower.includes("deepseek-r1")
  );
}

function looksLikeJsonMode400(rawErrorSnippet: string): boolean {
  const lower = rawErrorSnippet.toLowerCase();
  return (
    lower.includes("response_format") ||
    lower.includes("responsemimetype") ||
    lower.includes("response_mime_type") ||
    lower.includes("json_object") ||
    lower.includes("json mode") ||
    lower.includes("json_schema") ||
    lower.includes("structured output") ||
    lower.includes("not supported") ||
    lower.includes("invalid_argument") ||
    lower.includes("unsupported")
  );
}

export function sanitizeHttpStatusToPingCode(
  status: number | null,
  isTimeout: boolean,
): ChatProviderPingCode {
  if (isTimeout) return "TIMEOUT";
  if (status === null) return "NETWORK_ERROR";
  if (status >= 200 && status < 300) return "OK";
  if (status === 401 || status === 403) return "INVALID_KEY_401";
  if (status === 429) return "RATE_LIMITED_429";
  if (status >= 500) return "UPSTREAM_5XX";
  return "NETWORK_ERROR";
}

/* ============================================================================
 * Timeout-Safe Fetch Helper (Aborts cleanly on attempt deadline OR caller abort)
 * ========================================================================== */

interface TimedFetchOutcome {
  readonly ok: boolean;
  readonly response?: Response;
  readonly timedOut: boolean;
  readonly callerAborted: boolean;
}

async function fetchWithAttemptTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<TimedFetchOutcome> {
  if (callerSignal?.aborted) {
    return { ok: false, timedOut: false, callerAborted: true };
  }

  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  const timerId = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));

  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    return { ok: true, response, timedOut: false, callerAborted: false };
  } catch {
    return { ok: false, timedOut, callerAborted };
  } finally {
    globalThis.clearTimeout(timerId);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

/* ============================================================================
 * Provider Payload Builders & Response Text Extractors
 * ========================================================================== */

function buildGeminiRequest(
  provider: AiProviderConfig,
  model: string,
  apiKey: string,
  req: AiCompletionRequest,
  useJsonMode: boolean,
): { readonly url: string; readonly init: RequestInit } {
  const url = `${provider.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents: Array<{
    readonly role: "user" | "model";
    readonly parts: Array<Record<string, unknown>>;
  }> = [];

  for (const msg of req.history) {
    contents.push({
      role: msg.role === "assistant" ? "model" : "user",
      parts: [{ text: msg.content }],
    });
  }

  const currentParts: Array<Record<string, unknown>> = [];
  if (req.userMessage.trim().length > 0) {
    currentParts.push({ text: req.userMessage });
  } else if (req.image) {
    currentParts.push({
      text: "Hãy trích xuất thông tin từ hình ảnh này thành hành động phù hợp trong Tanage.",
    });
  }
  if (req.image) {
    currentParts.push({
      inlineData: {
        mimeType: req.image.mimeType,
        data: req.image.base64Data.replace(/\s+/g, ""),
      },
    });
  }
  contents.push({
    role: "user",
    parts: currentParts,
  });

  const isReasoning = isGeminiThinkingReasoningModel(model);
  const omitTemperature = isGeminiTemperatureUnsupportedModel(model);

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: isReasoning ? 4096 : 2048,
  };
  if (!omitTemperature) {
    generationConfig.temperature = 0.25;
  }
  if (useJsonMode) {
    generationConfig.responseMimeType = "application/json";
  }
  if (isReasoning) {
    generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
  }

  const body = {
    systemInstruction: {
      parts: [{ text: req.systemPrompt }],
    },
    contents,
    generationConfig,
  };

  return {
    url,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  };
}

export function extractGeminiResponseText(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const candidates = (payload as { readonly candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const first = candidates[0] as {
    readonly content?: { readonly parts?: unknown };
  };
  const parts = first?.content?.parts;
  if (!Array.isArray(parts)) return null;

  const textChunks: string[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) continue;
    const rec = part as { readonly thought?: unknown; readonly text?: unknown };
    // STRICT: filter out reasoning thought parts before concatenating output text
    if (rec.thought === true) continue;
    if (typeof rec.text === "string" && rec.text.length > 0) {
      textChunks.push(rec.text);
    }
  }

  const joined = textChunks.join("").trim();
  return joined.length > 0 ? joined : null;
}

function buildOpenAiRequest(
  provider: AiProviderConfig,
  model: string,
  apiKey: string,
  req: AiCompletionRequest,
  useJsonMode: boolean,
): { readonly url: string; readonly init: RequestInit } {
  const url = `${provider.baseUrl}/chat/completions`;
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: req.systemPrompt },
  ];

  for (const msg of req.history) {
    messages.push({
      role: msg.role,
      content: msg.content,
    });
  }

  if (req.image) {
    const contentParts: Array<Record<string, unknown>> = [
      {
        type: "text",
        text:
          req.userMessage.trim() ||
          "Hãy trích xuất thông tin từ hình ảnh này thành hành động phù hợp trong Tanage.",
      },
      {
        type: "image_url",
        image_url: {
          url: `data:${req.image.mimeType};base64,${req.image.base64Data.replace(/\s+/g, "")}`,
        },
      },
    ];
    messages.push({
      role: "user",
      content: contentParts,
    });
  } else {
    messages.push({
      role: "user",
      content: req.userMessage,
    });
  }

  const isReasoning = isOpenAiReasoningModel(model);
  const body: Record<string, unknown> = {
    model,
    messages,
  };
  if (isReasoning) {
    body.max_completion_tokens = 4096;
  } else {
    body.temperature = 0.25;
    body.max_tokens = 2048;
  }
  if (useJsonMode) {
    body.response_format = { type: "json_object" };
  }

  return {
    url,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    },
  };
}

function extractOpenAiResponseText(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const choices = (payload as { readonly choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as {
    readonly message?: { readonly content?: unknown };
  };
  const content = first?.message?.content;
  if (typeof content === "string" && content.trim().length > 0) {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          typeof part === "object" &&
          part !== null &&
          "text" in part &&
          typeof (part as { readonly text?: unknown }).text === "string"
        ) {
          return (part as { readonly text: string }).text;
        }
        return "";
      })
      .join("")
      .trim();
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/* ============================================================================
 * MultiProviderAiRouter Class
 * ========================================================================== */

export class MultiProviderAiRouter {
  private readonly providers: readonly AiProviderConfig[];
  private readonly keyOffsets: number[];
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private readonly wallClockBudgetMs: number;
  private readonly perAttemptMaxMs: number;
  private readonly maxAttempts: number;
  private readonly minRemainingMsForRetry: number;
  private readonly pingTimeoutMs: number;

  constructor(options: AiRouterOptions = {}) {
    this.providers =
      options.providers ?? parseProvidersFromEnv(options.env ?? {});
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nowFn = options.now ?? (() => Date.now());
    const rng = options.rng ?? (() => Math.random());

    // Random Cold-Start Key Offset per provider (avoids slamming Key #0 on cold boot)
    this.keyOffsets = this.providers.map((p) => {
      if (p.apiKeys.length <= 1) return 0;
      const raw = Math.floor(rng() * p.apiKeys.length);
      return ((raw % p.apiKeys.length) + p.apiKeys.length) % p.apiKeys.length;
    });

    this.wallClockBudgetMs =
      options.wallClockBudgetMs ?? WALL_CLOCK_BUDGET_MS;
    this.perAttemptMaxMs = options.perAttemptMaxMs ?? PER_ATTEMPT_MAX_MS;
    this.maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS_PER_REQUEST;
    this.minRemainingMsForRetry =
      options.minRemainingMsForRetry ?? MIN_REMAINING_MS_FOR_RETRY;
    this.pingTimeoutMs = options.pingTimeoutMs ?? PING_TIMEOUT_MS;
  }

  getStatus(): AiRouterPublicStatus {
    return {
      aiConfigured: this.providers.length > 0,
      providerCount: this.providers.length,
      primaryProvider: this.providers[0]?.name ?? null,
    };
  }

  getConfiguredProviders(): readonly AiProviderConfig[] {
    return this.providers;
  }

  getCurrentKeyOffset(providerIndex: number): number {
    return this.keyOffsets[providerIndex] ?? 0;
  }

  private nextStartKeyIndex(providerIndex: number): number {
    const provider = this.providers[providerIndex];
    if (!provider || provider.apiKeys.length === 0) return 0;
    const current = this.keyOffsets[providerIndex] ?? 0;
    this.keyOffsets[providerIndex] = (current + 1) % provider.apiKeys.length;
    return current;
  }

  async generateCompletion(
    req: AiCompletionRequest,
  ): Promise<AiCompletionResult> {
    if (this.providers.length === 0) {
      throw new AiRouterError({
        code: "AI_NOT_CONFIGURED",
        status: 503,
        message:
          "Trợ lý AI chưa được cấu hình khóa API trên máy chủ. Bạn vẫn có thể dùng chế độ tách nhanh 0ms offline.",
        attemptsUsed: 0,
        lastSanitizedStatus: "INVALID_KEY_401",
      });
    }

    const hasImage = Boolean(req.image);
    const eligibleIndices: number[] = [];
    for (let i = 0; i < this.providers.length; i += 1) {
      const p = this.providers[i]!;
      if (hasImage && !p.supportsVision) continue;
      eligibleIndices.push(i);
    }

    if (eligibleIndices.length === 0) {
      throw new AiRouterError({
        code: "NO_VISION_PROVIDER",
        status: 400,
        message:
          "Không có nhà cung cấp AI nào được bật hỗ trợ phân tích hình ảnh (Vision).",
        attemptsUsed: 0,
        lastSanitizedStatus: "NETWORK_ERROR",
      });
    }

    const startedAt = this.nowFn();
    const deadlineMs = startedAt + this.wallClockBudgetMs;
    let attemptsUsed = 0;
    let lastSanitizedStatus: ChatProviderPingCode = "NETWORK_ERROR";
    let budgetExhausted = false;

    for (const providerIdx of eligibleIndices) {
      const provider = this.providers[providerIdx]!;
      const models = [provider.model, ...provider.fallbackModels];
      const baseKeyIdx = this.nextStartKeyIndex(providerIdx);

      let modelIdx = 0;
      let keyRotationStep = 0;
      let useJsonMode = provider.supportsJsonMode;
      let retriedWithoutJson = false;

      while (attemptsUsed < this.maxAttempts) {
        if (req.signal?.aborted) {
          throw new AiRouterError({
            code: "BUDGET_EXHAUSTED",
            status: 504,
            message: "Yêu cầu đã được hủy.",
            attemptsUsed,
            lastSanitizedStatus: "TIMEOUT",
          });
        }

        const remainingMs = deadlineMs - this.nowFn();
        if (
          remainingMs <= 0 ||
          (attemptsUsed > 0 && remainingMs < this.minRemainingMsForRetry)
        ) {
          budgetExhausted = true;
          break;
        }

        const model = models[modelIdx];
        if (!model) break;
        const apiKey =
          provider.apiKeys[(baseKeyIdx + keyRotationStep) % provider.apiKeys.length];
        if (!apiKey) break;

        attemptsUsed += 1;
        const attemptTimeoutMs = Math.min(this.perAttemptMaxMs, remainingMs);

        const built =
          provider.type === "gemini"
            ? buildGeminiRequest(provider, model, apiKey, req, useJsonMode)
            : buildOpenAiRequest(provider, model, apiKey, req, useJsonMode);

        const fetched = await fetchWithAttemptTimeout(
          this.fetchImpl,
          built.url,
          built.init,
          attemptTimeoutMs,
          req.signal,
        );

        if (fetched.callerAborted) {
          throw new AiRouterError({
            code: "BUDGET_EXHAUSTED",
            status: 504,
            message: "Yêu cầu đã được hủy bởi người dùng.",
            attemptsUsed,
            lastSanitizedStatus: "TIMEOUT",
          });
        }

        if (!fetched.ok || !fetched.response) {
          lastSanitizedStatus = fetched.timedOut ? "TIMEOUT" : "NETWORK_ERROR";
          // Move to fallback model if available, otherwise next provider
          if (modelIdx + 1 < models.length) {
            modelIdx += 1;
            useJsonMode = provider.supportsJsonMode;
            retriedWithoutJson = false;
            continue;
          }
          break;
        }

        const res = fetched.response;
        if (res.ok) {
          try {
            const jsonPayload: unknown = await res.json();
            const text =
              provider.type === "gemini"
                ? extractGeminiResponseText(jsonPayload)
                : extractOpenAiResponseText(jsonPayload);
            if (text && text.trim().length > 0) {
              return {
                text,
                providerUsed: provider.name,
                modelUsed: model,
                latencyMs: Math.max(0, this.nowFn() - startedAt),
                attemptsUsed,
              };
            }
          } catch {
            // Malformed JSON response from upstream -> treat as upstream 5xx & fallback
          }
          lastSanitizedStatus = "UPSTREAM_5XX";
          if (modelIdx + 1 < models.length) {
            modelIdx += 1;
            continue;
          }
          break;
        }

        const status = res.status;
        lastSanitizedStatus = sanitizeHttpStatusToPingCode(status, false);

        // 400 JSON Mode unsupported -> retry once with JSON mode disabled
        if (status === 400 && useJsonMode && !retriedWithoutJson) {
          let errSnippet = "";
          try {
            errSnippet = (await res.text()).slice(0, 600);
          } catch {
            errSnippet = "";
          }
          if (errSnippet.length === 0 || looksLikeJsonMode400(errSnippet)) {
            useJsonMode = false;
            retriedWithoutJson = true;
            continue;
          }
        }

        // 503 Overloaded or 404 Model Not Found -> jump IMMEDIATELY to fallbackModel
        if (status === 503 || status === 404) {
          if (modelIdx + 1 < models.length) {
            modelIdx += 1;
            useJsonMode = provider.supportsJsonMode;
            retriedWithoutJson = false;
            continue;
          }
          // No fallback model left on this provider -> switch provider
          break;
        }

        // 429 Rate Limit (or 401/403 bad key) -> rotate to next key on same provider, then cross-fallback
        if (status === 429 || status === 401 || status === 403) {
          if (keyRotationStep + 1 < provider.apiKeys.length) {
            keyRotationStep += 1;
            continue;
          }
          break;
        }

        // Other 5xx -> try fallback model if any, else move to next provider
        if (status >= 500 && modelIdx + 1 < models.length) {
          modelIdx += 1;
          useJsonMode = provider.supportsJsonMode;
          retriedWithoutJson = false;
          continue;
        }

        break;
      }

      if (budgetExhausted || attemptsUsed >= this.maxAttempts) {
        break;
      }
    }

    throw new AiRouterError({
      code: budgetExhausted ? "BUDGET_EXHAUSTED" : "UPSTREAM_FAILED",
      status: budgetExhausted || lastSanitizedStatus === "TIMEOUT" ? 504 : 502,
      message:
        lastSanitizedStatus === "RATE_LIMITED_429"
          ? "Hệ thống AI đang chạm giới hạn lưu lượng tạm thời. Bạn thử lại sau ít giây hoặc dùng chế độ tách nhanh 0ms nhé."
          : lastSanitizedStatus === "TIMEOUT" || budgetExhausted
            ? "Phản hồi AI quá thời gian chờ. Bạn thử gửi câu hỏi gọn hơn hoặc dùng chế độ tách nhanh 0ms nhé."
            : "Không thể kết nối tới nhà cung cấp AI lúc này. Bạn có thể kiểm tra kết nối hoặc dùng chế độ tách nhanh 0ms.",
      attemptsUsed,
      lastSanitizedStatus,
    });
  }

  /**
   * Parallel lightweight health probe (1 key per provider, 8s timeout).
   * STRICTLY sanitizes EVERY upstream failure into the fixed enum — NEVER returns
   * raw body, headers, or API keys.
   */
  async pingProviders(): Promise<readonly ChatProviderPingResult[]> {
    if (this.providers.length === 0) return [];

    const tasks = this.providers.map(async (provider, idx): Promise<ChatProviderPingResult> => {
      const start = this.nowFn();
      const keyIdx = this.nextStartKeyIndex(idx);
      const apiKey = provider.apiKeys[keyIdx] ?? provider.apiKeys[0]!;

      const reqPayload: AiCompletionRequest = {
        systemPrompt: "Reply with OK.",
        history: [],
        userMessage: "ping",
      };

      const built =
        provider.type === "gemini"
          ? (() => {
              const url = `${provider.baseUrl}/models/${encodeURIComponent(provider.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
              const isReasoning = isGeminiThinkingReasoningModel(provider.model);
              const generationConfig: Record<string, unknown> = {
                maxOutputTokens: isReasoning ? 64 : 16,
              };
              if (isReasoning) {
                generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
              }
              return {
                url,
                init: {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    contents: [{ role: "user", parts: [{ text: "ping" }] }],
                    generationConfig,
                  }),
                },
              };
            })()
          : (() => {
              const url = `${provider.baseUrl}/chat/completions`;
              const isReasoning = isOpenAiReasoningModel(provider.model);
              const body: Record<string, unknown> = {
                model: provider.model,
                messages: [
                  { role: "system", content: reqPayload.systemPrompt },
                  { role: "user", content: reqPayload.userMessage },
                ],
                ...(isReasoning ? { max_completion_tokens: 32 } : { max_tokens: 16 }),
              };
              return {
                url,
                init: {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                  },
                  body: JSON.stringify(body),
                },
              };
            })();

      const outcome = await fetchWithAttemptTimeout(
        this.fetchImpl,
        built.url,
        built.init,
        this.pingTimeoutMs,
      );

      const latencyMs = Math.max(0, this.nowFn() - start);
      const status: ChatProviderPingCode =
        outcome.ok && outcome.response
          ? sanitizeHttpStatusToPingCode(outcome.response.status, false)
          : sanitizeHttpStatusToPingCode(null, outcome.timedOut);

      return {
        name: provider.name,
        type: provider.type,
        model: provider.model,
        supportsVision: provider.supportsVision,
        status,
        latencyMs,
      };
    });

    const settled = await Promise.allSettled(tasks);
    return settled.map((entry, idx) => {
      if (entry.status === "fulfilled") {
        return entry.value;
      }
      const p = this.providers[idx]!;
      return {
        name: p.name,
        type: p.type,
        model: p.model,
        supportsVision: p.supportsVision,
        status: "NETWORK_ERROR" as const,
        latencyMs: 0,
      };
    });
  }
}
