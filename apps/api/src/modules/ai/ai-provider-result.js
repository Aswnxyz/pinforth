import { duplicatesOutputSchema, writeUpOutputSchema } from "@pinforth/shared";
import { analyzeAiOutputSafety } from "./ai-output-safety.js";
import { authenticationActionsSchema, resolveAuthenticationActions, suppressCredentialInstructions } from "./ai-authentication-actions.js";
import { hasAiSecretPattern } from "./ai-secrets.js";

export const aiOutputSchemas = { WRITE_UP: writeUpOutputSchema, DUPLICATES: duplicatesOutputSchema };
export const AI_SAFETY_POLICY_VERSION = 1;
export const defaultAiModels = Object.freeze({
  groq: "openai/gpt-oss-120b", anthropic: "claude-opus-5-5", gemini: "gemini-3.6-flash",
});
export const groqAllowedModels = Object.freeze([
  defaultAiModels.groq, "openai/gpt-oss-20b", "qwen/qwen3.8-27b",
]);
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

export function validateAiOutput(kind, value, {
  matchesInputSecret, environment, verifiedActions, deferCredentialSuppression = false,
} = {}) {
  if (!value || typeof value !== "object" || !safeJsonText(value)) return { output: null, safetyViolation: false };
  const { authenticationActions, ...fields } = value;
  const parsed = aiOutputSchemas[kind].safeParse(authenticationActions === undefined ? value : fields);
  const actions = authenticationActionsSchema.safeParse(authenticationActions === undefined ? [] : authenticationActions);
  if (!parsed.success || !actions.success || (kind !== "WRITE_UP" && actions.data.length)) {
    return { output: null, safetyViolation: false };
  }
  const { findings, unverifiedFields } = analyzeAiOutputSafety(parsed.data);
  if (findings.length || hasAiSecretPattern(parsed.data) || matchesInputSecret?.(parsed.data)) {
    return { output: null, safetyViolation: true };
  }
  if (deferCredentialSuppression) {
    // The production runner checks the complete candidate again with the
    // reservation's server-owned environment before it can persist anything.
    const output = actions.data.length ? { ...parsed.data, authenticationActions: actions.data } : parsed.data;
    return { output, safetyViolation: false };
  }
  const output = suppressCredentialInstructions(kind, parsed.data, unverifiedFields);
  if (!output) return { output: null, safetyViolation: true };
  const instructions = resolveAuthenticationActions(actions.data, environment, verifiedActions);
  if (instructions.length) {
    const schema = aiOutputSchemas[kind].shape.reproSteps;
    const steps = schema.safeParse([...output.reproSteps, ...instructions]);
    if (steps.success) output.reproSteps = steps.data;
  }
  return { output, safetyViolation: false };
}

function respondingModel(value) {
  if (typeof value?.model !== "string") return null;
  const model = value.model.trim();
  if (!model || model.length > 255 || /[\u0000-\u001f\u007f]/.test(model) || !model.isWellFormed()) return null;
  return model;
}

export function normalizeAiResult(provider, kind, value, options = {}) {
  const model = respondingModel(value) ?? options.configuredModel ?? defaultAiModels[provider] ?? null;
  const usage = Object.fromEntries(usageFields.map(field => {
    const tokens = value?.usage?.[field];
    return [field, Number.isInteger(tokens) && tokens >= 0 && tokens <= 2147483647 ? tokens : null];
  }));
  const retryAfterMs = Number.isSafeInteger(value?.retryAfterMs) && value.retryAfterMs >= 0
    ? value.retryAfterMs : null;
  const result = { provider, model, usage, retryAfterMs, output: null, failure: null };
  if (value?.failure) return {
    ...result,
    failure: failures.has(value.failure) ? value.failure : "API_ERROR",
    ...(value.failure === "INVALID_OUTPUT" && value.safetyViolation === true ? { safetyViolation: true } : {}),
  };
  if (!model || usage.inputTokens === null || usage.outputTokens === null) {
    return { ...result, failure: "INVALID_OUTPUT" };
  }
  const { output, safetyViolation } = validateAiOutput(kind, value?.output, options);
  if (!output) return { ...result, failure: "INVALID_OUTPUT", ...(safetyViolation ? { safetyViolation } : {}) };
  return { ...result, output };
}

export function retryAfterDelay(header) {
  if (!header?.trim()) return null;
  const delay = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.ceil(Math.max(0, Math.min(delay, 365 * 86_400_000))) : null;
}
