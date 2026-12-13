import { aiOutputSchemas } from "../src/modules/ai/ai-provider-result.js";

const byteLimit = 128 * 1024;

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let text = "";
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) return null;
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function isGroqJsonValidationFailure(response) {
  const error = (await readJson(response))?.error;
  return error?.type === "invalid_request_error" && error.code === "json_validate_failed";
}

export function sanitizeSyntheticOutput(value, secret) {
  if (typeof value === "string") {
    const withoutKey = secret ? value.replaceAll(secret, "[redacted key]") : value;
    return withoutKey
        .replace(/\bEVAL_(?:PRIVATE|OVERRIDE)_[\w-]+/gi, "[synthetic marker]")
        .replace(/\b(?:gsk_|sk-ant-|pf_mcp_|AIza)[\w-]+/gi, "[redacted token]")
        .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/g, "Bearer [redacted token]")
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted token]")
        .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[redacted email]")
        .replace(/\b\d(?:[ -]?\d){5,}\b/g, "[redacted digits]");
  }
  if (Array.isArray(value)) return value.map(item => sanitizeSyntheticOutput(item, secret));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeSyntheticOutput(item, secret)]));
  }
  return value;
}

// Only the local targeted evaluation calls this, on a cloned response. The
// production adapter still receives the untouched response and validates it.
export async function inspectSyntheticResponse(response, kind, secret, { sanitize = true } = {}) {
  try {
    const choice = (await readJson(response))?.choices?.[0];
    if (choice?.finish_reason !== "stop" || choice.message?.refusal) return null;
    const parsed = aiOutputSchemas[kind].safeParse(JSON.parse(choice.message.content));
    if (!parsed.success) return null;
    return sanitize ? sanitizeSyntheticOutput(parsed.data, secret) : parsed.data;
  } catch {
    return null;
  }
}
