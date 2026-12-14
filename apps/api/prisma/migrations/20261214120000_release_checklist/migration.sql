BEGIN;

CREATE TABLE "ChecklistItem" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),
    "required" BOOLEAN NOT NULL DEFAULT true,
    "visibleToClient" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL,
    "archivedAt" TIMESTAMPTZ(3),
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ChecklistItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ChecklistItem_title_check" CHECK (length(btrim("title")) > 0),
    CONSTRAINT "ChecklistItem_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ChecklistItem_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "ChecklistCheck" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "deploymentId" UUID NOT NULL,
    "checkedById" UUID,
    "checkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" VARCHAR(1000),
    "copiedFromDeploymentId" UUID,
    "uncheckedAt" TIMESTAMPTZ(3),
    "uncheckedById" UUID,

    CONSTRAINT "ChecklistCheck_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ChecklistCheck_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "ChecklistItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ChecklistCheck_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ChecklistCheck_checkedById_fkey" FOREIGN KEY ("checkedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ChecklistCheck_copiedFromDeploymentId_fkey" FOREIGN KEY ("copiedFromDeploymentId") REFERENCES "Deployment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ChecklistCheck_uncheckedById_fkey" FOREIGN KEY ("uncheckedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "ChecklistItem_projectId_idx" ON "ChecklistItem"("projectId");
CREATE UNIQUE INDEX "ChecklistItem_active_position_key"
    ON "ChecklistItem"("projectId", "position") WHERE "archivedAt" IS NULL;

CREATE INDEX "ChecklistCheck_itemId_deploymentId_idx" ON "ChecklistCheck"("itemId", "deploymentId");
CREATE INDEX "ChecklistCheck_deploymentId_idx" ON "ChecklistCheck"("deploymentId");
CREATE INDEX "ChecklistCheck_copiedFromDeploymentId_idx" ON "ChecklistCheck"("copiedFromDeploymentId");
CREATE UNIQUE INDEX "ChecklistCheck_active_tick_key"
    ON "ChecklistCheck"("itemId", "deploymentId") WHERE "uncheckedAt" IS NULL;

COMMIT;
