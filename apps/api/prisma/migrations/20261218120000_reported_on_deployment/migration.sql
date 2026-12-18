BEGIN;

ALTER TABLE "Issue" ADD COLUMN IF NOT EXISTS "reportedOnDeploymentId" UUID;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '"Issue"'::regclass
          AND conname = 'Issue_reportedOnDeploymentId_fkey'
    ) THEN
        ALTER TABLE "Issue" ADD CONSTRAINT "Issue_reportedOnDeploymentId_fkey"
            FOREIGN KEY ("reportedOnDeploymentId") REFERENCES "Deployment"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS "Issue_reportedOnDeploymentId_idx" ON "Issue"("reportedOnDeploymentId");

COMMIT;
