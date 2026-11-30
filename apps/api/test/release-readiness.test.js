import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { approvalActor, approvalSite } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

async function attempt(issue, attemptNumber, deployment, verification = null, withdrawnAt = null) {
  const fix = await prisma.fixSubmission.create({
    data: { issueId: issue.id, attemptNumber, deploymentId: deployment.id, clientMutationId: randomUUID(), withdrawnAt },
  });
  if (verification) {
    await prisma.verification.create({
      data: {
        issueId: issue.id, fixSubmissionId: fix.id, result: verification.result,
        deploymentId: verification.deployment.id, clientMutationId: randomUUID(),
      },
    });
  }
  return fix;
}

it("classifies current attempts against the selected deployment and orders scoped and unscoped blockers", async () => {
  const site = await approvalSite();
  const { deployment, environment } = site;
  const newest = await prisma.deployment.create({
    data: { label: "v2", environmentId: environment.id, createdAt: new Date("2026-11-30T10:30:00.000Z") },
  });
  const member = await approvalActor("member@example.com", {
    organizationId: site.org.id, role: "MEMBER", verified: false,
  });

  await attempt(await site.issue(1, { status: "VERIFIED", priority: "HIGH" }), 1, deployment, { result: "PASS", deployment });
  await attempt(await site.issue(2, { status: "CLOSED", closeReason: "RESOLVED", priority: "CRITICAL" }),
    1, deployment, { result: "PASS", deployment });
  const resolvedElsewhere = await site.issue(3, { status: "CLOSED", closeReason: "RESOLVED", priority: "HIGH" });
  await attempt(resolvedElsewhere, 1, deployment, { result: "PASS", deployment: newest });
  const failedLatest = await site.issue(4, { status: "VERIFIED", priority: "LOW" });
  await attempt(failedLatest, 1, deployment, { result: "PASS", deployment });
  const lastFix = await attempt(failedLatest, 2, newest, { result: "FAIL", deployment: newest });
  await site.issue(5, { status: "VERIFIED", priority: "MEDIUM" });
  await attempt(await site.issue(6, { status: "READY_FOR_VERIFICATION", priority: "CRITICAL" }), 1, newest);
  await site.issue(7, { status: "NEW", priority: "MEDIUM" });
  await site.issue(8, { status: "IN_PROGRESS", priority: "HIGH" });
  for (const [index, reason] of ["WONT_FIX", "DUPLICATE", "NOT_A_BUG", "OTHER"].entries()) {
    await site.issue(9 + index, { status: "CLOSED", closeReason: reason, priority: "CRITICAL" });
  }
  const unscoped = await site.issue(13, { environmentId: null, priority: "CRITICAL" });
  await site.issue(14, { environmentId: null, priority: "LOW" });
  await attempt(await site.issue(15, { status: "READY_FOR_VERIFICATION" }), 1, deployment, null, new Date());
  const otherEnvironment = await prisma.environment.create({
    data: { projectId: site.project.id, slug: "other", name: "Other", url: "https://other.example.com" },
  });
  await site.issue(16, { environmentId: otherEnvironment.id, priority: "CRITICAL" });

  const res = await member.as("get", site.readiness).query({ deploymentId: deployment.id }).expect(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  const readiness = res.body.data;
  expect(readiness).toMatchObject({
    deployment: { id: deployment.id, label: "v1" },
    latestDeployment: { id: newest.id, label: "v2" },
    environment: { id: environment.id, name: "Staging" },
    hasNewerDeployment: true,
    counts: {
      VERIFIED_ON_DEPLOYMENT: 2, NEEDS_REVERIFICATION: 3, AWAITING_VERIFICATION: 1,
      UNRESOLVED: 3, CLOSED_WITHOUT_RESOLUTION: 4,
    },
    totalBlockingIssues: 4,
    calculatedAt: expect.any(String),
  });
  expect(readiness.blockingIssues.map(({ number }) => number)).toEqual([3, 6, 8, 13]);
  expect(readiness.blockingIssues.at(-1)).toEqual({ id: unscoped.id, number: 13, environmentId: null });
  expect(readiness.unscopedIssues.map(({ number }) => number)).toEqual([13, 14]);
  expect(readiness.groups.NEEDS_REVERIFICATION[1].latestAttempt).toMatchObject({
    id: lastFix.id, attemptNumber: 2, verification: { result: "FAIL", deploymentId: newest.id },
  });

  const latest = await member.as("get", site.readiness).query({ deploymentId: newest.id }).expect(200);
  expect(latest.body.data.hasNewerDeployment).toBe(false);
  expect(latest.body.data.groups.VERIFIED_ON_DEPLOYMENT.map(({ number }) => number)).toEqual([3]);
  expect(latest.body.data.groups.NEEDS_REVERIFICATION.map(({ number }) => number)).toEqual([1, 2, 4, 5]);
});

it("hides foreign environments and deployments and reports an in-project mismatch", async () => {
  const site = await approvalSite();
  const foreign = await approvalSite("foreign");
  const other = await prisma.environment.create({
    data: { projectId: site.project.id, name: "Preview", slug: "preview", url: "https://preview.example.com" },
  });
  const otherDeployment = await prisma.deployment.create({ data: { environmentId: other.id, label: "v1" } });
  await site.owner.as("get", site.readiness).expect(400);
  await foreign.owner.as("get", site.readiness).query({ deploymentId: site.deployment.id }).expect(404);
  await site.owner.as("get", site.readiness.replace(site.environment.id, foreign.environment.id))
    .query({ deploymentId: site.deployment.id }).expect(404);
  await site.owner.as("get", site.readiness).query({ deploymentId: foreign.deployment.id }).expect(404);
  const mismatch = await site.owner.as("get", site.readiness).query({ deploymentId: otherDeployment.id }).expect(409);
  expect(mismatch.body.code).toBe("DEPLOYMENT_ENVIRONMENT_MISMATCH");
});
