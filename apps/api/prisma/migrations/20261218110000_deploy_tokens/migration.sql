BEGIN;

-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN     "createdByTokenId" UUID,
ADD COLUMN     "createdByTokenName" VARCHAR(80);

ALTER TABLE "Deployment" ADD CONSTRAINT "Deployment_recordedBy_check" CHECK (
    ("createdById" IS NULL OR ("createdByTokenId" IS NULL AND "createdByTokenName" IS NULL))
    AND ("createdByTokenId" IS NULL OR "createdByTokenName" IS NOT NULL)
);

-- CreateTable
CREATE TABLE "DeployToken" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "environmentId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "createdById" UUID,
    "revokedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "lastUsedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DeployToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeployToken_tokenHash_key" ON "DeployToken"("tokenHash");

-- CreateIndex
CREATE INDEX "DeployToken_environmentId_createdAt_id_idx" ON "DeployToken"("environmentId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "DeployToken_environmentId_revokedAt_expiresAt_idx" ON "DeployToken"("environmentId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "DeployToken_organizationId_idx" ON "DeployToken"("organizationId");

-- CreateIndex
CREATE INDEX "DeployToken_projectId_idx" ON "DeployToken"("projectId");

-- CreateIndex
CREATE INDEX "DeployToken_createdById_idx" ON "DeployToken"("createdById");

-- CreateIndex
CREATE INDEX "DeployToken_revokedById_idx" ON "DeployToken"("revokedById");

-- CreateIndex
CREATE INDEX "Deployment_createdByTokenId_idx" ON "Deployment"("createdByTokenId");

-- AddForeignKey
ALTER TABLE "Deployment" ADD CONSTRAINT "Deployment_createdByTokenId_fkey" FOREIGN KEY ("createdByTokenId") REFERENCES "DeployToken"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeployToken" ADD CONSTRAINT "DeployToken_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeployToken" ADD CONSTRAINT "DeployToken_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeployToken" ADD CONSTRAINT "DeployToken_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeployToken" ADD CONSTRAINT "DeployToken_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeployToken" ADD CONSTRAINT "DeployToken_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
