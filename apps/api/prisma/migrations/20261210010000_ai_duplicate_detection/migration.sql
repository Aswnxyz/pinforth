BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE "Issue"
    ADD COLUMN "duplicateOfId" UUID,
    ADD CONSTRAINT "Issue_duplicateOfId_fkey"
        FOREIGN KEY ("duplicateOfId") REFERENCES "Issue"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "Issue_duplicate_closure_check"
        CHECK ("duplicateOfId" IS NULL OR (
            "duplicateOfId" <> id AND status = 'CLOSED' AND "closeReason" IS NOT DISTINCT FROM 'DUPLICATE'
        ));

CREATE INDEX "Issue_duplicateOfId_number_idx" ON "Issue"("duplicateOfId", number);
CREATE INDEX "Issue_title_idx" ON "Issue" USING GIN (title gin_trgm_ops);

COMMIT;
