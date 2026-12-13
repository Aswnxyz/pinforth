import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { aiUserMessage } from "../src/modules/ai/ai-input.js";
import { systemPrompt } from "../src/modules/ai/ai-prompt.js";
import { aiOutputSchemas, normalizeAiResult, retryAfterDelay } from "../src/modules/ai/ai-provider-result.js";

export const geminiConfiguration = { model: "gemini-3.6-flash", effort: "low" };
const completionTokens = { WRITE_UP: 3072, DUPLICATES: 2048 };
const outputByteLimit = 128 * 1024;
const allowed = new Set(["type", "properties", "required", "additionalProperties", "items",
  "minItems", "maxItems", "enum", "minimum", "maximum"]);
const localOnly = new Set(["$schema", "minLength", "maxLength"]);
const providerErrorCodes = new Set([
  "invalid_request", "failed_precondition", "parameter_unknown", "authentication", "payment_required",
  "permission_denied", "not_found", "model_not_found", "rate_limit_exceeded", "quota_exceeded",
  "too_many_requests", "service_unavailable", "deadline_exceeded", "api_error",
]);

export function geminiWireSchema(schema) {
  const { $schema, ...wire } = z.toJSONSchema(schema, {
    override({ jsonSchema }) {
      if (jsonSchema.type === "integer" && Number.isSafeInteger(jsonSchema.exclusiveMinimum)) {
        jsonSchema.minimum = jsonSchema.exclusiveMinimum + 1;
        delete jsonSchema.exclusiveMinimum;
      }
      for (const key of Object.keys(jsonSchema)) {
        if (localOnly.has(key)) delete jsonSchema[key];
        else if (!allowed.has(key)) throw new Error("Unsupported Gemini evaluation schema keyword");
      }
    },
  });
  return wire;
}

const formats = Object.fromEntries(Object.entries(aiOutputSchemas).map(([kind, schema]) => {
  const wire = geminiWireSchema(schema);
  return [kind, { wire, validator: z.fromJSONSchema(wire) }];
}));

function request(kind, input) {
  return {
    model: geminiConfiguration.model, system_instruction: systemPrompt, input: aiUserMessage(input),
    store: false, stream: false, automatic_continuation: false,
    generation_config: { thinking_level: geminiConfiguration.effort, max_output_tokens: completionTokens[kind] },
    response_format: { type: "text", mime_type: "application/json", schema: formats[kind].wire },
  };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usageOf(value) {
  const inputTokens = tokenCount(value?.total_input_tokens);
  const visibleOutputTokens = tokenCount(value?.total_output_tokens);
  const thoughtTokens = tokenCount(value?.total_thought_tokens);
  const total = tokenCount(value?.total_tokens);
  let outputTokens = visibleOutputTokens;
  if (outputTokens !== null) outputTokens += thoughtTokens ?? 0;
  if (inputTokens !== null && total !== null && total >= inputTokens) {
    outputTokens = Math.max(outputTokens ?? 0, total - inputTokens);
  } else if (thoughtTokens === null) {
    // Without either count, the full reservation covers unknown thinking usage.
    outputTokens = null;
  }
  return { inputTokens, outputTokens, cacheReadTokens: tokenCount(value?.total_cached_tokens), visibleOutputTokens, thoughtTokens };
}

export function createGeminiEvaluationClient({
  apiKey, createSdk = defaultSdk, timeoutMs = 30_000, inspect,
} = {}) {
  // Even an accidentally supplied key cannot create a real client in tests or CI.
  const offline = process.env.NODE_ENV === "test" || process.env.VITEST || process.env.CI;
  const allowedClient = !offline || createSdk !== defaultSdk;
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  let sdk;
  let status = null;
  return {
    provider: "gemini",
    isAvailable: () => Boolean(key && allowedClient),
    estimateTokens: (kind, input) => Buffer.byteLength(JSON.stringify(request(kind, input))) + 256 + completionTokens[kind],
    rate: () => null,
    status: () => status,
    async generate({ kind, input, caseId, safety }) {
      const normalized = (kind, value) => normalizeAiResult("gemini", kind, value, safety);
      status = null;
      if (!key || !allowedClient) return normalized(kind, { failure: "NO_CREDENTIALS" });
      const signal = AbortSignal.timeout(timeoutMs);
      let abort;
      let interaction;
      try {
        sdk ??= createSdk({ apiKey: key, enterprise: false, apiVersion: "v1beta" });
        const deadline = new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        });
        interaction = await Promise.race([
          sdk.interactions.create(request(kind, input), {
            signal, timeout_ms: timeoutMs, retries: { strategy: "none" }, redirect: "error",
            server_url: "https://generativelanguage.googleapis.com",
          }),
          deadline,
        ]);
        signal.throwIfAborted();
      } catch (error) {
        const errorStatus = Number(error?.status);
        status = Number.isInteger(errorStatus) && errorStatus >= 400 && errorStatus <= 599 ? errorStatus : null;
        const payload = error?.error;
        const providerCode = payload?.error?.code ?? payload?.code;
        return {
          ...normalized(kind, {
            failure: signal.aborted || status === 408 || status === 504 ||
              ["RequestTimeoutError", "APIConnectionTimeoutError"].includes(error?.name) ? "TIMEOUT"
              : status === 429 ? "RATE_LIMITED" : "API_ERROR",
            retryAfterMs: status ? retryAfterDelay(new Headers(error?.headers).get("retry-after")) : null,
          }),
          ...(providerErrorCodes.has(providerCode) ? { providerCode } : {}),
        };
      } finally {
        if (abort) signal.removeEventListener("abort", abort);
      }
      status = 200;
      const reportedModel = interaction?.model_version ?? interaction?.model;
      const usage = usageOf(interaction?.usage);
      let output;
      let jsonValid = false;
      if (interaction?.status === "completed" && typeof interaction.output_text === "string" &&
          Buffer.byteLength(interaction.output_text) <= outputByteLimit) {
        try { output = JSON.parse(interaction.output_text); jsonValid = true; } catch { /* Normalized below. */ }
      }
      const jsonSchemaValid = jsonValid && formats[kind].validator.safeParse(output).success;
      const zod = aiOutputSchemas[kind].safeParse(output);
      if (inspect && zod.success) await inspect(caseId, zod.data);
      return {
        ...normalized(kind, {
          usage, output: jsonSchemaValid ? output : undefined,
          ...(interaction?.status === "failed" ? { failure: "API_ERROR" } : {}),
        }),
        validation: { jsonValid, jsonSchemaValid, zodValid: zod.success },
        reportedModelMismatch: typeof reportedModel === "string" && reportedModel !== geminiConfiguration.model,
        visibleOutputTokens: usage.visibleOutputTokens,
        thoughtTokens: usage.thoughtTokens,
      };
    },
  };
}

function defaultSdk(options) {
  return new GoogleGenAI(options);
}
