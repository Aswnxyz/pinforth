import { reportedOnSchema } from "@pinforth/shared";
import request from "supertest";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { waitForPendingMail } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { approvalSite, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";
import { widgetGuest, widgetRound } from "./widget-report-fixtures.js";

const data = (res) => res.body.data;
const issuePath = (site, number) => `${site.path}/issues/${number}`;
const reportedOn = ({ id, environmentId, label, createdAt }) => ({ id, environmentId, label, createdAt: createdAt.toISOString() });

function storeDeployment(environment, label, createdAt, id) {
  return prisma.deployment.create({ data: { environmentId: environment.id, label, createdAt, id } });
}

function previewEnvironment(site) {
  return prisma.environment.create({
    data: { projectId: site.project.id, name: "Preview", slug: "preview", url: "https://preview.example.com" },
  });
}

async function setupWidget(site) {
  const round = await widgetRound(site);
  return widgetGuest(site, round);
}

function expectPrivate(response, anchor) {
  expect(response.text).not.toMatch(/"reportedOn(?:DeploymentId)?"\s*:/);
  expect(response.text).not.toContain(anchor.id);
  expect(response.text).not.toContain(anchor.label);
}

beforeEach(resetDatabase);
afterAll(async () => {
  await waitForPendingMail();
  await prisma.$disconnect();
});

it("anchors widget feedback to the newest deployment of its own environment and keeps it through replays and edits", async () => {
  const site = await approvalSite();
  const preview = await previewEnvironment(site);
  const other = await approvalSite("other-agency");
  const time = new Date("2026-12-10T12:00:00.000Z");
  const anchor = await storeDeployment(site.environment, "Selected staging release", time, "10000000-0000-4000-8000-000000000002");
  await storeDeployment(site.environment, "Earlier ID at the same time", time, "10000000-0000-4000-8000-000000000001");
  await storeDeployment(site.environment, "Older release inserted later", new Date("2026-12-09T12:00:00.000Z"));
  await storeDeployment(preview, "Newer preview", new Date("2026-12-11T12:00:00.000Z"));
  await storeDeployment(other.environment, "Newer other workspace", new Date("2026-12-12T12:00:00.000Z"));
  const guest = await setupWidget(site);
  const feedback = { clientMutationId: "anchored-report" };
  const created = await guest.feedback(feedback).expect(201);
  const { issue } = data(created);
  expectPrivate(created, anchor);
  const path = issuePath(site, issue.number);
  const detail = async () => data(await site.owner.as("get", path).expect(200)).issue;
  expect(reportedOnSchema.parse((await detail()).reportedOn)).toEqual(reportedOn(anchor));
  expect(await prisma.issue.findUniqueOrThrow({ where: { id: issue.id } }))
    .toMatchObject({ reportedOnDeploymentId: anchor.id, environmentId: site.environment.id });

  await storeDeployment(site.environment, "New staging release", new Date("2026-12-13T12:00:00.000Z"));
  const retry = await guest.feedback(feedback).expect(200);
  expect(data(retry)).toEqual(data(created));
  expectPrivate(retry, anchor);
  const edited = await site.owner.as("patch", path).send({ environmentId: preview.id }).expect(200);
  expect(data(edited).issue).toMatchObject({ environment: { id: preview.id }, reportedOn: reportedOn(anchor) });
  expect((await detail()).reportedOn).toEqual(reportedOn(anchor));
  expect(await prisma.issue.count({ where: { projectId: site.project.id } })).toBe(1);

  await request(app).get(`/api/v1${path}`).expect(401);
  await other.owner.as("get", path).expect(404);
  const listing = await site.owner.as("get", `${site.path}/issues`).expect(200);
  expect(data(listing).issues).toContainEqual(expect.objectContaining({ id: issue.id }));
  expectPrivate(listing, anchor);
});

it("reads the reported deployment in the issue transaction", async () => {
  const site = await approvalSite();
  const guest = await setupWidget(site);
  const time = new Date("2026-12-10T12:00:00.000Z");
  let uncommittedDeployment;
  const runTransaction = prisma.$transaction.bind(prisma);
  const transaction = vi.spyOn(prisma, "$transaction").mockImplementationOnce((work, options) =>
    runTransaction(async (tx) => {
      uncommittedDeployment = await tx.deployment.create({
        data: { label: "Visible only inside this transaction", environmentId: site.environment.id, createdAt: time },
      });
      return work(tx);
    }, options)
  );

  try {
    const { issue } = data(await guest.feedback().expect(201));
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await prisma.issue.findUniqueOrThrow({ where: { id: issue.id } }))
      .toMatchObject({ reportedOnDeploymentId: uncommittedDeployment.id });
  } finally {
    transaction.mockRestore();
  }
});

it("leaves team-created and deployment-less reports null and rejects attempts to supply the field", async () => {
  const site = await approvalSite();
  const preview = await previewEnvironment(site);
  const guest = await setupWidget({ ...site, environment: preview });
  const input = { reportedOn: reportedOn(site.deployment), reportedOnDeploymentId: site.deployment.id };
  await guest.feedback(input).expect(400);
  const { issue: guestIssue } = data(await guest.feedback({ clientMutationId: "no-deployment-at-report" }).expect(201));
  const issues = `${site.path}/issues`;
  const dashboard = { title: "Team issue", environmentId: site.environment.id };
  await site.owner.as("post", issues).send({ ...dashboard, ...input }).expect(400);
  const { issue: dashboardIssue } = data(await site.owner.as("post", issues).send(dashboard).expect(201));
  expect(dashboardIssue.reportedOn).toBeNull();

  await storeDeployment(preview, "First preview deployment", new Date("2026-12-12T12:00:00.000Z"));
  await guest.feedback({ clientMutationId: "no-deployment-at-report" }).expect(200);
  for (const issue of [guestIssue, dashboardIssue]) {
    const path = issuePath(site, issue.number);
    await site.owner.as("patch", path).send({ title: "Edited", ...input }).expect(400);
    expect(data(await site.owner.as("get", path).expect(200)).issue.reportedOn).toBeNull();
    expect(await prisma.issue.findUniqueOrThrow({ where: { id: issue.id } })).toMatchObject({
      reportedOnDeploymentId: null,
    });
  }
});

it("keeps reported-on metadata out of client progress, public approvals and MCP", async () => {
  const site = await approvalSite();
  const guest = await setupWidget(site);
  const anchor = site.deployment;
  const reported = await guest.feedback().expect(201);
  const { issue } = data(reported);
  expectPrivate(reported, anchor);
  const candidate = await storeDeployment(site.environment, "Approval candidate", new Date("2026-12-01T12:00:00.000Z"));

  const reports = await guest.as("get", "/reports").expect(200);
  expect(data(reports).reports).toContainEqual(expect.objectContaining({ number: issue.number }));
  const report = await guest.as("get", `/reports/${issue.number}`).expect(200);
  expect(data(report).report.number).toBe(issue.number);
  const reply = await guest.reply(issue.number).expect(201);
  for (const response of [reports, report, reply]) expectPrivate(response, anchor);

  const approval = await site.owner.mutate("post", site.approvals, site.createInput({ deploymentId: candidate.id })).expect(201);
  const approvalView = await publicApproval("get", tokenFrom(approval)).expect(200);
  expect(data(approvalView).snapshot.issues).toContainEqual(expect.objectContaining({ number: issue.number, title: issue.title }));
  expectPrivate(approvalView, anchor);

  const agent = await site.owner.mutate("post", `${site.path}/agent-tokens`, { name: "Project agent" }).expect(201);
  const mcp = await request(app).post("/mcp")
    .set("Authorization", `Bearer ${data(agent).secret}`)
    .set("Accept", "application/json, text/event-stream")
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_issue", arguments: { number: issue.number } } })
    .expect(200);
  expect(mcp.body.result.structuredContent).toMatchObject({ number: issue.number, title: issue.title });
  expectPrivate(mcp, anchor);
  expect(data(await site.owner.as("get", issuePath(site, issue.number)).expect(200)).issue.reportedOn).toEqual(reportedOn(anchor));
});
