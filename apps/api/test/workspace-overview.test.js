import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { workspaceOverviewSchema } from "@pinforth/shared";
import app from "../src/app.js";
import { waitForPendingMail } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { cookieValue, credentials, WEB_ORIGIN } from "./helpers.js";
import { resetDatabase } from "./reset-database.js";

const overviewPath = (id) => `/api/v1/organizations/${id}/overview`;
const zeroCounts = { open: 0, highPriorityOpen: 0, waitingForTest: 0, awaitingApproval: 0, assignedToMe: 0 };

async function account(name) {
  const res = await request(app).post("/api/v1/auth/signup").set("Origin", WEB_ORIGIN)
    .send(credentials({ name, email: `${name}@example.com` })).expect(201);
  await waitForPendingMail();
  const access = cookieValue(res, "pf_access");
  return {
    id: res.body.data.user.id,
    overview: (orgId) => request(app).get(overviewPath(orgId)).set("Cookie", `pf_access=${access}`),
  };
}

const workspace = (actor, slug) => prisma.organization.create({
  data: { name: slug, slug, members: { create: { userId: actor.id, role: "OWNER" } } },
  include: { members: true },
});
const join = (org, actor, role = "MEMBER") =>
  prisma.organizationMember.create({ data: { organizationId: org.id, userId: actor.id, role } });
const project = (org, name) => prisma.project.create({
  data: { organizationId: org.id, name, slug: name.toLowerCase() },
  select: { id: true, name: true, slug: true },
});
const environment = (site, name) => prisma.environment.create({
  data: { projectId: site.id, name, slug: name.toLowerCase(), url: "https://staging.example.com" },
});
const deployment = (env, label, createdAt, id) =>
  prisma.deployment.create({ data: { environmentId: env.id, label, createdAt, id } });
const issues = (site, rows) => prisma.issue.createMany({
  data: rows.map(([status, priority, assigneeId], index) => ({
    projectId: site.id, number: index + 1, title: `Issue ${index + 1}`, status, priority, assigneeId,
  })),
});
const approval = (site, env, release, input = {}) => prisma.approvalRequest.create({
  data: {
    projectId: site.id,
    environmentId: env.id,
    deploymentId: release.id,
    snapshot: {},
    approverName: "Client",
    approverEmail: "client@example.com",
    expiresAt: new Date(Date.now() + 60_000),
    tokenHash: randomBytes(32).toString("hex"),
    clientMutationId: randomUUID(),
    createPayloadHash: randomBytes(32).toString("hex"),
    ...input,
  },
});

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

it("returns exact grouped counts and latest deployments for each sorted project, scoped to the caller", async () => {
  const owner = await account("owner");
  const teammate = await account("teammate");
  const org = await workspace(owner, "agency");
  const mine = org.members[0].id;
  const theirs = (await join(org, teammate)).id;
  const zeta = await project(org, "Zeta");
  const empty = await project(org, "Beta");
  const alpha = await project(org, "Alpha");
  await environment(empty, "Empty");
  const staging = await environment(alpha, "Staging");
  const preview = await environment(alpha, "Preview");
  const production = await environment(zeta, "Production");
  const recentTime = new Date("2026-01-03T12:00:00Z");
  const oldTime = new Date("2026-01-02T12:00:00Z");
  const staged = await deployment(staging, "Same time, lower ID", recentTime, "10000000-0000-4000-8000-000000000001");
  const latest = await deployment(preview, "v2", recentTime, "10000000-0000-4000-8000-000000000002");
  await deployment(preview, "Older preview inserted later", oldTime);
  const zetaRelease = await deployment(production, "v1", oldTime);

  // Expired OPEN requests still count. The other statuses are excluded even
  // when their links have not expired.
  await approval(alpha, staging, staged, { expiresAt: new Date(0) });
  const live = await approval(alpha, preview, latest);
  await approval(zeta, production, zetaRelease);
  await approval(alpha, staging, staged, { status: "APPROVED" });
  await approval(alpha, staging, staged, { status: "CHANGES_REQUESTED" });
  await approval(alpha, staging, staged, { status: "WITHDRAWN", withdrawnAt: oldTime });
  await approval(alpha, preview, latest, { status: "SUPERSEDED", supersededAt: oldTime, supersededByRequestId: live.id });

  await issues(alpha, [
    ["NEW", "HIGH", mine],
    ["NEW", "MEDIUM", theirs],
    ["IN_PROGRESS", "CRITICAL", mine],
    ["IN_PROGRESS", "LOW"],
    ["READY_FOR_VERIFICATION", "HIGH", theirs],
    ["READY_FOR_VERIFICATION", "MEDIUM", mine],
    ["VERIFIED", "CRITICAL", mine],
    ["CLOSED", "HIGH", theirs],
  ]);
  await issues(zeta, [
    ["NEW", "LOW", mine],
    ["READY_FOR_VERIFICATION", "CRITICAL", theirs],
    ["CLOSED", "MEDIUM", mine],
  ]);

  // An account with access to both tenants still sees a single workspace at a time.
  const otherOrg = await workspace(owner, "other");
  const otherAlpha = await project(otherOrg, "Alpha");
  const foreignEnv = await environment(otherAlpha, "Foreign");
  const foreignRelease = await deployment(foreignEnv, "Foreign release", new Date("2026-02-01"));
  await approval(otherAlpha, foreignEnv, foreignRelease);
  await issues(otherAlpha, [["READY_FOR_VERIFICATION", "CRITICAL", otherOrg.members[0].id]]);

  const response = await owner.overview(org.id).expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body.success).toBe(true);
  const data = workspaceOverviewSchema.parse(response.body.data);
  expect(data).toEqual({
    totals: { open: 8, highPriorityOpen: 4, waitingForTest: 3, awaitingApproval: 3, assignedToMe: 4 },
    projects: [
      {
        ...alpha, open: 6, highPriorityOpen: 3, waitingForTest: 2, awaitingApproval: 2, assignedToMe: 3,
        latestDeployment: { label: "v2", environmentName: "Preview", createdAt: recentTime.toISOString() },
      },
      { ...empty, ...zeroCounts, latestDeployment: null },
      {
        ...zeta, open: 2, highPriorityOpen: 1, waitingForTest: 1, awaitingApproval: 1, assignedToMe: 1,
        latestDeployment: { label: "v1", environmentName: "Production", createdAt: oldTime.toISOString() },
      },
    ],
  });

  const teammateData = (await teammate.overview(org.id).expect(200)).body.data;
  expect(teammateData).toEqual({
    totals: { ...data.totals, assignedToMe: 3 },
    projects: data.projects.map((row, index) => ({ ...row, assignedToMe: [2, 0, 1][index] })),
  });
  const foreignData = (await owner.overview(otherOrg.id).expect(200)).body.data;
  expect(foreignData).toEqual({
    totals: { open: 1, highPriorityOpen: 1, waitingForTest: 1, awaitingApproval: 1, assignedToMe: 1 },
    projects: [{
      ...otherAlpha, open: 1, highPriorityOpen: 1, waitingForTest: 1, awaitingApproval: 1, assignedToMe: 1,
      latestDeployment: { label: foreignRelease.label, environmentName: foreignEnv.name, createdAt: foreignRelease.createdAt.toISOString() },
    }],
  });
});

it("requires membership and returns zero totals for a workspace with no projects", async () => {
  const owner = await account("owner");
  const admin = await account("admin");
  const outsider = await account("outsider");
  const org = await workspace(owner, "empty");
  await join(org, admin, "ADMIN");

  await request(app).get(overviewPath(org.id)).expect(401);
  const denied = await outsider.overview(org.id).expect(404);
  expect((await outsider.overview(randomUUID()).expect(404)).body).toEqual(denied.body);
  expect((await outsider.overview("invalid-id").expect(404)).body).toEqual(denied.body);
  for (const actor of [owner, admin]) {
    expect((await actor.overview(org.id).expect(200)).body.data).toEqual({ totals: zeroCounts, projects: [] });
  }
});

it("keeps the overview on one repeatable snapshot while issues and deployments change", async () => {
  const owner = await account("owner");
  const org = await workspace(owner, "snapshot");
  const site = await project(org, "Site");
  const env = await environment(site, "Staging");
  const time = new Date("2026-01-03T12:00:00Z");
  const runTransaction = prisma.$transaction.bind(prisma);
  const transaction = vi.spyOn(prisma, "$transaction").mockImplementationOnce((read, options) =>
    runTransaction(async (tx) => {
      const [{ transaction_isolation }] = await tx.$queryRaw`SHOW transaction_isolation`;
      expect(transaction_isolation).toBe("repeatable read");
      // Establish the snapshot before a separate connection commits new values.
      await tx.project.count({ where: { organizationId: org.id } });
      await issues(site, [["NEW", "HIGH", org.members[0].id]]);
      await deployment(env, "New release", time);
      return read(tx);
    }, options)
  );
  try {
    const before = await owner.overview(org.id).expect(200);
    expect(before.body.data).toEqual({
      totals: zeroCounts,
      projects: [{ ...site, ...zeroCounts, latestDeployment: null }],
    });
    expect(transaction).toHaveBeenCalledTimes(1);
  } finally {
    transaction.mockRestore();
  }

  const updated = { ...zeroCounts, open: 1, highPriorityOpen: 1, assignedToMe: 1 };
  expect((await owner.overview(org.id).expect(200)).body.data).toEqual({
    totals: updated,
    projects: [{
      ...site, ...updated,
      latestDeployment: { label: "New release", environmentName: env.name, createdAt: time.toISOString() },
    }],
  });
});

it("rechecks membership within the overview transaction", async () => {
  const owner = await account("owner");
  const teammate = await account("teammate");
  const org = await workspace(owner, "agency");
  const membership = await join(org, teammate);
  const notFound = await teammate.overview(randomUUID()).expect(404);

  const runTransaction = prisma.$transaction.bind(prisma);
  const transaction = vi.spyOn(prisma, "$transaction").mockImplementationOnce(async (read, options) => {
    await prisma.organizationMember.delete({ where: { id: membership.id } });
    return runTransaction(read, options);
  });
  try {
    expect((await teammate.overview(org.id).expect(404)).body).toEqual(notFound.body);
    expect(transaction).toHaveBeenCalledTimes(1);
  } finally {
    transaction.mockRestore();
  }
});
