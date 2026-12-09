import { duplicatesOutputSchema, writeUpOutputSchema } from "@pinforth/shared";

export const aiOutputSchemas = { WRITE_UP: writeUpOutputSchema, DUPLICATES: duplicatesOutputSchema };
const usageFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
const failures = new Set(["NO_CREDENTIALS", "RATE_LIMITED", "REFUSED", "TIMEOUT", "INVALID_OUTPUT", "API_ERROR"]);

export class AiClientFailure extends Error {
  constructor(reason) {
    super("AI provider request failed");
    this.reason = reason;
  }
}

function safeJsonText(value) {
  if (typeof value === "string") return value.isWellFormed() && !value.includes("\0");
  return !value || typeof value !== "object" || Object.values(value).every(safeJsonText);
}

export function normalizeAiResult(provider, kind, value) {
  const model = typeof value?.model === "string" && /^[A-Za-z0-9_./:-]{1,255}$/.test(value.model)
    ? value.model : null;
  const usage = Object.fromEntries(usageFields.map(field => {
    const tokens = value?.usage?.[field];
    return [field, Number.isInteger(tokens) && tokens >= 0 && tokens <= 2147483647 ? tokens : null];
  }));
  const retryAfterMs = Number.isSafeInteger(value?.retryAfterMs) && value.retryAfterMs >= 0
    ? value.retryAfterMs : null;
  const result = { provider, model, usage, retryAfterMs, output: null, failure: null };
  if (value?.failure) return { ...result, failure: failures.has(value.failure) ? value.failure : "API_ERROR" };
  const output = aiOutputSchemas[kind].safeParse(value?.output);
  if (!model || usage.inputTokens === null || usage.outputTokens === null ||
      !output.success || !safeJsonText(output.data)) {
    return { ...result, failure: "INVALID_OUTPUT" };
  }
  return { ...result, output: output.data };
}

export function retryAfterDelay(header) {
  if (!header?.trim()) return null;
  const delay = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.ceil(Math.max(0, Math.min(delay, 365 * 86_400_000))) : null;
}
