import { readinessGroups } from "@pinforth/shared";
import { AppError, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { evaluateChecklist } from "../checklists/checklists.service.js";

export const environmentSummarySelect = { id: true, name: true, slug: true, url: true };
export const deploymentSummarySelect = { id: true, environmentId: true, label: true, url: true, createdAt: true };
export const newestFirst = [{ createdAt: "desc" }, { id: "desc" }];
export const toDeploymentSummary = (deployment) => ({
  ...deployment,
  createdAt: deployment.createdAt.toISOString(),
});

export async function evaluateReadiness(tx, projectId, environmentId, deploymentId) {
  const environment = await tx.environment.findFirst({
    where: { id: environmentId, projectId },
    select: environmentSummarySelect,
  });
  if (!environment) throw notFound("Environment not found");

  const deployment = await tx.deployment.findFirst({
    where: { id: deploymentId, environment: { projectId } },
    select: deploymentSummarySelect,
  });
  if (!deployment) throw notFound("Deployment not found");
  if (deployment.environmentId !== environment.id) {
    throw new AppError(409, "DEPLOYMENT_ENVIRONMENT_MISMATCH", "The deployment is recorded for another environment");
  }

  const latestDeployment = await tx.deployment.findFirst({
    where: { environmentId },
    orderBy: newestFirst,
    select: deploymentSummarySelect,
  });

  // The lateral lookup uses the (issueId, attemptNumber) unique index and reads
  // one attempt per issue regardless of how much older history each has.
  const rows = await tx.$queryRaw`
    SELECT i.id, i.number, i.title, i."environmentId", i.status, i.priority, i."closeReason",
           f.id AS "fixId", f."attemptNumber", f."deploymentId" AS "fixDeploymentId", f."withdrawnAt",
           v.id AS "verificationId", v.result, v."deploymentId" AS "verifiedDeploymentId"
    FROM "Issue" i
    LEFT JOIN LATERAL (
      SELECT id, "attemptNumber", "deploymentId", "withdrawnAt"
      FROM "FixSubmission" WHERE "issueId" = i.id
      ORDER BY "attemptNumber" DESC LIMIT 1
    ) f ON TRUE
    LEFT JOIN "Verification" v ON v."fixSubmissionId" = f.id AND v."issueId" = i.id
    WHERE i."projectId" = ${projectId}::uuid
      AND (i."environmentId" = ${environmentId}::uuid OR i."environmentId" IS NULL)
    ORDER BY i.number ASC
  `;
  const groups = Object.fromEntries(readinessGroups.map((group) => [group, []]));
  const unscopedIssues = [];
  const blockingIssues = [];
  const issues = rows.map((row) => {
    const issue = toReadinessIssue(row, deployment.id);
    if (issue.environmentId) groups[issue.group].push(issue);
    else unscopedIssues.push(issue);
    if (issue.blocking) {
      blockingIssues.push({ id: issue.id, number: issue.number, environmentId: issue.environmentId });
    }
    return issue;
  });

  const { checklist, baseline: checklistBaseline } = await evaluateChecklist(tx, projectId, deployment.id);
  return {
    issues,
    checklistBaseline,
    readiness: {
      environment,
      deployment: toDeploymentSummary(deployment),
      latestDeployment: toDeploymentSummary(latestDeployment),
      hasNewerDeployment: latestDeployment.id !== deployment.id,
      groups,
      counts: Object.fromEntries(readinessGroups.map((group) => [group, groups[group].length])),
      unscopedIssues,
      totalBlockingIssues: blockingIssues.length,
      checklist,
      totalBlockers: blockingIssues.length + checklist.missingRequired,
      blockingIssues,
      calculatedAt: new Date().toISOString(),
    },
  };
}

function toReadinessIssue(row, deploymentId) {
  const { id, number, title, environmentId, status, priority, closeReason } = row;
  const group = classifyIssue(row, deploymentId);
  return {
    id, number, title, environmentId, status, priority, closeReason, group,
    blocking: (priority === "HIGH" || priority === "CRITICAL") &&
      ["UNRESOLVED", "AWAITING_VERIFICATION", "NEEDS_REVERIFICATION"].includes(group),
    latestAttempt: row.fixId ? {
      id: row.fixId,
      attemptNumber: row.attemptNumber,
      deploymentId: row.fixDeploymentId,
      withdrawnAt: row.withdrawnAt?.toISOString() ?? null,
      verification: row.verificationId ? {
        id: row.verificationId,
        result: row.result,
        deploymentId: row.verifiedDeploymentId,
      } : null,
    } : null,
  };
}

function classifyIssue(issue, deploymentId) {
  if (issue.status === "CLOSED" && issue.closeReason !== "RESOLVED") {
    return "CLOSED_WITHOUT_RESOLUTION";
  }
  if (issue.status === "VERIFIED" || issue.status === "CLOSED") {
    return issue.environmentId && !issue.withdrawnAt && issue.result === "PASS" &&
      issue.verifiedDeploymentId === deploymentId
      ? "VERIFIED_ON_DEPLOYMENT"
      : "NEEDS_REVERIFICATION";
  }
  if (issue.status === "READY_FOR_VERIFICATION" && issue.fixId &&
      !issue.withdrawnAt && !issue.verificationId) {
    return "AWAITING_VERIFICATION";
  }
  return "UNRESOLVED";
}

export async function getReadiness(projectId, environmentId, deploymentId) {
  return prisma.$transaction(async (tx) => {
    const { readiness } = await evaluateReadiness(tx, projectId, environmentId, deploymentId);
    return readiness;
  }, { isolationLevel: "RepeatableRead" });
}
