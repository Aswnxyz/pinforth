-- Invited clients (client-experience-v1 phase 12a). Additive; every step is guarded for replay.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'ReviewerLinkPurpose' AND n.nspname = current_schema()) THEN
    CREATE TYPE "ReviewerLinkPurpose" AS ENUM ('INVITE', 'EMAIL');
  END IF;
END $$;

ALTER TABLE "Environment" ADD COLUMN IF NOT EXISTS "widgetLastSeenAt" TIMESTAMPTZ(3),
ADD COLUMN IF NOT EXISTS "widgetVersion" VARCHAR(20);

ALTER TABLE "GuestAccessLink" ADD COLUMN IF NOT EXISTS "reviewerId" UUID;

ALTER TABLE "GuestSession" ADD COLUMN IF NOT EXISTS "absoluteExpiresAt" TIMESTAMPTZ(3),
ADD COLUMN IF NOT EXISTS "lastUsedAt" TIMESTAMPTZ(3),
ADD COLUMN IF NOT EXISTS "reviewerId" UUID;

ALTER TABLE "Issue" ADD COLUMN IF NOT EXISTS "reviewerId" UUID;

ALTER TABLE "IssueComment" ADD COLUMN IF NOT EXISTS "reviewerId" UUID;

CREATE TABLE IF NOT EXISTS "ProjectReviewer" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "name" VARCHAR(160),
    "invitedById" UUID,
    "invitedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3),
    "emailUpdatesOptOutAt" TIMESTAMPTZ(3),
    "removedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProjectReviewer_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ReviewerLink" (
    "id" UUID NOT NULL,
    "reviewerId" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "purpose" "ReviewerLinkPurpose" NOT NULL,
    "issueId" UUID,
    "expiresAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewerLink_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProjectReviewer_email_idx" ON "ProjectReviewer"("email");
CREATE INDEX IF NOT EXISTS "ProjectReviewer_invitedById_idx" ON "ProjectReviewer"("invitedById");
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectReviewer_projectId_email_key" ON "ProjectReviewer"("projectId", "email");
CREATE UNIQUE INDEX IF NOT EXISTS "ReviewerLink_tokenHash_key" ON "ReviewerLink"("tokenHash");
CREATE INDEX IF NOT EXISTS "ReviewerLink_reviewerId_purpose_idx" ON "ReviewerLink"("reviewerId", "purpose");
CREATE INDEX IF NOT EXISTS "ReviewerLink_issueId_idx" ON "ReviewerLink"("issueId");
CREATE INDEX IF NOT EXISTS "GuestAccessLink_reviewerId_idx" ON "GuestAccessLink"("reviewerId");
CREATE UNIQUE INDEX IF NOT EXISTS "GuestAccessLink_reviewRoundId_reviewerId_key" ON "GuestAccessLink"("reviewRoundId", "reviewerId");
CREATE INDEX IF NOT EXISTS "GuestSession_reviewerId_idx" ON "GuestSession"("reviewerId");
CREATE INDEX IF NOT EXISTS "Issue_reviewerId_idx" ON "Issue"("reviewerId");
CREATE UNIQUE INDEX IF NOT EXISTS "Issue_reviewerId_clientMutationId_key" ON "Issue"("reviewerId", "clientMutationId");
CREATE UNIQUE INDEX IF NOT EXISTS "IssueComment_reviewerId_clientMutationId_key" ON "IssueComment"("reviewerId", "clientMutationId");

DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN SELECT * FROM (VALUES
    ('GuestAccessLink', 'GuestAccessLink_reviewerId_fkey', 'reviewerId', 'ProjectReviewer', 'CASCADE'),
    ('GuestSession', 'GuestSession_reviewerId_fkey', 'reviewerId', 'ProjectReviewer', 'CASCADE'),
    ('Issue', 'Issue_reviewerId_fkey', 'reviewerId', 'ProjectReviewer', 'SET NULL'),
    ('IssueComment', 'IssueComment_reviewerId_fkey', 'reviewerId', 'ProjectReviewer', 'SET NULL'),
    ('ProjectReviewer', 'ProjectReviewer_projectId_fkey', 'projectId', 'Project', 'CASCADE'),
    ('ProjectReviewer', 'ProjectReviewer_invitedById_fkey', 'invitedById', 'User', 'SET NULL'),
    ('ReviewerLink', 'ReviewerLink_reviewerId_fkey', 'reviewerId', 'ProjectReviewer', 'CASCADE'),
    ('ReviewerLink', 'ReviewerLink_issueId_fkey', 'issueId', 'Issue', 'SET NULL')
  ) AS t(tbl, name, col, ref, on_delete) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = format('%I', fk.tbl)::regclass AND conname = fk.name) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I("id") ON DELETE %s ON UPDATE CASCADE',
        fk.tbl, fk.name, fk.col, fk.ref, fk.on_delete);
    END IF;
  END LOOP;
END $$;
