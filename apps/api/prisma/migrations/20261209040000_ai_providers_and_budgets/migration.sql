BEGIN;

CREATE TYPE "AiProvider" AS ENUM ('groq', 'anthropic');
ALTER TYPE "AiSuggestionErrorCode" ADD VALUE 'RATE_LIMITED';

ALTER TABLE "AiSuggestion" ADD COLUMN "provider" "AiProvider" NOT NULL DEFAULT 'anthropic';
ALTER TABLE "AiSuggestion" ALTER COLUMN "provider" DROP DEFAULT;

CREATE TABLE "AiProviderUsage" (
    "id" UUID NOT NULL,
    "provider" "AiProvider" NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "tokensAt" TIMESTAMPTZ(3) NOT NULL,
    "tokens" BIGINT NOT NULL,
    "settledAt" TIMESTAMPTZ(3),
    CONSTRAINT "AiProviderUsage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AiProviderUsage_tokens_check" CHECK ("tokens" >= 0)
);
CREATE INDEX "AiProviderUsage_provider_requestedAt_idx" ON "AiProviderUsage" ("provider", "requestedAt");
CREATE INDEX "AiProviderUsage_provider_tokensAt_idx" ON "AiProviderUsage" ("provider", "tokensAt");

CREATE TABLE "AiProviderCooldown" (
    "provider" "AiProvider" NOT NULL,
    "retryAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "AiProviderCooldown_pkey" PRIMARY KEY ("provider")
);

COMMIT;
