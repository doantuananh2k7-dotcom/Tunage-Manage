import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AiRouterError,
  MultiProviderAiRouter,
  WALL_CLOCK_BUDGET_MS,
  parseProvidersFromEnv,
} from "../server/domain/aiRouter";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("1. MultiProviderAiRouter: Primary Priority, Cold-Start Rotation, 429/503/404/400 Fallback, Vision Filter, Reasoning & 25s Budget", () => {
  it("prioritizes AI_PRIMARY_PROVIDER and uses random cold-start key offset + round-robin rotation", async () => {
    const calledKeys: string[] = [];
    const calledUrls: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calledUrls.push(url);
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth) {
        calledKeys.push(auth.replace(/^Bearer\s+/i, ""));
      }
      return jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: "OK",
                mood: "idle",
                proposedActions: [],
                followUpChips: [],
              }),
            },
          },
        ],
      });
    }) as typeof fetch;

    const router = new MultiProviderAiRouter({
      env: {
        AI_PRIMARY_PROVIDER: "openai",
        GEMINI_API_KEYS: "gem-k0,gem-k1",
        OPENAI_API_KEYS: "oa-k0,oa-k1,oa-k2",
        OPENAI_MODEL: "gpt-4o-mini",
      },
      // rng = 0.7 -> floor(0.7 * 3) = 2 (starts at oa-k2 instead of oa-k0!)
      rng: () => 0.7,
      fetchImpl: mockFetch,
    });

    assert.equal(router.getStatus().primaryProvider, "openai");
    assert.equal(router.getStatus().providerCount, 2);

    await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "hi 1",
    });
    await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "hi 2",
    });
    await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "hi 3",
    });

    assert.deepEqual(calledKeys, ["oa-k2", "oa-k0", "oa-k1"]);
    assert.ok(calledUrls.every((u) => u.includes("/chat/completions")));
  });

  it("rotates keys on 429 Rate Limit and then cross-fallbacks to backup provider", async () => {
    const calls: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("generativelanguage")) {
        const keyParam = new URL(url).searchParams.get("key") ?? "";
        calls.push(`gemini:${keyParam}`);
        return jsonResponse({ error: { message: "quota exceeded" } }, 429);
      }
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      calls.push(`openai:${auth.replace("Bearer ", "")}`);
      return jsonResponse({
        choices: [{ message: { content: '{"reply":"Backup OK","mood":"happy","proposedActions":[],"followUpChips":[]}' } }],
      });
    }) as typeof fetch;

    const router = new MultiProviderAiRouter({
      env: {
        AI_PRIMARY_PROVIDER: "gemini",
        GEMINI_API_KEYS: "gem-0,gem-1",
        GEMINI_MODEL: "gemini-2.5-flash",
        OPENAI_API_KEYS: "oa-backup-0",
        OPENAI_MODEL: "gpt-4o-mini",
      },
      rng: () => 0,
      fetchImpl: mockFetch,
    });

    const result = await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "test 429",
    });

    assert.deepEqual(calls, [
      "gemini:gem-0",
      "gemini:gem-1",
      "openai:oa-backup-0",
    ]);
    assert.equal(result.providerUsed, "openai");
    assert.equal(result.attemptsUsed, 3);
  });

  it("jumps immediately to fallbackModels on 503 Overloaded or 404 without wasting keys on the overloaded model", async () => {
    const attemptedModels: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const modelMatch = /\/models\/([^:]+):generateContent/.exec(url);
      const model = decodeURIComponent(modelMatch?.[1] ?? "");
      attemptedModels.push(model);

      if (model === "gemini-3-flash") {
        return jsonResponse({ error: { message: "overloaded" } }, 503);
      }
      if (model === "gemini-2.5-pro") {
        return jsonResponse({ error: { message: "not found" } }, 404);
      }
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '{"reply":"Fallback model worked","mood":"happy","proposedActions":[],"followUpChips":[]}',
                },
              ],
            },
          },
        ],
      });
    }) as typeof fetch;

    const router = new MultiProviderAiRouter({
      env: {
        GEMINI_API_KEYS: "gem-0,gem-1,gem-2",
        GEMINI_MODEL: "gemini-3-flash,gemini-2.5-pro,gemini-2.0-flash",
      },
      rng: () => 0,
      fetchImpl: mockFetch,
    });

    const res = await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "test 503/404",
    });

    // Must jump straight to next fallback model on 503 and 404, NOT retry gem-1/gem-2 on gemini-3-flash!
    assert.deepEqual(attemptedModels, [
      "gemini-3-flash",
      "gemini-2.5-pro",
      "gemini-2.0-flash",
    ]);
    assert.equal(res.modelUsed, "gemini-2.0-flash");
    assert.equal(res.attemptsUsed, 3);
  });

  it("skips providers marked supportsVision: false when request includes an image", async () => {
    const calledProviders: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calledProviders.push(url);
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '{"reply":"Vision OK","mood":"happy","proposedActions":[],"followUpChips":[]}',
                },
              ],
            },
          },
        ],
      });
    }) as typeof fetch;

    const providers = parseProvidersFromEnv({
      AI_PROVIDERS_JSON: JSON.stringify([
        {
          name: "text-only-groq",
          type: "openai",
          baseUrl: "https://api.groq.com/openai/v1",
          model: "llama-3.3-70b",
          apiKeys: ["groq-key"],
          supportsVision: false,
          supportsJsonMode: true,
        },
        {
          name: "vision-gemini",
          type: "gemini",
          model: "gemini-2.5-flash",
          apiKeys: ["gem-vision-key"],
          supportsVision: true,
          supportsJsonMode: true,
        },
      ]),
    });

    const router = new MultiProviderAiRouter({
      providers,
      rng: () => 0,
      fetchImpl: mockFetch,
    });

    const res = await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "Đọc hóa đơn này",
      image: {
        mimeType: "image/jpeg",
        base64Data: "AAAA1111BBBB2222CCCC3333",
      },
    });

    assert.equal(calledProviders.length, 1);
    assert.ok(calledProviders[0]!.includes("generativelanguage"));
    assert.equal(res.providerUsed, "vision-gemini");
  });

  it("retries once with JSON mode disabled on 400 response_format error", async () => {
    const bodies: Array<Record<string, unknown>> = [];

    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      bodies.push(parsed);
      if (parsed.response_format) {
        return jsonResponse(
          { error: { message: "response_format json_object is not supported" } },
          400,
        );
      }
      return jsonResponse({
        choices: [
          {
            message: {
              content:
                '{"reply":"No JSON mode retry OK","mood":"idle","proposedActions":[],"followUpChips":[]}',
            },
          },
        ],
      });
    }) as typeof fetch;

    const router = new MultiProviderAiRouter({
      env: {
        OPENAI_API_KEYS: "oa-key",
        OPENAI_MODEL: "custom-model",
      },
      fetchImpl: mockFetch,
    });

    const res = await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "hello",
    });

    assert.equal(bodies.length, 2);
    assert.ok(bodies[0]?.response_format !== undefined);
    assert.equal(bodies[1]?.response_format, undefined);
    assert.equal(res.attemptsUsed, 2);
  });

  it("configures Gemini 3/4 reasoning models with thinkingConfig LOW, maxOutputTokens 4096, no temperature, and strips thought parts", async () => {
    let capturedBody: Record<string, unknown> | null = null;

    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "internal hidden chain of thought..." },
                {
                  text: '{"reply":"Clean answer","mood":"happy","proposedActions":[],"followUpChips":[]}',
                },
              ],
            },
          },
        ],
      });
    }) as typeof fetch;

    const router = new MultiProviderAiRouter({
      env: {
        GEMINI_API_KEYS: "gem-reasoning",
        GEMINI_MODEL: "gemini-3-flash-preview",
      },
      fetchImpl: mockFetch,
    });

    const res = await router.generateCompletion({
      systemPrompt: "sys",
      history: [],
      userMessage: "phân tích lịch",
    });

    assert.ok(capturedBody);
    const genCfg = (
      capturedBody as { readonly generationConfig: Record<string, unknown> }
    ).generationConfig;
    assert.deepEqual(genCfg.thinkingConfig, { thinkingLevel: "LOW" });
    assert.ok(
      typeof genCfg.maxOutputTokens === "number" &&
        genCfg.maxOutputTokens >= 4096,
    );
    assert.equal(genCfg.temperature, undefined);
    assert.ok(!res.text.includes("internal hidden chain of thought"));
    assert.ok(res.text.includes("Clean answer"));
  });

  it("enforces WALL_CLOCK_BUDGET_MS (25s) and stops retrying when remaining budget < 3,000ms", async () => {
    let fakeNow = 1_000_000;
    let attempts = 0;

    const mockFetch = (async () => {
      attempts += 1;
      // Simulate attempt 1 consuming 23_000ms -> only 2_000ms (< 3_000ms) left of 25_000ms budget!
      fakeNow += 23_000;
      return jsonResponse({ error: "rate limited" }, 429);
    }) as typeof fetch;

    const router = new MultiProviderAiRouter({
      env: {
        GEMINI_API_KEYS: "k0,k1,k2",
        OPENAI_API_KEYS: "oa-0",
      },
      now: () => fakeNow,
      wallClockBudgetMs: WALL_CLOCK_BUDGET_MS,
      fetchImpl: mockFetch,
    });

    await assert.rejects(
      () =>
        router.generateCompletion({
          systemPrompt: "sys",
          history: [],
          userMessage: "slow upstream",
        }),
      (err: unknown) => {
        assert.ok(err instanceof AiRouterError);
        assert.equal(err.code, "BUDGET_EXHAUSTED");
        assert.equal(err.status, 504);
        return true;
      },
    );

    assert.equal(attempts, 1, "Must stop immediately when < 3,000ms left in 25s budget");
  });
});
