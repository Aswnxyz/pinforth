import { z } from "zod";
import { aiUserMessage } from "./ai-input.js";
import { systemPrompt } from "./ai-prompt.js";
import {
  aiOutputSchemas, defaultAiModels, groqAllowedModels, normalizeAiResult, retryAfterDelay,
} from "./ai-provider-result.js";

const endpoint = "https://api.groq.com/openai/v1/chat/completions";
const defaultModel = defaultAiModels.groq;
const qwenModel = "qwen/qwen3.8-27b";
const models = new Set(groqAllowedModels);
const completionTokens = { WRITE_UP: 3072, DUPLICATES: 2048 };
const responseLimit = 128 * 1024;

const wireSchemas = Object.fromEntries(Object.entries(aiOutputSchemas).map(([kind, schema]) => {
  const { $schema, ...wireSchema } = z.toJSONSchema(schema, {
    target: "draft-7",
    override({ jsonSchema }) {
      // Keep shape and enum constraints on the wire, and enforce all bounds locally.
      for (const key of [
        "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
      ]) {
        delete jsonSchema[key];
      }
    },
  });
  return [kind, wireSchema];
}));

async function readResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > responseLimit) return null;
      try {
        body += decoder.decode(value, { stream: !done });
        if (done) return JSON.parse(body);
      } catch {
        return null;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function createGroqAiClient({
  apiKey, model = defaultModel, effort = "low", fetch = globalThis.fetch, timeoutMs = 30_000,
} = {}) {
  const available = Boolean(apiKey && models.has(model));
  const normalize = (kind, result, safety) => normalizeAiResult("groq", kind, result, { ...safety, configuredModel: model });

  function request(kind, input) {
    return JSON.stringify({
      model,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: aiUserMessage(input) }],
      response_format: {
        type: "json_schema",
        json_schema: { name: kind.toLowerCase(), strict: true, schema: wireSchemas[kind] },
      },
      reasoning_effort: effort,
      ...(model === qwenModel ? { reasoning_format: "hidden" } : { include_reasoning: false }),
      max_completion_tokens: completionTokens[kind],
      stream: false,
    });
  }

  return {
    provider: "groq", model,
    isAvailable: () => available,
    // Estimate tokens as ceil(UTF-8 request bytes / 3), plus message framing and the full completion allowance.
    estimateTokens: (kind, input) => Math.ceil(Buffer.byteLength(request(kind, input)) / 3) + 256 + completionTokens[kind],
    async generate({ kind, input, signal, safety }) {
      if (!available) return normalize(kind, { failure: "NO_CREDENTIALS" });
      const timeout = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const response = await fetch(endpoint, {
          method: "POST", redirect: "error", signal: requestSignal,
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: request(kind, input),
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          return normalize(kind, {
            failure: response.status === 429 ? "RATE_LIMITED" : "API_ERROR",
            retryAfterMs: retryAfterDelay(response.headers.get("retry-after")),
          });
        }
        const data = await readResponse(response);
        const choice = data?.choices?.[0];
        const result = {
          model: data?.model,
          usage: {
            inputTokens: data?.usage?.prompt_tokens,
            outputTokens: data?.usage?.completion_tokens,
            cacheReadTokens: data?.usage?.prompt_tokens_details?.cached_tokens,
          },
        };
        if (choice?.message?.refusal || choice?.finish_reason === "content_filter") {
          return normalize(kind, { ...result, failure: "REFUSED" });
        }
        if (choice?.finish_reason === "stop" && typeof choice.message?.content === "string") {
          try { result.output = JSON.parse(choice.message.content); } catch { /* Validated below. */ }
        }
        return normalize(kind, result, safety);
      } catch {
        return normalize(kind, { failure: requestSignal.aborted ? "TIMEOUT" : "API_ERROR" });
      }
    },
  };
}
