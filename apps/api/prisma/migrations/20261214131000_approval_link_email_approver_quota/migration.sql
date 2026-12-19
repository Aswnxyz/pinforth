BEGIN;

ALTER TABLE "ApprovalLinkEmailAttempt" ADD COLUMN "approverId" UUID;

-- The old quota tracked only the request. Attribute attempts when the recipient
-- is unambiguous and retain all other attempts for the rolling organization quota.
UPDATE "ApprovalLinkEmailAttempt" AS attempt
SET "approverId" = approver.id
FROM "ApprovalApprover" AS approver
WHERE approver."approvalRequestId" = attempt."approvalRequestId"
  AND NOT EXISTS (
      SELECT 1 FROM "ApprovalApprover" AS other
      WHERE other."approvalRequestId" = approver."approvalRequestId" AND other.id <> approver.id
  );

ALTER TABLE "ApprovalLinkEmailAttempt"
    ADD CONSTRAINT "ApprovalLinkEmailAttempt_approverId_approvalRequestId_fkey"
    FOREIGN KEY ("approverId", "approvalRequestId")
    REFERENCES "ApprovalApprover"("id", "approvalRequestId") ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX "ApprovalLinkEmailAttempt_approvalRequestId_idx";
CREATE INDEX "ApprovalLinkEmailAttempt_approvalRequestId_approverId_idx"
    ON "ApprovalLinkEmailAttempt"("approvalRequestId", "approverId");

COMMIT;
