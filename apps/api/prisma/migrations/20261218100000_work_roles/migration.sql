BEGIN;

DO $$
BEGIN
  CREATE TYPE "WorkRole" AS ENUM ('DEVELOPER', 'QA');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "OrganizationMember"
  ADD COLUMN IF NOT EXISTS "workRoles" "WorkRole"[] DEFAULT ARRAY['DEVELOPER', 'QA']::"WorkRole"[];

ALTER TABLE "Organization"
  ADD COLUMN IF NOT EXISTS "qaRequiredForTests" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
