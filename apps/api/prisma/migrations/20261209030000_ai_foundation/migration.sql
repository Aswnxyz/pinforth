BEGIN;

CREATE TYPE "AiSuggestionKind" AS ENUM ('WRITE_UP', 'DUPLICATES');
CREATE TYPE "AiSuggestionStatus" AS ENUM ('RUNNING', 'READY', 'FAILED', 'APPLIED', 'DISMISSED');
CREATE TYPE "AiSuggestionErrorCode" AS ENUM ('TIMEOUT', 'REFUSED', 'INVALID_OUTPUT', 'API_ERROR');

ALTER TABLE "Organization"
    ADD COLUMN "aiEnabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "aiEnabledAt" TIMESTAMPTZ(3),
    ADD COLUMN "aiEnabledById" UUID,
    ADD COLUMN "aiMonthlyLimit" INTEGER NOT NULL DEFAULT 300,
    ADD CONSTRAINT "Organization_aiEnabledById_fkey"
        FOREIGN KEY ("aiEnabledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AiSuggestion" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "issueId" UUID NOT NULL,
    "kind" "AiSuggestionKind" NOT NULL,
    "status" "AiSuggestionStatus" NOT NULL DEFAULT 'RUNNING',
    "requestedById" UUID,
    "decidedById" UUID,
    "clientMutationId" VARCHAR(128) NOT NULL,
    "model" VARCHAR(255),
    "input" JSONB NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "output" JSONB,
    "appliedFields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "errorCode" "AiSuggestionErrorCode",
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cacheReadTokens" INTEGER,
    "cacheWriteTokens" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "decidedAt" TIMESTAMPTZ(3),
    CONSTRAINT "AiSuggestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AiSuggestion_output_status_check"
        CHECK ("output" IS NULL OR "status" IN ('READY', 'APPLIED', 'DISMISSED')),
    CONSTRAINT "AiSuggestion_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiSuggestion_projectId_fkey"
        FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiSuggestion_issueId_fkey"
        FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiSuggestion_requestedById_fkey"
        FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AiSuggestion_decidedById_fkey"
        FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "AiSuggestion_issueId_requestedById_clientMutationId_key"
    ON "AiSuggestion" ("issueId", "requestedById", "clientMutationId");
CREATE UNIQUE INDEX "AiSuggestion_organizationId_requestedById_clientMutationId_key"
    ON "AiSuggestion" ("organizationId", "requestedById", "clientMutationId");
CREATE INDEX "AiSuggestion_organizationId_createdAt_idx"
    ON "AiSuggestion" ("organizationId", "createdAt");
CREATE INDEX "AiSuggestion_organizationId_status_createdAt_idx"
    ON "AiSuggestion" ("organizationId", "status", "createdAt");
CREATE INDEX "AiSuggestion_projectId_requestedById_createdAt_idx"
    ON "AiSuggestion" ("projectId", "requestedById", "createdAt");
CREATE INDEX "AiSuggestion_issueId_createdAt_id_idx"
    ON "AiSuggestion" ("issueId", "createdAt", "id");

COMMIT;
