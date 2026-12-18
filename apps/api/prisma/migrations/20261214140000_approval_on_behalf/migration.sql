BEGIN;

CREATE UNIQUE INDEX "ApprovalDecision_id_approvalRequestId_key" ON "ApprovalDecision"("id", "approvalRequestId");
CREATE UNIQUE INDEX "ApprovalDecision_recordedById_clientMutationId_key" ON "ApprovalDecision"("recordedById", "clientMutationId");

CREATE TYPE "ApprovalOnBehalfNoticeStatus" AS ENUM ('SENT', 'FAILED', 'RATE_LIMITED');
CREATE TABLE "ApprovalOnBehalfNotice" (
  "decisionId" UUID PRIMARY KEY REFERENCES "ApprovalDecision"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "organizationId" UUID NOT NULL REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "attemptedAt" TIMESTAMPTZ(3),
  "status" "ApprovalOnBehalfNoticeStatus",
  CONSTRAINT "ApprovalOnBehalfNotice_reservation_check" CHECK (
    ("status" IS NOT DISTINCT FROM 'RATE_LIMITED') = ("attemptedAt" IS NULL)
  )
);
CREATE INDEX "ApprovalOnBehalfNotice_organizationId_attemptedAt_idx" ON "ApprovalOnBehalfNotice"("organizationId", "attemptedAt");

ALTER TABLE "Attachment"
  ADD COLUMN "approvalRequestId" UUID REFERENCES "ApprovalRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN "approvalDecisionId" UUID,
  ADD CONSTRAINT "Attachment_approvalDecisionId_approvalRequestId_fkey"
    FOREIGN KEY ("approvalDecisionId", "approvalRequestId") REFERENCES "ApprovalDecision"("id", "approvalRequestId")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "Attachment_approvalRequestId_idx" ON "Attachment"("approvalRequestId");
CREATE INDEX "Attachment_approvalDecisionId_idx" ON "Attachment"("approvalDecisionId");

ALTER TABLE "Attachment" DROP CONSTRAINT "Attachment_shape_check";
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_shape_check" CHECK (
  purpose IN ('ISSUE','VERIFICATION','APPROVAL_EVIDENCE') AND state IN ('UPLOADING','READY','DELETING','DELETED')
  AND size > 0 AND size <= 52428800
  AND "contentType" IN ('image/jpeg','image/png','image/webp','application/pdf','video/mp4','video/webm')
  AND ("contentType" IN ('video/mp4','video/webm') OR size <= 10485760)
  AND (("uploaderId" IS NOT NULL AND "guestSessionId" IS NULL AND "guestLinkId" IS NULL AND "uploaderKey" = 'member:' || "uploaderId"::text)
    OR ("uploaderId" IS NULL AND "guestSessionId" IS NOT NULL AND "guestLinkId" IS NOT NULL
      AND "environmentId" IS NOT NULL AND "reviewRoundId" IS NOT NULL
      AND purpose = 'ISSUE' AND "contentType" LIKE 'image/%' AND "uploaderKey" = 'guest:' || "guestSessionId"::text))
  AND ("verificationId" IS NULL OR ("issueId" IS NOT NULL AND purpose = 'VERIFICATION'))
  AND (purpose <> 'VERIFICATION' OR "intendedIssueId" IS NOT NULL)
  AND ((purpose = 'APPROVAL_EVIDENCE' AND "approvalRequestId" IS NOT NULL AND "uploaderId" IS NOT NULL
    AND "issueId" IS NULL AND "verificationId" IS NULL AND "intendedIssueId" IS NULL
    AND "environmentId" IS NULL AND "reviewRoundId" IS NULL)
    OR (purpose <> 'APPROVAL_EVIDENCE' AND "approvalRequestId" IS NULL AND "approvalDecisionId" IS NULL))
  AND (("issueId" IS NULL AND "approvalDecisionId" IS NULL AND "expiresAt" IS NOT NULL)
    OR ("issueId" IS NOT NULL AND "expiresAt" IS NULL)
    OR ("approvalDecisionId" IS NOT NULL AND state = 'READY' AND "expiresAt" IS NULL))
  AND ((state IN ('DELETING','DELETED') AND "deletedAt" IS NOT NULL) OR (state IN ('UPLOADING','READY') AND "deletedAt" IS NULL))
);

CREATE FUNCTION enforce_approval_evidence_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."approvalDecisionId" IS NOT NULL THEN RAISE EXCEPTION 'Approval evidence is immutable'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."approvalDecisionId" IS NOT NULL THEN RAISE EXCEPTION 'Approval evidence is immutable'; END IF;
    IF NEW."approvalRequestId" IS DISTINCT FROM OLD."approvalRequestId" THEN RAISE EXCEPTION 'Approval upload scope is immutable'; END IF;
  END IF;
  IF NEW."approvalRequestId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ApprovalRequest" r WHERE r.id = NEW."approvalRequestId" AND r."projectId" = NEW."projectId"
  ) THEN RAISE EXCEPTION 'Approval evidence scope mismatch'; END IF;
  IF NEW."approvalDecisionId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ApprovalDecision" d WHERE d.id = NEW."approvalDecisionId"
      AND d.source = 'TEAM_ON_BEHALF' AND d."recordedById" = NEW."uploaderId"
  ) THEN RAISE EXCEPTION 'Approval evidence recorder mismatch'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "Attachment_approval_evidence" BEFORE INSERT OR UPDATE OR DELETE ON "Attachment"
  FOR EACH ROW EXECUTE FUNCTION enforce_approval_evidence_scope();

COMMIT;
