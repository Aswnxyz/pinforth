BEGIN;

CREATE TYPE "ApprovalDecisionSource" AS ENUM ('APPROVER_LINK', 'TEAM_ON_BEHALF');
CREATE TYPE "ApprovalDecisionMethod" AS ENUM ('EMAIL', 'CALL', 'MEETING', 'OTHER');

CREATE TABLE "ApprovalApprover" (
    "id" UUID NOT NULL PRIMARY KEY,
    "approvalRequestId" UUID NOT NULL REFERENCES "ApprovalRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "position" INTEGER NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ApprovalApprover_position_check" CHECK ("position" BETWEEN 0 AND 4),
    CONSTRAINT "ApprovalApprover_email_check" CHECK ("email" = lower("email"))
);

CREATE UNIQUE INDEX "ApprovalApprover_tokenHash_key" ON "ApprovalApprover"("tokenHash");
CREATE UNIQUE INDEX "ApprovalApprover_approvalRequestId_position_key" ON "ApprovalApprover"("approvalRequestId", "position");
CREATE UNIQUE INDEX "ApprovalApprover_approvalRequestId_email_key" ON "ApprovalApprover"("approvalRequestId", "email");
CREATE UNIQUE INDEX "ApprovalApprover_id_approvalRequestId_key" ON "ApprovalApprover"("id", "approvalRequestId");

ALTER TABLE "ApprovalRequest"
    ADD COLUMN "legacyCreatePayloadHash" CHAR(64),
    ALTER COLUMN "approverName" DROP NOT NULL,
    ALTER COLUMN "approverEmail" DROP NOT NULL,
    ALTER COLUMN "tokenHash" DROP NOT NULL;

INSERT INTO "ApprovalApprover" ("id", "approvalRequestId", "position", "name", "email", "tokenHash", "expiresAt", "createdAt")
SELECT gen_random_uuid(), "id", 0, "approverName", lower("approverEmail"), "tokenHash", "expiresAt", "createdAt"
FROM "ApprovalRequest";

UPDATE "ApprovalRequest" SET "legacyCreatePayloadHash" = "createPayloadHash";

ALTER TABLE "ApprovalDecision"
    ADD COLUMN "approverId" UUID,
    ADD COLUMN "source" "ApprovalDecisionSource" NOT NULL DEFAULT 'APPROVER_LINK',
    ADD COLUMN "recordedById" UUID,
    ADD COLUMN "method" "ApprovalDecisionMethod",
    ADD COLUMN "evidenceNote" VARCHAR(2000),
    ADD COLUMN "requestStatusAfterDecision" "ApprovalRequestStatus";

UPDATE "ApprovalDecision" d
SET "approverId" = a."id", "requestStatusAfterDecision" = d."decision"::text::"ApprovalRequestStatus"
FROM "ApprovalApprover" a
WHERE a."approvalRequestId" = d."approvalRequestId" AND a."position" = 0;

ALTER TABLE "ApprovalDecision"
    ALTER COLUMN "approverId" SET NOT NULL,
    ALTER COLUMN "requestStatusAfterDecision" SET NOT NULL,
    ADD CONSTRAINT "ApprovalDecision_approverId_approvalRequestId_fkey" FOREIGN KEY ("approverId", "approvalRequestId")
      REFERENCES "ApprovalApprover"("id", "approvalRequestId") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ApprovalDecision_recordedById_fkey" FOREIGN KEY ("recordedById")
      REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

DROP INDEX "ApprovalDecision_approvalRequestId_key";
CREATE UNIQUE INDEX "ApprovalDecision_approverId_key" ON "ApprovalDecision"("approverId");
CREATE UNIQUE INDEX "ApprovalDecision_approverId_approvalRequestId_key" ON "ApprovalDecision"("approverId", "approvalRequestId");
CREATE INDEX "ApprovalDecision_approvalRequestId_idx" ON "ApprovalDecision"("approvalRequestId");

ALTER TABLE "ApprovalLinkRotation" ADD COLUMN "approverId" UUID;
UPDATE "ApprovalLinkRotation" r SET "approverId" = a."id"
FROM "ApprovalApprover" a
WHERE a."approvalRequestId" = r."approvalRequestId" AND a."position" = 0;

ALTER TABLE "ApprovalLinkRotation"
    ALTER COLUMN "approverId" SET NOT NULL,
    ADD CONSTRAINT "ApprovalLinkRotation_approverId_approvalRequestId_fkey" FOREIGN KEY ("approverId", "approvalRequestId")
      REFERENCES "ApprovalApprover"("id", "approvalRequestId") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "ApprovalLinkRotation_approverId_idx" ON "ApprovalLinkRotation"("approverId");

COMMIT;
