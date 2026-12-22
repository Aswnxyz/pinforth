import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import request from "supertest";
import { afterAll, beforeEach, expect, it } from "vitest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { hashToken } from "../src/modules/auth/tokens.js";
import { approvalActor, approvalSite, decisionInput, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

const create = (site, body = site.createInput(), actor = site.owner) => actor.mutate("post", site.approvals, body);
const load = (site, id) => site.owner.as("get", `${site.approvals}/${id}`);
const act = (site, id, operation, actor = site.owner) => actor.mutate("post", `${site.approvals}/${id}/${operation}`);
const count = async (site, actor = site.owner) =>
  (await actor.as("get", site.count).expect(200)).body.data.awaitingApprovalCount;

async function createOpen(site, body) {
  const response = await create(site, body).expect(201);
  return { approval: response.body.data.request, token: tokenFrom(response), response };
}

it("enforces organization, manager, verified email and expected-actor permissions", async () => {
  const site = await approvalSite();
  const foreign = await approvalSite("foreign");
  const { organizationId } = site.project;
  const admin = await approvalActor("admin@example.com", { organizationId, role: "ADMIN" });
  const member = await approvalActor("member@example.com", { organizationId, role: "MEMBER", verified: false });
  const unverified = await approvalActor("unverified@example.com", { organizationId, role: "ADMIN", verified: false });
  const body = site.createInput();

  await request(app).get(`/api/v1${site.approvals}`).expect(401);
  await member.as("get", site.approvals).expect(200);
  await create(site, body, member).expect(403);
  expect((await create(site, body, unverified).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  expect((await site.owner.as("post", site.approvals).send(body).expect(400)).body.details[0].path)
    .toBe("X-Pinforth-Expected-Actor");
  const staleActor = await site.owner.as("post", site.approvals)
    .set("X-Pinforth-Expected-Actor", admin.id).send(body).expect(409);
  expect(staleActor.body.code).toBe("AUTH_ACTOR_MISMATCH");
  await foreign.owner.as("get", site.approvals).expect(404);
  await foreign.owner.as("get", site.count).expect(404);
  await create(site, { ...body, environmentId: foreign.environment.id }).expect(404);
  await create(site, { ...body, deploymentId: foreign.deployment.id }).expect(404);
  await site.owner.as("get", site.approvals).query({ environmentId: foreign.environment.id }).expect(404);
  await create(site, { ...body, status: "APPROVED" }).expect(400);

  const approval = (await create(site, body, admin).expect(201)).body.data.request;
  expect(approval.createdById).toBe(admin.id);
  await member.as("get", `${site.approvals}/${approval.id}`).expect(200);
  await act(site, approval.id, "withdraw", member).expect(403);
  await act(site, approval.id, "link", unverified).expect(403);
  await load(foreign, approval.id).expect(404);
  await act(foreign, approval.id, "withdraw").expect(404);
  await act(foreign, approval.id, "link").expect(404);
  await create(foreign, foreign.createInput({ supersedeRequestId: approval.id })).expect(404);
  await load(site, "not-a-uuid").expect(404);
  expect(await count(site, member)).toBe(1);
  expect(await count(foreign)).toBe(0);
});

it("requires both blocker acknowledgement fields and freezes an explicit client allowlist", async () => {
  const site = await approvalSite();
  const hidden = await site.issue(1, { priority: "CRITICAL", title: "PRIVATE-HIDDEN-TITLE" });
  await site.issue(2, { environmentId: null, priority: "HIGH", title: "PRIVATE-UNSCOPED-TITLE" });
  const visible = await site.issue(3, {
    title: "Visible title", description: "PRIVATE-ISSUE-DESCRIPTION",
    context: { selector: "PRIVATE-SELECTOR" }, guestEmail: "PRIVATE-GUEST-EMAIL",
  });
  const removed = await site.issue(4, { title: "Removed later", status: "CLOSED", closeReason: "DUPLICATE" });
  await prisma.issueComment.createMany({ data: [
    { issueId: visible.id, body: "PRIVATE-INTERNAL-COMMENT", visibility: "INTERNAL" },
    { issueId: visible.id, body: "PRIVATE-DELETED-COMMENT", deletedAt: new Date() },
  ] });
  await prisma.environment.update({
    where: { id: site.environment.id }, data: { url: "https://staging.example.com/path?key=PRIVATE-URL-QUERY#PRIVATE-URL-FRAGMENT" },
  });
  const input = site.createInput({ hiddenIssueIds: [hidden.id], message: " Review checkout. " });
  for (const fields of [{}, { blockersAcknowledged: true, blockerNote: "  " }, { blockerNote: "PRIVATE-BLOCKER-NOTE" }]) {
    const response = await create(site, { ...input, ...fields }).expect(409);
    expect(response.body.code).toBe("APPROVAL_BLOCKERS_UNACKNOWLEDGED");
  }
  expect(await prisma.approvalRequest.count()).toBe(0);

  const { approval, token, response } = await createOpen(site, {
    ...input, hiddenIssueIds: [hidden.id.toUpperCase(), hidden.id], blockersAcknowledged: true,
    blockerNote: "PRIVATE-BLOCKER-NOTE",
  });
  const stored = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } });
  const approver = await prisma.approvalApprover.findUniqueOrThrow({ where: { id: approval.approvers[0].id } });
  expect(approver.tokenHash).toBe(hashToken(token));
  expect(stored.tokenHash).toBeNull();
  expect(stored.snapshot.baseline.map(({ id }) => id)).toContain(hidden.id);
  expect(stored.hiddenIssueIds).toEqual([hidden.id]);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(token).toMatch(/^pf_ap_[\w-]{43}$/);
  expect(new URL(response.body.data.link).origin).toBe(new URL(env.APP_URL).origin);
  expect(new URL(response.body.data.link).pathname).toBe("/approve");
  expect(new Date(approval.expiresAt).getTime() - new Date(approval.createdAt).getTime()).toBe(7 * 24 * 3600 * 1000);
  expect(approval.snapshot).toEqual({
    version: 2,
    projectName: "Client Website",
    environmentName: "Staging",
    deployment: { label: "v1", url: "https://staging.example.com/path", recordedAt: "2026-11-29T10:30:00.000Z" },
    message: "Review checkout.",
    issues: [
      { number: 3, title: "Visible title", state: "OPEN" },
      { number: 4, title: "Removed later", state: "CLOSED" },
    ],
    checklist: [],
    hasBlockers: true,
    createdAt: approval.createdAt,
  });

  await prisma.issue.update({ where: { id: hidden.id }, data: { priority: "LOW", status: "IN_PROGRESS", environmentId: null } });
  await prisma.issue.update({ where: { id: visible.id }, data: { title: "Updated title" } });
  await prisma.issue.delete({ where: { id: removed.id } });
  const added = await site.issue(5);
  const newest = await prisma.deployment.create({
    data: { environmentId: site.environment.id, label: "v2", createdAt: new Date("2026-11-30T10:30:00.000Z") },
  });
  await prisma.environment.update({ where: { id: site.environment.id }, data: { url: "https://updated.example.com" } });

  const detail = (await load(site, approval.id).expect(200)).body.data;
  expect(detail.request.snapshot).toEqual(approval.snapshot);
  expect(detail.comparison).toMatchObject({
    changedIssues: [
      { before: { id: hidden.id, priority: "CRITICAL" }, current: { id: hidden.id, priority: "LOW", environmentId: null } },
      { before: { id: visible.id, title: "Visible title" }, current: { id: visible.id, title: "Updated title" } },
    ],
    newIssues: [{ id: added.id }],
    removedIssues: [{ id: removed.id }],
    hasNewerDeployment: true,
    latestDeployment: { id: newest.id },
  });
  const current = await publicApproval("get", token).expect(200);
  expect(current.headers["cache-control"]).toBe("no-store");
  expect(current.body).toEqual({
    success: true, data: {
      status: "OPEN", expiresAt: approval.expiresAt, snapshot: approval.snapshot, decision: null,
      approvers: [{ name: approval.approverName, isYou: true, decision: null, onBehalf: false }],
    },
  });
  expect(current.text).not.toMatch(/PRIVATE-|tokenHash|baseline|ipAddress|userAgent|hiddenIssueIds|approverEmail/);
  for (const body of [response.body, detail, (await site.owner.as("get", site.approvals)).body, current.body]) {
    expect(JSON.stringify(body)).not.toContain(approver.tokenHash);
  }
  expect((await prisma.approvalRequest.findUnique({ where: { id: approval.id } })).snapshot).toEqual(stored.snapshot);
});

it("maintains one OPEN request, normalizes retries and atomically supersedes an explicit target", async () => {
  const site = await approvalSite();
  const issue = await site.issue(1);
  const input = site.createInput({
    approverName: "  Client Reviewer  ", approverEmail: " REVIEWER@example.com ",
    hiddenIssueIds: [issue.id, issue.id.toUpperCase()], message: " ",
  });
  const { approval, token } = await createOpen(site, input);
  const replay = await create(site, { ...input, hiddenIssueIds: [issue.id], message: null, approverName: "Client Reviewer" }).expect(200);
  expect(replay.body.data).toEqual({ request: approval, links: [], link: null, linkEmail: null });
  expect((await create(site, { ...input, message: "Changed" }).expect(409)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  expect((await create(site).expect(409)).body.code).toBe("APPROVAL_ALREADY_OPEN");

  const replacementInput = site.createInput({ supersedeRequestId: approval.id });
  const { approval: replacement } = await createOpen(site, replacementInput);
  const original = (await load(site, approval.id).expect(200)).body.data.request;
  expect(original).toMatchObject({
    status: "SUPERSEDED", supersededByRequestId: replacement.id, supersededById: site.owner.id,
    supersededAt: expect.any(String), snapshot: approval.snapshot,
  });
  expect((await create(site, replacementInput).expect(200)).body.data.link).toBeNull();
  expect((await create(site, site.createInput({ supersedeRequestId: approval.id })).expect(409)).body.code).toBe("APPROVAL_NOT_OPEN");
  expect((await publicApproval("get", token).expect(200)).body.data).toEqual({ status: "SUPERSEDED" });
  await publicApproval("post", token, decisionInput()).expect(409);
  await act(site, approval.id, "withdraw").expect(409);
  expect(await prisma.approvalRequest.count()).toBe(2);
  expect(await count(site)).toBe(1);
});

it("freezes the recorded deployment destination and keeps later QA private and deployment-scoped", async () => {
  const site = await approvalSite();
  const candidate = await prisma.deployment.create({
    data: {
      environmentId: site.environment.id, label: "v2", url: "https://candidate.example.com/checkout",
      createdAt: new Date("2026-11-30T10:30:00.000Z"),
    },
  });
  const issue = await site.issue(1, { status: "READY_FOR_VERIFICATION" });
  const fix = await prisma.fixSubmission.create({
    data: {
      issueId: issue.id, deploymentId: candidate.id, attemptNumber: 1,
      clientMutationId: randomUUID(), note: "PRIVATE-FIX-NOTE",
    },
  });
  const { approval, token } = await createOpen(site, site.createInput({ deploymentId: candidate.id }));
  expect(approval.snapshot).toMatchObject({
    deployment: { url: candidate.url }, issues: [{ state: "WAITING_FOR_RETEST" }],
  });
  const verification = await prisma.verification.create({
    data: {
      issueId: issue.id, fixSubmissionId: fix.id, deploymentId: candidate.id, result: "PASS",
      clientMutationId: randomUUID(), note: "PRIVATE-QA-NOTE",
    },
  });
  await prisma.issue.update({ where: { id: issue.id }, data: { status: "VERIFIED" } });
  const detail = (await load(site, approval.id).expect(200)).body.data;
  expect(detail.comparison.changedIssues).toMatchObject([{
    before: { group: "AWAITING_VERIFICATION" },
    current: { group: "VERIFIED_ON_DEPLOYMENT", latestAttempt: { verification: { id: verification.id } } },
  }]);
  const decided = await publicApproval("post", token, decisionInput()).expect(201);
  const later = await prisma.deployment.create({
    data: { environmentId: site.environment.id, label: "v3", createdAt: new Date("2026-12-01T10:30:00.000Z") },
  });
  const current = await publicApproval("get", token).expect(200);
  expect(current.body.data).toMatchObject({ status: "APPROVED", snapshot: approval.snapshot, decision: decided.body.data.decision });
  expect(current.text).not.toContain("PRIVATE-");
  const laterReadiness = await site.owner.as("get", site.readiness).query({ deploymentId: later.id }).expect(200);
  expect(laterReadiness.body.data.groups.NEEDS_REVERIFICATION).toMatchObject([{ id: issue.id }]);
  expect((await prisma.approvalRequest.findUnique({ where: { id: approval.id } })).deploymentId).toBe(candidate.id);
});

it("serializes competing and duplicate creates", async () => {
  const site = await approvalSite();
  const input = site.createInput();
  const duplicate = await Promise.all([create(site, input), create(site, input)]);
  expect(duplicate.map(({ status }) => status).sort()).toEqual([200, 201]);
  expect(new Set(duplicate.map(({ body }) => body.data.request.id)).size).toBe(1);

  const id = duplicate[0].body.data.request.id;
  await act(site, id, "withdraw").expect(200);
  const competing = await Promise.all([create(site), create(site)]);
  expect(competing.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(competing.find(({ status }) => status === 409).body.code).toBe("APPROVAL_ALREADY_OPEN");
  expect(await prisma.approvalRequest.count({ where: { status: "OPEN" } })).toBe(1);
  expect(await prisma.approvalRequest.count()).toBe(2);
});

it("handles missing, malformed, expired, replaced and withdrawn capabilities", async () => {
  const site = await approvalSite();
  const { approval, token } = await createOpen(site);
  const admin = await approvalActor("admin@example.com", { organizationId: site.org.id, role: "ADMIN" });
  for (const invalid of [undefined, "wrong", `pf_ap_${"A".repeat(43)}`, `${token} abc`]) {
    const denied = await publicApproval("get", invalid).expect(401);
    expect(denied.body.code).toBe("UNAUTHORIZED");
    expect(denied.headers["cache-control"]).toBe("no-store");
  }
  await publicApproval("get").query({ token }).expect(401);
  await publicApproval("get").set("Cookie", `approval=${token}`).expect(401);
  await publicApproval("post", undefined, { token }).expect(401);
  await site.owner.as("get", "/approvals/current").expect(401);
  await request(app).get(`/api/v1${site.approvals}`).set("Authorization", `Bearer ${token}`).expect(401);

  await prisma.approvalApprover.update({ where: { id: approval.approvers[0].id }, data: { expiresAt: new Date(0) } });
  expect((await publicApproval("get", token).expect(410)).body.code).toBe("APPROVAL_LINK_EXPIRED");
  await publicApproval("post", token, { intentionallyInvalid: true }).expect(410);
  expect(await count(site)).toBe(1);
  await create(site).expect(409);

  const rotated = await act(site, approval.id, "link", admin).expect(200);
  const newToken = tokenFrom(rotated);
  expect(newToken).not.toBe(token);
  expect(rotated.body.data.request.snapshot).toEqual(approval.snapshot);
  expect(rotated.body.data.request.linkRotations).toMatchObject([{ rotatedById: admin.id }]);
  await publicApproval("get", token).expect(401);
  await publicApproval("post", token, decisionInput()).expect(401);
  await publicApproval("get", newToken).expect(200);
  const rotatedAgain = await act(site, approval.id, "link").expect(200);
  const newestToken = tokenFrom(rotatedAgain);
  await publicApproval("get", newToken).expect(401);
  expect(await prisma.approvalLinkRotation.count({ where: { approvalRequestId: approval.id } })).toBe(2);

  const withdrawal = (await act(site, approval.id, "withdraw", admin).expect(200)).body.data.request;
  expect(withdrawal).toMatchObject({ status: "WITHDRAWN", withdrawnById: admin.id, withdrawnAt: expect.any(String) });
  expect((await act(site, approval.id, "withdraw").expect(200)).body.data.request).toEqual(withdrawal);
  expect((await publicApproval("get", newestToken).expect(200)).body.data).toEqual({ status: "WITHDRAWN" });
  await publicApproval("post", newestToken, decisionInput()).expect(409);
  await act(site, approval.id, "link").expect(409);
  expect(await count(site)).toBe(0);
});

it.each(["APPROVED", "CHANGES_REQUESTED"])("records an immutable %s decision and returns sanitized replay receipts", async (decision) => {
  const site = await approvalSite();
  const originalIssue = await site.issue(1);
  const { approval, token } = await createOpen(site);
  const input = decisionInput({ decision, note: decision === "CHANGES_REQUESTED" ? " Update checkout. " : null });
  if (decision === "CHANGES_REQUESTED") {
    expect((await publicApproval("post", token, { ...input, note: "  " }).expect(400)).body.details[0].path).toBe("note");
  }
  const mismatch = await publicApproval("post", token, { ...input, confirmedEmail: "different@example.com" }).expect(403);
  expect(mismatch.body.code).toBe("APPROVER_EMAIL_MISMATCH");
  await publicApproval("post", token, { ...input, createdAt: "2020-01-01" }).expect(400);
  const confirmed = await publicApproval("post", token, {
    ...input, confirmedName: " Client Reviewer ", confirmedEmail: " REVIEWER@Example.com ",
  }).set("User-Agent", `PRIVATE-USER-AGENT-${"x".repeat(600)}`)
    .set("X-Forwarded-For", "203.0.113.99").expect(201);
  const receipt = {
    decision, note: input.note?.trim() ?? null, confirmedName: "Client Reviewer", createdAt: expect.any(String),
  };
  expect(confirmed.body.data).toEqual({ status: decision, decision: receipt });
  expect(confirmed.headers["cache-control"]).toBe("no-store");
  expect((await publicApproval("post", token, input).expect(200)).body).toEqual(confirmed.body);
  expect((await publicApproval("post", token, { ...input, note: "Changed note" }).expect(409)).body.code)
    .toBe("IDEMPOTENCY_KEY_REUSED");
  expect((await publicApproval("post", token, { ...input, clientMutationId: randomUUID() }).expect(409)).body.code)
    .toBe("APPROVAL_NOT_OPEN");
  const current = await publicApproval("get", token).expect(200);
  expect(current.body.data).toEqual({
    status: decision, decision: receipt, expiresAt: approval.expiresAt, snapshot: approval.snapshot,
    approvers: [{ name: approval.approverName, isYou: true, decision, onBehalf: false }],
  });
  expect(current.text).not.toMatch(/confirmedEmail|reviewer@example.com|PRIVATE-USER-AGENT|tokenHash|ipAddress|userAgent|clientMutationId/);
  const persisted = await prisma.approvalDecision.findUniqueOrThrow({ where: { approverId: approval.approvers[0].id } });
  expect(persisted).toMatchObject({ decision, confirmedEmail: "reviewer@example.com", clientMutationId: input.clientMutationId });
  expect(persisted.userAgent).toHaveLength(512);
  expect(persisted.ipAddress).toBeTruthy();
  if (env.TRUST_PROXY === 0) expect(persisted.ipAddress).not.toBe("203.0.113.99");
  const detail = (await load(site, approval.id).expect(200)).body.data.request;
  expect(detail.decision.confirmedEmail).toBe("reviewer@example.com");
  expect(detail.decision).not.toHaveProperty("ipAddress");
  expect(detail.decision).not.toHaveProperty("userAgent");
  expect(await prisma.issue.findUnique({ where: { id: originalIssue.id } })).toEqual(originalIssue);
  await act(site, approval.id, "withdraw").expect(409);
  await act(site, approval.id, "link").expect(409);
  await create(site, site.createInput({ supersedeRequestId: approval.id })).expect(409);
  expect(await count(site)).toBe(0);
  await prisma.approvalApprover.update({ where: { id: approval.approvers[0].id }, data: { expiresAt: new Date(0) } });
  await publicApproval("post", token, input).expect(410);
  expect(await prisma.approvalDecision.count()).toBe(1);
});

it("records exactly one decision across concurrent replay and competing submissions", async () => {
  const site = await approvalSite();
  const { token, approval } = await createOpen(site);
  const input = decisionInput();
  const concurrent = await Promise.all([
    publicApproval("post", token, input),
    publicApproval("post", token, input),
    publicApproval("post", token, decisionInput({ decision: "CHANGES_REQUESTED", note: "Please revise." })),
  ]);
  expect(concurrent.filter(({ status }) => status === 201)).toHaveLength(1);
  const winner = concurrent.find(({ status }) => status === 201);
  const { status } = winner.body.data;
  expect(concurrent.map((res) => res.status).sort()).toEqual(status === "APPROVED" ? [200, 201, 409] : [201, 409, 409]);
  expect(await prisma.approvalDecision.findMany({ where: { approvalRequestId: approval.id } }))
    .toMatchObject([{ decision: status }]);
  expect((await prisma.approvalRequest.findUnique({ where: { id: approval.id } })).status).toBe(status);
});

it.each(["withdraw", "link", "supersede"])("serializes a public decision racing %s", async (operation) => {
  const site = await approvalSite();
  const { token, approval } = await createOpen(site);
  const manager = operation === "supersede"
    ? create(site, site.createInput({ supersedeRequestId: approval.id }))
    : act(site, approval.id, operation);
  const decision = decisionInput();
  const [publicRes, managerRes] = await Promise.all([publicApproval("post", token, decision), manager]);
  const persisted = await prisma.approvalRequest.findUniqueOrThrow({
    where: { id: approval.id }, include: { decisions: true, linkRotations: true },
  });
  if (publicRes.status === 201) {
    expect(managerRes.status).toBe(409);
    expect(managerRes.body.code).toBe(operation === "link" ? "APPROVER_ALREADY_DECIDED" : "APPROVAL_NOT_OPEN");
    expect(persisted.status).toBe("APPROVED");
    expect(persisted.decisions).toMatchObject([{ clientMutationId: decision.clientMutationId }]);
    expect(persisted.linkRotations).toEqual([]);
    expect(await prisma.approvalRequest.count()).toBe(1);
  } else {
    expect(publicRes.status).toBe(operation === "link" ? 401 : 409);
    expect(managerRes.status).toBe(operation === "supersede" ? 201 : 200);
    expect(persisted.decisions).toEqual([]);
    if (operation === "link") {
      expect(persisted.status).toBe("OPEN");
      expect(persisted.linkRotations).toHaveLength(1);
      await publicApproval("post", token, decision).expect(401);
      await publicApproval("post", tokenFrom(managerRes), decision).expect(201);
    } else if (operation === "supersede") {
      expect(persisted.status).toBe("SUPERSEDED");
      expect(persisted.supersededByRequestId).toBe(managerRes.body.data.request.id);
    } else {
      expect(persisted.status).toBe("WITHDRAWN");
      expect(persisted.withdrawnById).toBe(site.owner.id);
    }
  }
});

it("rechecks the manager role after waiting for the organization membership lock", async () => {
  const site = await approvalSite();
  const admin = await approvalActor("admin@example.com", { organizationId: site.org.id, role: "ADMIN" });
  let result;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${site.org.id}::uuid FOR NO KEY UPDATE`;
    result = create(site, site.createInput(), admin).then((response) => response);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
      const [row] = await tx.$queryRaw`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FROM "Organization"%' AND query LIKE '%FOR NO KEY UPDATE%'
        ) AS waiting
      `;
      waiting = row.waiting;
      if (!waiting) {
        // pg_stat_activity caches its snapshot within a transaction.
        await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
        await delay(20);
      }
    }
    expect(waiting).toBe(true);
    await tx.organizationMember.update({
      where: { organizationId_userId: { organizationId: site.org.id, userId: admin.id } },
      data: { role: "MEMBER" },
    });
  });
  expect((await result).status).toBe(403);
  expect(await prisma.approvalRequest.count()).toBe(0);
});

it("rolls back both the supersession and failed replacement insertion", async () => {
  const site = await approvalSite();
  const { token, approval } = await createOpen(site);
  await prisma.$executeRaw`
    ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "test_fail_replacement"
    CHECK ("message" IS DISTINCT FROM 'FORCED-INSERT-FAILURE')
  `;
  try {
    const failed = await create(site, site.createInput({
      message: "FORCED-INSERT-FAILURE", supersedeRequestId: approval.id,
    })).expect(500);
    expect(failed.body.code).toBe("INTERNAL_ERROR");
    expect(failed.text).not.toContain("FORCED-INSERT-FAILURE");
    expect(await prisma.approvalRequest.count()).toBe(1);
    const persisted = await prisma.approvalRequest.findUnique({ where: { id: approval.id } });
    expect(persisted).toMatchObject({ status: "OPEN", supersededAt: null, supersededByRequestId: null });
    await publicApproval("get", token).expect(200);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "ApprovalRequest" DROP CONSTRAINT "test_fail_replacement"`;
  }
});

it("rolls a decision back if the request status update fails", async () => {
  const site = await approvalSite();
  const { token, approval } = await createOpen(site);
  await prisma.$executeRaw`
    ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "test_fail_decision"
    CHECK ("status" <> 'APPROVED')
  `;
  try {
    await publicApproval("post", token, decisionInput()).expect(500);
    expect(await prisma.approvalDecision.count()).toBe(0);
    expect((await prisma.approvalRequest.findUnique({ where: { id: approval.id } })).status).toBe("OPEN");
  } finally {
    await prisma.$executeRaw`ALTER TABLE "ApprovalRequest" DROP CONSTRAINT "test_fail_decision"`;
  }
});

it("paginates tied timestamps deterministically and counts OPEN requests across organization projects", async () => {
  const site = await approvalSite();
  const foreign = await approvalSite("foreign");
  const first = (await createOpen(site)).approval;
  const second = (await createOpen(site, site.createInput({ supersedeRequestId: first.id }))).approval;
  const third = (await createOpen(site, site.createInput({ supersedeRequestId: second.id }))).approval;
  await prisma.approvalRequest.updateMany({ data: { createdAt: new Date("2026-11-30T12:00:00Z") } });

  const seen = [];
  let cursor;
  do {
    const result = await site.owner.as("get", site.approvals)
      .query({ limit: 1, ...(cursor ? { cursor } : {}) }).expect(200);
    expect(result.body.data.requests).toHaveLength(1);
    seen.push(result.body.data.requests[0].id);
    cursor = result.body.data.nextCursor;
  } while (cursor && seen.length < 4);
  expect(seen).toEqual([first.id, second.id, third.id].sort().reverse());
  expect(cursor).toBeNull();
  const filtered = await site.owner.as("get", site.approvals)
    .query({ environmentId: site.environment.id, status: "OPEN" }).expect(200);
  expect(filtered.body.data.requests.map(({ id }) => id)).toEqual([third.id]);
  await site.owner.as("get", site.approvals).query({ cursor: "bad" }).expect(400);
  await site.owner.as("get", site.approvals).query({ limit: 101 }).expect(400);

  const otherProject = await prisma.project.create({
    data: { organizationId: site.org.id, name: "Portal", slug: "portal" },
  });
  const environment = await prisma.environment.create({
    data: { projectId: otherProject.id, name: "Staging", slug: "staging", url: "https://portal.example.com" },
  });
  const deployment = await prisma.deployment.create({ data: { environmentId: environment.id, label: "v1" } });
  await site.owner.mutate("post", site.approvals.replace("/website/", "/portal/"), site.createInput({
    environmentId: environment.id, deploymentId: deployment.id,
  })).expect(201);
  await createOpen(foreign);
  expect(await count(site)).toBe(2);
  expect(await count(foreign)).toBe(1);
});

it("counts OPEN approvals through decisions, withdrawal, supersession, expiry and link replacement", async () => {
  const site = await approvalSite();

  let current = await createOpen(site);
  expect(await count(site)).toBe(1);
  await publicApproval("post", current.token, decisionInput()).expect(201);
  expect(await count(site)).toBe(0);

  current = await createOpen(site);
  expect(await count(site)).toBe(1);
  await publicApproval("post", current.token, decisionInput({
    decision: "CHANGES_REQUESTED", note: "Please revise the remaining issues.",
  })).expect(201);
  expect(await count(site)).toBe(0);

  current = await createOpen(site);
  expect(await count(site)).toBe(1);
  const withdrawal = await act(site, current.approval.id, "withdraw").expect(200);
  expect(await count(site)).toBe(0);
  expect((await act(site, current.approval.id, "withdraw").expect(200)).body.data.request)
    .toEqual(withdrawal.body.data.request);

  current = await createOpen(site);
  expect(await count(site)).toBe(1);
  const replacement = await createOpen(site, site.createInput({
    supersedeRequestId: current.approval.id,
  }));
  expect(await count(site)).toBe(1);
  await prisma.approvalRequest.update({
    where: { id: replacement.approval.id }, data: { expiresAt: new Date(0) },
  });
  expect(await count(site)).toBe(1);
  await act(site, replacement.approval.id, "link").expect(200);
  expect(await count(site)).toBe(1);
});
