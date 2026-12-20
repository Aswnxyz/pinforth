BEGIN;

CREATE TYPE "ApprovalLinkEmailDeliveryState" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN', 'SKIPPED');

CREATE TABLE "ApprovalLinkEmailQuotaLock" (
    "organizationId" UUID NOT NULL PRIMARY KEY,
    CONSTRAINT "ApprovalLinkEmailQuotaLock_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "ApprovalApprover" ADD COLUMN "emailDeliveryUntil" TIMESTAMPTZ(3);

ALTER TABLE "ApprovalLinkEmailAttempt"
    ADD COLUMN "deliveryState" "ApprovalLinkEmailDeliveryState",
    ADD COLUMN "encryptedLink" TEXT,
    ADD COLUMN "sendUntil" TIMESTAMPTZ(3),
    ADD CONSTRAINT "ApprovalLinkEmailAttempt_delivery_state_check" CHECK (
      ("deliveryState" IS NOT DISTINCT FROM 'PENDING' AND "encryptedLink" IS NOT NULL
        AND "approverId" IS NOT NULL AND "sendUntil" IS NULL)
      OR ("deliveryState" IS NOT DISTINCT FROM 'SENDING' AND "encryptedLink" IS NULL
        AND "approverId" IS NOT NULL AND "sendUntil" IS NOT NULL)
      OR (("deliveryState" IS NULL OR "deliveryState" IN ('SENT', 'FAILED', 'UNKNOWN', 'SKIPPED'))
        AND "encryptedLink" IS NULL AND "sendUntil" IS NULL)
    );

CREATE INDEX "ApprovalLinkEmailAttempt_deliveryState_createdAt_idx"
    ON "ApprovalLinkEmailAttempt"("deliveryState", "createdAt");

COMMIT;
