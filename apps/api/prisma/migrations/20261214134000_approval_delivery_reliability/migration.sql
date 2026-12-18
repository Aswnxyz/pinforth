BEGIN;

ALTER TABLE "ApprovalLinkEmailAttempt"
    ADD COLUMN "encryptionKeyId" CHAR(32),
    ADD COLUMN "deliveryReason" VARCHAR(32),
    ADD COLUMN "nextDeliveryAt" TIMESTAMPTZ(3),
    ADD COLUMN "dispatchStartedAt" TIMESTAMPTZ(3),
    ADD CONSTRAINT "ApprovalLinkEmailAttempt_pending_fields_check" CHECK (
      ("encryptionKeyId" IS NULL AND "nextDeliveryAt" IS NULL)
      OR "deliveryState" IS NOT DISTINCT FROM 'PENDING'
    );

-- Earlier outbox versions did not record exact SMTP starts. Conservatively
-- carry any claim that could have started within the last hour into the
-- first dispatch window. Reservations could wait an hour before claiming.
UPDATE "ApprovalLinkEmailAttempt"
SET "dispatchStartedAt" = date_trunc('milliseconds', statement_timestamp())
WHERE "deliveryState" IN ('SENDING', 'SENT', 'FAILED', 'UNKNOWN')
  AND "createdAt" > statement_timestamp() - interval '2 hours 15 seconds';

CREATE INDEX "ApprovalLinkEmailAttempt_deliveryState_nextDeliveryAt_idx"
    ON "ApprovalLinkEmailAttempt"("deliveryState", "nextDeliveryAt");
CREATE INDEX "ApprovalLinkEmailAttempt_organizationId_dispatchStartedAt_idx"
    ON "ApprovalLinkEmailAttempt"("organizationId", "dispatchStartedAt");

COMMIT;
