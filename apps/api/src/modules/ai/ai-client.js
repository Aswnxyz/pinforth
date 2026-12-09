import { env } from "../../config/env.js";
import { createAnthropicAiClient } from "./anthropic-ai-client.js";
import { createGroqAiClient } from "./groq-ai-client.js";

export { createAnthropicAiClient, createGroqAiClient };
export { AiClientFailure } from "./ai-provider-result.js";

export function createAiClient(config = env, fetch) {
  const options = { model: config.AI_MODEL || undefined, effort: config.AI_REASONING_EFFORT, fetch };
  if (config.AI_PROVIDER === "anthropic") {
    return createAnthropicAiClient({
      ...options, apiKey: config.ANTHROPIC_API_KEY, allowLocalProfile: config.NODE_ENV === "development",
    });
  }
  return createGroqAiClient({ ...options, apiKey: config.GROQ_API_KEY });
}

export const aiClient = createAiClient();
