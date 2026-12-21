import { notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

export function getWorkspaceOverview(organizationId, memberId) {
  return prisma.$transaction(async (tx) => {
    // Recheck membership in the same snapshot used for the overview.
    const membership = await tx.organizationMember.findUnique({
      where: { id: memberId, organizationId },
      select: { id: true },
    });
    if (!membership) throw notFound("Organization not found");

    const rows = await tx.$queryRaw`
      WITH workspace_projects AS (
        SELECT id, name, slug FROM "Project" WHERE "organizationId" = ${organizationId}::uuid
      ),
      issue_counts AS (
        SELECT i."projectId",
          count(*)::int AS "open",
          (count(*) FILTER (WHERE i.priority IN ('HIGH', 'CRITICAL')))::int AS "highPriorityOpen",
          (count(*) FILTER (WHERE i.status = 'READY_FOR_VERIFICATION'))::int AS "waitingForTest",
          (count(*) FILTER (WHERE i."assigneeId" = ${memberId}::uuid))::int AS "assignedToMe"
        FROM "Issue" i
        JOIN workspace_projects p ON p.id = i."projectId"
        WHERE i.status IN ('NEW', 'IN_PROGRESS', 'READY_FOR_VERIFICATION')
        GROUP BY i."projectId"
      ),
      approval_counts AS (
        SELECT a."projectId", count(*)::int AS "awaitingApproval"
        FROM "ApprovalRequest" a
        JOIN workspace_projects p ON p.id = a."projectId"
        WHERE a.status = 'OPEN'
        GROUP BY a."projectId"
      ),
      latest_deployments AS (
        SELECT DISTINCT ON (e."projectId")
          e."projectId", e.name AS "environmentName", latest.label, latest."createdAt"
        FROM "Environment" e
        JOIN workspace_projects p ON p.id = e."projectId"
        CROSS JOIN LATERAL (
          SELECT d.id, d.label, d."createdAt"
          FROM "Deployment" d
          WHERE d."environmentId" = e.id
          ORDER BY d."createdAt" DESC, d.id DESC
          LIMIT 1
        ) latest
        ORDER BY e."projectId", latest."createdAt" DESC, latest.id DESC
      )
      SELECT p.id, p.name, p.slug,
        coalesce(i."open", 0) AS "open",
        coalesce(i."highPriorityOpen", 0) AS "highPriorityOpen",
        coalesce(i."waitingForTest", 0) AS "waitingForTest",
        coalesce(a."awaitingApproval", 0) AS "awaitingApproval",
        coalesce(i."assignedToMe", 0) AS "assignedToMe",
        d.label, d."environmentName", d."createdAt"
      FROM workspace_projects p
      LEFT JOIN issue_counts i ON i."projectId" = p.id
      LEFT JOIN approval_counts a ON a."projectId" = p.id
      LEFT JOIN latest_deployments d ON d."projectId" = p.id
      ORDER BY p.name, p.id
    `;

    const totals = { open: 0, highPriorityOpen: 0, waitingForTest: 0, awaitingApproval: 0, assignedToMe: 0 };
    const projects = rows.map(({ label, environmentName, createdAt, ...project }) => {
      totals.open += project.open;
      totals.highPriorityOpen += project.highPriorityOpen;
      totals.waitingForTest += project.waitingForTest;
      totals.awaitingApproval += project.awaitingApproval;
      totals.assignedToMe += project.assignedToMe;
      return {
        ...project,
        latestDeployment: createdAt === null ? null : { label, environmentName, createdAt: createdAt.toISOString() },
      };
    });
    return { totals, projects };
  }, { isolationLevel: "RepeatableRead" });
}
