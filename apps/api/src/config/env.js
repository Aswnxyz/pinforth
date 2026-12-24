import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { groqAllowedModels } from "../modules/ai/ai-provider-result.js";

// Load the monorepo root .env. Variables already set in the environment win.
const currentDir = dirname(fileURLToPath(import.meta.url));

config({ path: resolve(currentDir, "../../../../.env"), quiet: true });
const explicitNodeEnv = process.env.NODE_ENV;

const budgetLimit = (fallback) => z.preprocess(
  value => value === "" ? undefined : value,
  z.coerce.number().int().min(0).max(2147483647).default(fallback),
);

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  STORAGE_ENDPOINT: z.url().optional(),
  STORAGE_REGION: z.string().min(1).default("auto"),
  STORAGE_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
  STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  STORAGE_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  ATTACHMENT_SIGNING_SECRET: z.string().min(32).optional(),
  API_PUBLIC_URL: z.url().default("http://localhost:4000"),
  DATABASE_URL: z.url(),
  // Comma-separated list of origins allowed to call the API with credentials.
  WEB_ORIGIN: z
    .string()
    .default("http://localhost:3000")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean)
    ),
  // HS256 signing key for access tokens. Generate with:
  // node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  JWT_ACCESS_SECRET: z.string().min(32, "must be at least 32 characters"),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(15 * 60),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // e.g. ".pinforth.com" so app. and api. share cookies. Unset = host-only (localhost).
  COOKIE_DOMAIN: z.string().optional(),
  // Number of reverse proxies in front of the API, so req.ip is the real client.
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  AUTH_RATE_LIMIT: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  // Public URL of the web app, used to build links in emails.
  APP_URL: z.url().default("http://localhost:3000"),
  ANTHROPIC_API_KEY: z.string().trim().optional(),
  GROQ_API_KEY: z.string().trim().optional(),
  AI_GENERATION_ENABLED: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  AI_PROVIDER: z.enum(["groq", "anthropic"]).default("groq"),
  AI_MODEL: z.string().trim().optional(),
  AI_REASONING_EFFORT: z.enum(["low", "medium", "high"]).default("low"),
  GROQ_RPM: budgetLimit(30),
  GROQ_RPD: budgetLimit(1000),
  GROQ_TPM: budgetLimit(8000),
  GROQ_TPD: budgetLimit(200000),
  APPROVAL_DELIVERY_DATABASE_URL: z.url().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol) &&
      !url.searchParams.has("pgbouncer") && !url.searchParams.has("pool_mode");
  }, "use a direct PostgreSQL or verified session-pool URL").optional(),
  APPROVAL_DELIVERY_DATABASE_MODE: z.enum(["direct", "session"]).optional(),
  APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  APPROVAL_LINK_EMAIL_PREVIOUS_KEYS: z.string().regex(/^[a-fA-F0-9]{64}(,[a-fA-F0-9]{64})*$/)
    .transform(value => value.split(",")).optional(),
  APPROVAL_LINK_EMAIL_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  MAIL_FROM: z.string().default("Pinforth <no-reply@pinforth.local>"),
  // Defaults point at Mailpit from docker-compose.yml.
  SMTP_HOST: z.string().default("localhost"),
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  SMTP_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  EMAIL_VERIFY_TTL_HOURS: z.coerce.number().int().positive().default(24),
  INVITATION_TTL_DAYS: z.coerce.number().int().positive().default(7),
});

const parsed = envSchema
  .refine(v => v.AI_PROVIDER !== "groq" || !v.AI_MODEL || groqAllowedModels.includes(v.AI_MODEL),
    { path: ["AI_MODEL"], message: `AI_MODEL must be one of ${groqAllowedModels.join(", ")} when AI_PROVIDER=groq` })
  .refine(v => !v.AI_GENERATION_ENABLED || explicitNodeEnv !== undefined,
    { path: ["NODE_ENV"], message: "NODE_ENV must be explicitly set when AI_GENERATION_ENABLED=true" })
  .refine(v => ![v.STORAGE_ENDPOINT, v.STORAGE_BUCKET, v.STORAGE_ACCESS_KEY_ID, v.STORAGE_SECRET_ACCESS_KEY].some(Boolean)
    || [v.STORAGE_ENDPOINT, v.STORAGE_BUCKET, v.STORAGE_ACCESS_KEY_ID, v.STORAGE_SECRET_ACCESS_KEY, v.ATTACHMENT_SIGNING_SECRET].every(Boolean),
    { message: "Storage requires endpoint, bucket, credentials and attachment signing secret" })
  .refine(v => v.NODE_ENV !== "production" || (!!v.STORAGE_ENDPOINT && !!v.ATTACHMENT_SIGNING_SECRET && v.API_PUBLIC_URL.startsWith("https://")),
    { message: "Production requires configured private storage, signing secret and HTTPS API_PUBLIC_URL" })
  .refine(v => v.NODE_ENV !== "production" || (!v.ATTACHMENT_SIGNING_SECRET?.startsWith("replace-me")
    && !v.STORAGE_ACCESS_KEY_ID?.startsWith("pinforth-local") && !v.STORAGE_SECRET_ACCESS_KEY?.startsWith("pinforth-local")
    && v.STORAGE_ENDPOINT?.startsWith("https://")),
    { message: "Production storage requires HTTPS and non-placeholder credentials/secrets" })
  .refine(
    (value) => value.NODE_ENV !== "production" || !value.JWT_ACCESS_SECRET.startsWith("replace-me"),
    { path: ["JWT_ACCESS_SECRET"], message: "still set to the .env.example placeholder" }
  )
  .refine(v => v.NODE_ENV !== "production" || !!v.APPROVAL_LINK_EMAIL_KEY,
    { path: ["APPROVAL_LINK_EMAIL_KEY"], message: "production requires a 32-byte hex key for approval email recovery" })
  .refine(v => v.NODE_ENV !== "production" || !!v.APPROVAL_DELIVERY_DATABASE_URL,
    { path: ["APPROVAL_DELIVERY_DATABASE_URL"], message: "production requires an explicit approval delivery database URL" })
  .refine(v => !v.APPROVAL_DELIVERY_DATABASE_URL || !!v.APPROVAL_DELIVERY_DATABASE_MODE,
    { path: ["APPROVAL_DELIVERY_DATABASE_MODE"], message: "declare direct or verified session pooling for the approval delivery database" })
  .refine(v => {
    if (v.APPROVAL_DELIVERY_DATABASE_MODE !== "session") return true;
    if (!URL.canParse(v.DATABASE_URL) || !URL.canParse(v.APPROVAL_DELIVERY_DATABASE_URL ?? "")) return false;
    const application = new URL(v.DATABASE_URL);
    const delivery = new URL(v.APPROVAL_DELIVERY_DATABASE_URL);
    return !!application.username && !!delivery.username && application.username !== delivery.username;
  }, { path: ["APPROVAL_DELIVERY_DATABASE_URL"], message: "session pooling requires a distinct delivery login role" })
  .safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");

  throw new Error(`Invalid environment configuration:\n${issues}`);
}

export const env = { ...parsed.data, NODE_ENV_EXPLICIT: explicitNodeEnv !== undefined };

export function isAiGenerationEnabled() {
  // Production stays locked during the BE-5 deferral, even with an opt-in.
  return env.NODE_ENV_EXPLICIT && env.AI_GENERATION_ENABLED === true && ["development", "test"].includes(env.NODE_ENV);
}
