BEGIN;

CREATE TABLE "AgentToken" (
  id UUID NOT NULL PRIMARY KEY,
  "organizationId" UUID NOT NULL REFERENCES "Organization"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "projectId" UUID NOT NULL REFERENCES "Project"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  name VARCHAR(80) NOT NULL,
  "tokenHash" CHAR(64) NOT NULL,
  "canAddNotes" BOOLEAN NOT NULL DEFAULT true,
  "createdById" UUID REFERENCES "User"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  "revokedById" UUID REFERENCES "User"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "lastUsedAt" TIMESTAMPTZ(3),
  "revokedAt" TIMESTAMPTZ(3)
);
CREATE UNIQUE INDEX "AgentToken_tokenHash_key" ON "AgentToken"("tokenHash");
CREATE INDEX "AgentToken_organizationId_idx" ON "AgentToken"("organizationId");
CREATE INDEX "AgentToken_projectId_createdAt_id_idx" ON "AgentToken"("projectId", "createdAt", id);
CREATE INDEX "AgentToken_projectId_revokedAt_expiresAt_idx" ON "AgentToken"("projectId", "revokedAt", "expiresAt");
CREATE INDEX "AgentToken_createdById_idx" ON "AgentToken"("createdById");
CREATE INDEX "AgentToken_revokedById_idx" ON "AgentToken"("revokedById");

CREATE TABLE "AgentRateLimit" (
  key VARCHAR(80) NOT NULL PRIMARY KEY,
  hits TIMESTAMPTZ(3)[],
  "expiresAt" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "AgentRateLimit_expiresAt_idx" ON "AgentRateLimit"("expiresAt");

ALTER TABLE "IssueComment"
  ADD COLUMN "agentTokenId" UUID REFERENCES "AgentToken"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "agentName" VARCHAR(80),
  DROP CONSTRAINT "IssueComment_guest_author_check",
  ADD CONSTRAINT "IssueComment_author_kind_check" CHECK (
    ("authorKind" = 'MEMBER' AND "agentTokenId" IS NULL AND "agentName" IS NULL)
    OR ("authorKind" = 'GUEST' AND "authorId" IS NULL AND visibility = 'PUBLIC'
        AND "agentTokenId" IS NULL AND "agentName" IS NULL)
    OR ("authorKind" = 'AGENT' AND "authorId" IS NULL AND visibility = 'INTERNAL'
        AND "agentName" IS NOT NULL AND "guestLinkId" IS NULL AND "guestName" IS NULL AND "guestEmail" IS NULL)
  );
CREATE UNIQUE INDEX "IssueComment_agentTokenId_clientMutationId_key" ON "IssueComment"("agentTokenId", "clientMutationId");

COMMIT;
