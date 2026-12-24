import { afterEach, expect, it, vi } from "vitest";

// Keep workstation .env values from filling the deliberately missing variable.
vi.mock("dotenv", () => ({ config: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

it("refuses startup with AI enabled and NODE_ENV missing", async () => {
  vi.stubEnv("NODE_ENV", undefined);
  vi.stubEnv("AI_GENERATION_ENABLED", "true");
  await expect(import("../src/config/env.js")).rejects.toThrow("NODE_ENV must be explicitly set when AI_GENERATION_ENABLED=true");
});

it("keeps the gate closed when NODE_ENV defaults to development", async () => {
  vi.stubEnv("NODE_ENV", undefined);
  vi.stubEnv("AI_GENERATION_ENABLED", "false");
  const { env, isAiGenerationEnabled } = await import("../src/config/env.js");
  expect(env.NODE_ENV).toBe("development");
  expect(env.NODE_ENV_EXPLICIT).toBe(false);
  env.AI_GENERATION_ENABLED = true;
  expect(isAiGenerationEnabled()).toBe(false);
});

it("refuses startup for an unknown Groq model", async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_GENERATION_ENABLED", "false");
  vi.stubEnv("AI_PROVIDER", "groq");
  vi.stubEnv("AI_MODEL", "unknown/model-x");
  await expect(import("../src/config/env.js")).rejects.toThrow(/AI_MODEL must be one of/);
});

it.each(["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"])("allows the Groq model %s", async AI_MODEL => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_GENERATION_ENABLED", "false");
  vi.stubEnv("AI_PROVIDER", "groq");
  vi.stubEnv("AI_MODEL", AI_MODEL);
  const { env } = await import("../src/config/env.js");
  expect(env.AI_MODEL).toBe(AI_MODEL);
});

it("allows any Anthropic model override", async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_GENERATION_ENABLED", "false");
  vi.stubEnv("AI_PROVIDER", "anthropic");
  vi.stubEnv("AI_MODEL", "claude-opus-5-5");
  const { env } = await import("../src/config/env.js");
  expect(env.AI_MODEL).toBe("claude-opus-5-5");
});

it.each(["development", "test"])("preserves explicit %s opt-in", async NODE_ENV => {
  vi.stubEnv("NODE_ENV", NODE_ENV);
  vi.stubEnv("AI_GENERATION_ENABLED", "true");
  const { env, isAiGenerationEnabled } = await import("../src/config/env.js");
  expect(env.NODE_ENV_EXPLICIT).toBe(true);
  expect(isAiGenerationEnabled()).toBe(true);
});
