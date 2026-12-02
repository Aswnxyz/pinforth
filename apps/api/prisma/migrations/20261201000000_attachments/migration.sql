-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "IssueActivityType" ADD VALUE 'ATTACHMENT_ADDED';
ALTER TYPE "IssueActivityType" ADD VALUE 'ATTACHMENT_REMOVED';

-- CreateTable
CREATE TABLE "Attachment" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "issueId" UUID,
    "verificationId" UUID,
    "intendedIssueId" UUID,
    "purpose" VARCHAR(20) NOT NULL,
    "uploaderId" UUID,
    "guestSessionId" UUID,
    "guestLinkId" UUID,
    "environmentId" UUID,
    "reviewRoundId" UUID,
    "uploaderKey" VARCHAR(80) NOT NULL,
    "storageKey" VARCHAR(255) NOT NULL,
    "thumbnailKey" VARCHAR(255),
    "contentType" VARCHAR(40) NOT NULL,
    "size" INTEGER NOT NULL,
    "originalFilename" VARCHAR(180) NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "clientUploadId" VARCHAR(128) NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "state" VARCHAR(20) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "deletedById" UUID,
    "purgedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Attachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Attachment_storageKey_key" ON "Attachment"("storageKey");

-- CreateIndex
CREATE INDEX "Attachment_issueId_deletedAt_idx" ON "Attachment"("issueId", "deletedAt");

-- CreateIndex
CREATE INDEX "Attachment_verificationId_idx" ON "Attachment"("verificationId");

-- CreateIndex
CREATE INDEX "Attachment_state_expiresAt_idx" ON "Attachment"("state", "expiresAt");

-- CreateIndex
CREATE INDEX "Attachment_state_createdAt_idx" ON "Attachment"("state", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Attachment_projectId_uploaderKey_clientUploadId_key" ON "Attachment"("projectId", "uploaderKey", "clientUploadId");

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_verificationId_fkey" FOREIGN KEY ("verificationId") REFERENCES "Verification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Scope validation and immutable evidence are also enforced below the API.
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_shape_check" CHECK (
  purpose IN ('ISSUE','VERIFICATION') AND state IN ('UPLOADING','READY','DELETING','DELETED')
  AND size > 0 AND size <= 52428800
  AND "contentType" IN ('image/jpeg','image/png','image/webp','application/pdf','video/mp4','video/webm')
  AND ("contentType" IN ('video/mp4','video/webm') OR size <= 10485760)
  AND (("uploaderId" IS NOT NULL AND "guestSessionId" IS NULL AND "guestLinkId" IS NULL AND "uploaderKey" = 'member:' || "uploaderId"::text)
    OR ("uploaderId" IS NULL AND "guestSessionId" IS NOT NULL AND "guestLinkId" IS NOT NULL
      AND "environmentId" IS NOT NULL AND "reviewRoundId" IS NOT NULL
      AND purpose = 'ISSUE' AND "contentType" LIKE 'image/%' AND "uploaderKey" = 'guest:' || "guestSessionId"::text))
  AND ("verificationId" IS NULL OR ("issueId" IS NOT NULL AND purpose = 'VERIFICATION'))
  AND (purpose <> 'VERIFICATION' OR "intendedIssueId" IS NOT NULL)
  AND (("issueId" IS NULL AND "verificationId" IS NULL AND "expiresAt" IS NOT NULL) OR ("issueId" IS NOT NULL AND "expiresAt" IS NULL))
  AND ((state IN ('DELETING','DELETED') AND "deletedAt" IS NOT NULL) OR (state IN ('UPLOADING','READY') AND "deletedAt" IS NULL))
);
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_uploader_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"(id) ON DELETE RESTRICT;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_deleter_fkey" FOREIGN KEY ("deletedById") REFERENCES "User"(id) ON DELETE RESTRICT;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_target_fkey" FOREIGN KEY ("intendedIssueId") REFERENCES "Issue"(id) ON DELETE RESTRICT;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_session_fkey" FOREIGN KEY ("guestSessionId") REFERENCES "GuestSession"(id) ON DELETE RESTRICT;
CREATE FUNCTION enforce_attachment_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."verificationId" IS NOT NULL THEN RAISE EXCEPTION 'Verification evidence is immutable'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."verificationId" IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Verification evidence is immutable'; END IF;
    IF OLD."issueId" IS NOT NULL AND (NEW."issueId" IS DISTINCT FROM OLD."issueId" OR NEW."verificationId" IS DISTINCT FROM OLD."verificationId") THEN
      RAISE EXCEPTION 'Attachment ownership is immutable';
    END IF;
    IF (NEW."projectId",NEW."organizationId",NEW."uploaderId",NEW."guestSessionId",NEW."uploaderKey",NEW."intendedIssueId",NEW.purpose,NEW."storageKey",NEW."thumbnailKey",NEW.fingerprint,NEW."clientUploadId",NEW."guestLinkId",NEW."environmentId",NEW."reviewRoundId") IS DISTINCT FROM
       (OLD."projectId",OLD."organizationId",OLD."uploaderId",OLD."guestSessionId",OLD."uploaderKey",OLD."intendedIssueId",OLD.purpose,OLD."storageKey",OLD."thumbnailKey",OLD.fingerprint,OLD."clientUploadId",OLD."guestLinkId",OLD."environmentId",OLD."reviewRoundId") THEN
      RAISE EXCEPTION 'Upload identity is immutable';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "Project" WHERE id=NEW."projectId" AND "organizationId"=NEW."organizationId") THEN RAISE EXCEPTION 'Attachment tenant mismatch'; END IF;
  IF NEW."issueId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Issue" WHERE id=NEW."issueId" AND "projectId"=NEW."projectId") THEN RAISE EXCEPTION 'Attachment issue mismatch'; END IF;
  IF NEW."intendedIssueId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Issue" WHERE id=NEW."intendedIssueId" AND "projectId"=NEW."projectId") THEN RAISE EXCEPTION 'Attachment target mismatch'; END IF;
  IF NEW."verificationId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Verification" WHERE id=NEW."verificationId" AND "issueId"=NEW."issueId") THEN RAISE EXCEPTION 'Attachment verification mismatch'; END IF;
  IF NEW."guestSessionId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "GuestSession" s JOIN "GuestAccessLink" g ON g.id=s."guestLinkId" JOIN "ReviewRound" r ON r.id=g."reviewRoundId"
    WHERE s.id=NEW."guestSessionId" AND g.id=NEW."guestLinkId" AND r.id=NEW."reviewRoundId" AND r."environmentId"=NEW."environmentId" AND r."projectId"=NEW."projectId"
  ) THEN RAISE EXCEPTION 'Attachment guest scope mismatch'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Attachment_scope" BEFORE INSERT OR UPDATE OR DELETE ON "Attachment" FOR EACH ROW EXECUTE FUNCTION enforce_attachment_scope();
