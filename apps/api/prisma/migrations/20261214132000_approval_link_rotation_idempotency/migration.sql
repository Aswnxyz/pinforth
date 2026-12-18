BEGIN;

ALTER TABLE "ApprovalLinkRotation" ADD COLUMN "clientMutationId" VARCHAR(128);

CREATE UNIQUE INDEX "ApprovalLinkRotation_request_approver_mutation_key"
    ON "ApprovalLinkRotation"("approvalRequestId", "approverId", "clientMutationId");

COMMIT;
