import Anthropic, { APIConnectionTimeoutError } from "@anthropic-ai/sdk";
import { getCredentialsPath, loadConfig, loadCredentials } from "@anthropic-ai/sdk/core/credentials";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { aiOutputSchemas, defaultAiModels, normalizeAiResult, retryAfterDelay } from "./ai-provider-result.js";
import { systemPrompt } from "./ai-prompt.js";
import { aiUserMessage } from "./ai-input.js";

const BASE_URL = "https://api.anthropic.com";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const SDK_TIMEOUT_MS = 30_000;
const silentLogger = { error() {}, warn() {}, info() {}, debug() {} };

// The SDK normally throws when a text block is not valid JSON. Returning
// null for that block lets the caller still inspect the stop reason and usage.
function outputFormat(kind) {
  const format = betaZodOutputFormat(aiOutputSchemas[kind]);
  return {
    ...format,
    parse(content) {
      try { return format.parse(content); } catch { return null; }
    },
  };
}

async function localOAuthConfig() {
  try {
    const config = await loadConfig();
    if (config?.authentication.type !== "user_oauth") return null;
    const credentials = await loadCredentials();
    const credentialsPath = await getCredentialsPath(config);
    if (!credentials?.access_token || !credentialsPath) return null;
    const expired = credentials.expires_at && credentials.expires_at * 1000 <= Date.now();
    if (expired && (!credentials.refresh_token || !config.authentication.client_id)) return null;
    return {
      base_url: BASE_URL,
      workspace_id: config.workspace_id,
      authentication: { ...config.authentication, credentials_path: credentialsPath },
    };
  } catch {
    return null;
  }
}

// fetch can be replaced to test SDK request serialization without network use.
export function createAnthropicAiClient({ apiKey, model = defaultAiModels.anthropic, effort = "low", allowLocalProfile = false, fetch } = {}) {
  const options = {
    baseURL: BASE_URL, timeout: SDK_TIMEOUT_MS, maxRetries: 1,
    logLevel: "off", logger: silentLogger, openTelemetry: false,
    ...(fetch ? { fetch } : {}),
  };
  let keyedClient;

  return {
    provider: "anthropic", model,
    async isAvailable() {
      return Boolean(apiKey || (allowLocalProfile && await localOAuthConfig()));
    },

    async generate({ kind, input, signal, safety }) {
      const normalize = value => normalizeAiResult("anthropic", kind, value, { ...safety, configuredModel: model });
      try {
        let sdk;
        if (apiKey) {
          sdk = keyedClient ??= new Anthropic({ ...options, apiKey });
        } else if (allowLocalProfile) {
          const config = await localOAuthConfig();
          if (config) sdk = new Anthropic({ ...options, config });
        }
        if (!sdk) return normalize({ failure: "NO_CREDENTIALS" });

        const response = await sdk.beta.messages.parse({
          model,
          max_tokens: 16000,
          betas: [FALLBACK_BETA],
          fallbacks: "default",
          system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: aiUserMessage(input) }],
          output_config: { effort, format: outputFormat(kind) },
        }, { signal });
        return normalize({
          model: response.model,
          output: response.parsed_output,
          usage: {
            inputTokens: response.usage?.input_tokens,
            outputTokens: response.usage?.output_tokens,
            cacheReadTokens: response.usage?.cache_read_input_tokens,
            cacheWriteTokens: response.usage?.cache_creation_input_tokens,
          },
          failure: response.stop_reason === "refusal" ? "REFUSED"
            : response.stop_reason !== "end_turn" ? "INVALID_OUTPUT" : null,
        });
      } catch (error) {
        const timedOut = signal?.aborted || error instanceof APIConnectionTimeoutError;
        return normalize({
          failure: timedOut ? "TIMEOUT" : error?.status === 429 ? "RATE_LIMITED" : "API_ERROR",
          retryAfterMs: retryAfterDelay(error?.headers?.get?.("retry-after")),
        });
      }
    },
  };
}
