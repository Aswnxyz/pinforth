BEGIN;

CREATE TABLE "ApprovalLinkEmailAttempt" (
    "id" UUID NOT NULL,
    "approvalRequestId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ApprovalLinkEmailAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApprovalLinkEmailAttempt_approvalRequestId_fkey"
        FOREIGN KEY ("approvalRequestId") REFERENCES "ApprovalRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ApprovalLinkEmailAttempt_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ApprovalLinkEmailAttempt_approvalRequestId_idx" ON "ApprovalLinkEmailAttempt"("approvalRequestId");
CREATE INDEX "ApprovalLinkEmailAttempt_organizationId_createdAt_idx" ON "ApprovalLinkEmailAttempt"("organizationId", "createdAt");

COMMIT;
