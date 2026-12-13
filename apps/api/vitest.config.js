import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { toTestDatabaseUrl } from "./test/database-url.js";

const apiDir = dirname(fileURLToPath(import.meta.url));

config({ path: resolve(apiDir, "../../.env"), quiet: true });

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? toTestDatabaseUrl(process.env.DATABASE_URL);

// globalSetup runs in this process and doesn't receive `test.env`.
process.env.TEST_DATABASE_URL = testDatabaseUrl;

export default defineConfig({
  test: {
    include: ["src/**/*.test.js", "test/**/*.test.js"],
    globalSetup: ["./test/global-setup.js"],
    env: {
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl,
      TEST_DATABASE_URL: testDatabaseUrl,
      WEB_ORIGIN: "http://localhost:3000",
      JWT_ACCESS_SECRET: "test-only-secret-at-least-32-characters-long",
      // Rate limits are covered by their own test, which turns them back on.
      AUTH_RATE_LIMIT: "false",
      ANTHROPIC_API_KEY: "",
      GROQ_API_KEY: "",
      AI_GENERATION_ENABLED: "false",
      AI_PROVIDER: "groq",
      AI_MODEL: "",
      AI_REASONING_EFFORT: "low",
    },
    // Test files share one database.
    fileParallelism: false,
  },
});
