BEGIN;

-- CreateEnum
CREATE TYPE "ApprovalRequestStatus" AS ENUM ('OPEN', 'APPROVED', 'CHANGES_REQUESTED', 'WITHDRAWN', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "ApprovalDecisionResult" AS ENUM ('APPROVED', 'CHANGES_REQUESTED');

-- CreateTable
CREATE TABLE "ApprovalRequest" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "environmentId" UUID NOT NULL,
    "deploymentId" UUID NOT NULL,
    "status" "ApprovalRequestStatus" NOT NULL DEFAULT 'OPEN',
    "message" VARCHAR(5000),
    "blockersAcknowledged" BOOLEAN NOT NULL DEFAULT false,
    "blockerNote" VARCHAR(5000),
    "snapshot" JSONB NOT NULL,
    "hiddenIssueIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "approverName" VARCHAR(160) NOT NULL,
    "approverEmail" VARCHAR(320) NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "withdrawnById" UUID,
    "withdrawnAt" TIMESTAMPTZ(3),
    "supersededById" UUID,
    "supersededByRequestId" UUID,
    "supersededAt" TIMESTAMPTZ(3),
    "clientMutationId" VARCHAR(128) NOT NULL,
    "createPayloadHash" CHAR(64) NOT NULL,

    CONSTRAINT "ApprovalRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApprovalRequest_withdrawal_check"
        CHECK (("status" = 'WITHDRAWN') = ("withdrawnAt" IS NOT NULL)),
    CONSTRAINT "ApprovalRequest_supersession_check"
        CHECK (("status" = 'SUPERSEDED' AND "supersededAt" IS NOT NULL
                AND "supersededByRequestId" IS NOT NULL AND "supersededByRequestId" <> "id")
            OR ("status" <> 'SUPERSEDED' AND "supersededAt" IS NULL AND "supersededByRequestId" IS NULL))
);

-- CreateTable
CREATE TABLE "ApprovalDecision" (
    "id" UUID NOT NULL,
    "approvalRequestId" UUID NOT NULL,
    "decision" "ApprovalDecisionResult" NOT NULL,
    "note" VARCHAR(5000),
    "confirmedName" VARCHAR(160) NOT NULL,
    "confirmedEmail" VARCHAR(320) NOT NULL,
    "ipAddress" VARCHAR(45),
    "userAgent" VARCHAR(512),
    "clientMutationId" VARCHAR(128) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalDecision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApprovalDecision_changes_note_check"
        CHECK ("decision" <> 'CHANGES_REQUESTED' OR ("note" IS NOT NULL AND length(btrim("note")) > 0))
);

-- CreateTable
CREATE TABLE "ApprovalLinkRotation" (
    "id" UUID NOT NULL,
    "approvalRequestId" UUID NOT NULL,
    "rotatedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ApprovalLinkRotation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalRequest_tokenHash_key" ON "ApprovalRequest"("tokenHash");

-- Expiry affects access; the partial index still includes expired OPEN rows.
CREATE UNIQUE INDEX "ApprovalRequest_one_open_per_environment"
    ON "ApprovalRequest"("environmentId") WHERE "status" = 'OPEN';

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalRequest_supersededByRequestId_key" ON "ApprovalRequest"("supersededByRequestId");

-- CreateIndex
CREATE INDEX "ApprovalRequest_projectId_createdAt_id_idx" ON "ApprovalRequest"("projectId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ApprovalRequest_projectId_status_createdAt_id_idx" ON "ApprovalRequest"("projectId", "status", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ApprovalRequest_environmentId_createdAt_id_idx" ON "ApprovalRequest"("environmentId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ApprovalRequest_deploymentId_idx" ON "ApprovalRequest"("deploymentId");

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalRequest_projectId_createdById_clientMutationId_key" ON "ApprovalRequest"("projectId", "createdById", "clientMutationId");

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalDecision_approvalRequestId_key" ON "ApprovalDecision"("approvalRequestId");

-- CreateIndex
CREATE INDEX "ApprovalLinkRotation_approvalRequestId_createdAt_id_idx" ON "ApprovalLinkRotation"("approvalRequestId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Environment_id_projectId_key" ON "Environment"("id", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "Deployment_id_environmentId_key" ON "Deployment"("id", "environmentId");

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_environmentId_projectId_fkey" FOREIGN KEY ("environmentId", "projectId") REFERENCES "Environment"("id", "projectId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_deploymentId_environmentId_fkey" FOREIGN KEY ("deploymentId", "environmentId") REFERENCES "Deployment"("id", "environmentId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_withdrawnById_fkey" FOREIGN KEY ("withdrawnById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
-- Release the OPEN slot first, then insert the identified replacement in the same transaction.
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_supersededByRequestId_fkey" FOREIGN KEY ("supersededByRequestId") REFERENCES "ApprovalRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "ApprovalDecision" ADD CONSTRAINT "ApprovalDecision_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "ApprovalRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalLinkRotation" ADD CONSTRAINT "ApprovalLinkRotation_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "ApprovalRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalLinkRotation" ADD CONSTRAINT "ApprovalLinkRotation_rotatedById_fkey" FOREIGN KEY ("rotatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
