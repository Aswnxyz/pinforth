import { randomBytes, randomUUID } from "node:crypto";
import { createApprovalRequestSchema, MAX_CHECKLIST_ITEMS } from "@pinforth/shared";
import request from "supertest";
import { afterAll, beforeEach, expect, it } from "vitest";
import app from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { hashToken } from "../src/modules/auth/tokens.js";
import { approvalActor, approvalSite, decisionInput, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

const checklist = (site) => `${site.path}/checklist`;
const deploymentChecklist = (site, deployment = site.deployment, environmentId = site.environment.id) =>
  `${site.path}/environments/${environmentId}/deployments/${deployment.id}/checklist`;
const manager = (site, role, verified = true) =>
  approvalActor(`${role.toLowerCase()}-${verified}@agency.example`, { organizationId: site.org.id, role, verified });
const recordDeployment = (site, label, environmentId = site.environment.id) =>
  prisma.deployment.create({ data: { environmentId, label } });

async function add(site, title, fields = {}, actor = site.owner) {
  const res = await actor.mutate("post", checklist(site), { title, ...fields }).expect(201);
  return res.body.data.item;
}

async function tick(site, item, body, { actor = site.owner, deployment = site.deployment } = {}) {
  const res = await actor.mutate("put", `${deploymentChecklist(site, deployment)}/${item.id}`, body).expect(200);
  return res.body.data.entry;
}

const readReadiness = async (site, deployment = site.deployment) =>
  (await site.owner.as("get", site.readiness).query({ deploymentId: deployment.id }).expect(200)).body.data;

it("lists active items and limits item management to verified owners and admins with the expected actor", async () => {
  const site = await approvalSite();
  const foreign = await approvalSite("foreign");
  const admin = await manager(site, "ADMIN");
  const unverified = await manager(site, "ADMIN", false);
  const member = await manager(site, "MEMBER");
  const path = checklist(site);

  await request(app).get(`/api/v1${path}`).expect(401);
  expect((await member.as("get", path).expect(200)).body.data).toEqual({ items: [] });
  await unverified.as("get", path).expect(200);
  await foreign.owner.as("get", path).expect(404);
  expect((await unverified.mutate("post", path, { title: "Check" }).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  expect((await admin.as("post", path).send({ title: "Check" }).expect(400)).body.details[0].path)
    .toBe("X-Pinforth-Expected-Actor");
  expect((await admin.as("post", path).set("X-Pinforth-Expected-Actor", site.owner.id)
    .send({ title: "Check" }).expect(409)).body.code).toBe("AUTH_ACTOR_MISMATCH");

  const first = await add(site, "  First  ");
  const second = await add(site, "Second", { description: " Original ", required: false, visibleToClient: false }, admin);
  expect(first).toEqual({
    id: expect.any(String), title: "First", description: null, required: true, visibleToClient: true,
    position: 0, archivedAt: null,
  });
  expect(second).toMatchObject({ description: "Original", required: false, visibleToClient: false, position: 1 });
  expect((await prisma.checklistItem.findUniqueOrThrow({ where: { id: second.id } })).createdById).toBe(admin.id);
  for (const [method, url, body] of [
    ["post", path, { title: "Third" }],
    ["patch", `${path}/${second.id}`, { title: "Rename" }],
    ["post", `${path}/order`, { itemIds: [second.id, first.id] }],
    ["post", `${path}/${second.id}/archive`, undefined],
  ]) await member.mutate(method, url, body).expect(403);
  await foreign.owner.mutate("patch", `${path}/${second.id}`, { title: "Rename" }).expect(404);
  const edited = (await admin.mutate("patch", `${path}/${second.id}`, { title: "Updated", required: true }).expect(200)).body.data.item;
  expect(edited).toEqual({ ...second, title: "Updated", required: true });
  expect((await member.as("get", path).expect(200)).body.data.items).toEqual([first, edited]);

  await tick(site, second, { checked: true });
  const archivePath = `${path}/${second.id}/archive`;
  const archived = (await admin.mutate("post", archivePath).expect(200)).body.data.item;
  expect(archived).toEqual({ ...edited, archivedAt: expect.any(String) });
  expect((await site.owner.mutate("post", archivePath).expect(200)).body.data.item).toEqual(archived);
  await admin.mutate("patch", `${path}/${second.id}`, { title: "Archived" }).expect(404);
  await site.owner.mutate("put", `${deploymentChecklist(site)}/${second.id}`, { checked: false }).expect(404);
  expect((await member.as("get", path).expect(200)).body.data.items).toEqual([first]);
  expect((await member.as("get", deploymentChecklist(site)).expect(200)).body.data.entries).toEqual([{ item: first, check: null }]);
  expect(await prisma.checklistCheck.count({ where: { itemId: second.id, uncheckedAt: null } })).toBe(1);
});

it("validates shared inputs and reorders every active item exactly once", async () => {
  const site = await approvalSite();
  const path = checklist(site);
  for (const body of [
    { title: " " }, { title: "x".repeat(201) }, { title: "valid", description: "x".repeat(1001) },
    { title: "valid", position: 5 }, { title: "valid", required: "true" }, { title: "invalid\0" },
  ]) expect((await site.owner.mutate("post", path, body).expect(400)).body.code).toBe("VALIDATION_ERROR");

  const [first, second, third] = [await add(site, "First"), await add(site, "Second"), await add(site, "Third")];
  await site.owner.mutate("patch", `${path}/invalid`, { title: "Valid" }).expect(404);
  await site.owner.mutate("patch", `${path}/${first.id}`, {}).expect(400);
  await site.owner.mutate("post", `${path}/${second.id}/archive`).expect(200);
  const order = (itemIds) => site.owner.mutate("post", `${path}/order`, { itemIds });
  for (const ids of [[], [first.id], [first.id, first.id.toUpperCase()], [first.id, second.id], [first.id, "invalid"], [first.id, randomUUID()]]) {
    expect((await order(ids).expect(400)).body.code).toBe("VALIDATION_ERROR");
  }
  const reordered = [{ ...third, position: 0 }, { ...first, position: 1 }];
  expect((await order([third.id.toUpperCase(), first.id]).expect(200)).body.data.items).toEqual(reordered);
  expect((await order([third.id, first.id]).expect(200)).body.data.items).toEqual(reordered);
  expect((await site.owner.as("get", path).expect(200)).body.data.items).toEqual(reordered);
  expect((await add(site, "Last")).position).toBe(2);
});

it("serializes concurrent creates and enforces the 50 active item limit", async () => {
  const site = await approvalSite();
  const path = checklist(site);
  await prisma.checklistItem.createMany({
    data: Array.from({ length: MAX_CHECKLIST_ITEMS - 2 }, (_, position) => ({
      projectId: site.project.id, title: `Seed ${position}`, position,
    })),
  });
  const responses = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    site.owner.mutate("post", path, { title: `Concurrent ${index}` })));
  expect(responses.map(({ status }) => status).sort()).toEqual([201, 201, 409, 409, 409, 409]);
  expect(responses.filter(({ status }) => status === 409).map(({ body }) => body.code))
    .toEqual(Array(4).fill("CHECKLIST_LIMIT"));
  const { items } = (await site.owner.as("get", path).expect(200)).body.data;
  expect(items.map(({ position }) => position)).toEqual(Array.from({ length: MAX_CHECKLIST_ITEMS }, (_, index) => index));
  await site.owner.mutate("post", `${path}/${items[4].id}/archive`).expect(200);
  await add(site, "Reclaimed slot");
  expect(await prisma.checklistItem.count()).toBe(MAX_CHECKLIST_ITEMS + 1);
  expect(await prisma.checklistItem.count({ where: { archivedAt: null } })).toBe(MAX_CHECKLIST_ITEMS);
});

it("serializes reorder and create against one active item set", async () => {
  const site = await approvalSite();
  const first = await add(site, "First");
  const second = await add(site, "Second");
  const [order, created] = await Promise.all([
    site.owner.mutate("post", `${checklist(site)}/order`, { itemIds: [second.id, first.id] }),
    site.owner.mutate("post", checklist(site), { title: "Third" }).expect(201),
  ]);
  expect([200, 400]).toContain(order.status);
  const { items } = (await site.owner.as("get", checklist(site)).expect(200)).body.data;
  expect(items.map(({ id }) => id)).toEqual([
    ...(order.status === 200 ? [second.id, first.id] : [first.id, second.id]), created.body.data.item.id,
  ]);
  expect(items.map(({ position }) => position)).toEqual([0, 1, 2]);
});

it("keeps tick and untick idempotent and retains the note and actors of each attempt", async () => {
  const site = await approvalSite();
  const member = await manager(site, "MEMBER");
  const item = await add(site, "Verify forms");
  const other = await recordDeployment(site, "v2");
  const path = `${deploymentChecklist(site)}/${item.id}`;
  expect((await member.as("get", deploymentChecklist(site)).expect(200)).body.data)
    .toEqual({ deploymentId: site.deployment.id, entries: [{ item, check: null }] });
  expect((await member.as("put", path).send({ checked: true }).expect(400)).body.code).toBe("VALIDATION_ERROR");
  expect((await member.as("put", path).set("X-Pinforth-Expected-Actor", site.owner.id).send({ checked: true }).expect(409)).body.code)
    .toBe("AUTH_ACTOR_MISMATCH");
  const unverified = await manager(site, "MEMBER", false);
  expect((await unverified.mutate("put", path, { checked: true }).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  for (const body of [{ checked: "true" }, { checked: true, note: "x".repeat(1001) }, {}]) {
    await member.mutate("put", path, body).expect(400);
  }
  expect(await tick(site, item, { checked: false })).toEqual({ item, check: null });
  const initial = await tick(site, item, { checked: true, note: " On mobile " }, { actor: member });
  expect(initial).toEqual({
    item,
    check: { id: expect.any(String), checkedBy: { id: member.id, name: "member-true" }, checkedAt: expect.any(String), note: "On mobile", copiedFrom: null },
  });
  expect(await tick(site, item, { checked: true, note: "do not replace" })).toEqual(initial);
  expect((await member.as("get", deploymentChecklist(site, other)).expect(200)).body.data.entries).toEqual([{ item, check: null }]);

  expect(await tick(site, item, { checked: false, note: "do not replace on untick" })).toEqual({ item, check: null });
  const historical = await prisma.checklistCheck.findUniqueOrThrow({ where: { id: initial.check.id } });
  expect(historical).toMatchObject({
    note: "On mobile", checkedById: member.id, uncheckedById: site.owner.id, uncheckedAt: expect.any(Date),
  });
  expect(await tick(site, item, { checked: false }, { actor: member })).toEqual({ item, check: null });
  expect(await prisma.checklistCheck.findUniqueOrThrow({ where: { id: initial.check.id } })).toEqual(historical);
  const again = await tick(site, item, { checked: true }, { actor: member });
  expect(again.check).toMatchObject({ note: null, checkedBy: { id: member.id } });
  expect(again.check.id).not.toBe(initial.check.id);
  expect(await prisma.checklistCheck.count({ where: { itemId: item.id } })).toBe(2);
});

it("scopes the deployment, environment and item to the project and organization", async () => {
  const site = await approvalSite();
  const foreign = await approvalSite("foreign");
  const otherProject = await prisma.project.create({ data: { organizationId: site.org.id, name: "Other", slug: "other" } });
  const otherItem = await prisma.checklistItem.create({ data: { projectId: otherProject.id, title: "Other", position: 0 } });
  const otherEnvironment = await prisma.environment.create({
    data: { projectId: site.project.id, name: "Preview", slug: "preview", url: "https://preview.example.com" },
  });
  const otherDeployment = await recordDeployment(site, "other", otherEnvironment.id);
  const item = await add(site, "Check");
  await foreign.owner.as("get", deploymentChecklist(site)).expect(404);
  await site.owner.as("get", deploymentChecklist(site, foreign.deployment)).expect(404);
  await site.owner.as("get", deploymentChecklist(site, { id: "invalid" })).expect(404);
  await site.owner.as("get", deploymentChecklist(site, site.deployment, foreign.environment.id)).expect(404);
  expect((await site.owner.mutate("put", `${deploymentChecklist(site, otherDeployment)}/${item.id}`, { checked: true })
    .expect(409)).body.code).toBe("DEPLOYMENT_ENVIRONMENT_MISMATCH");
  await site.owner.mutate("put", `${deploymentChecklist(site)}/${otherItem.id}`, { checked: true }).expect(404);
  await site.owner.mutate("put", `${deploymentChecklist(site)}/invalid`, { checked: true }).expect(404);
  expect(await prisma.checklistCheck.count()).toBe(0);
});

it("returns one tick when members check the same deployment item concurrently", async () => {
  const site = await approvalSite();
  const member = await manager(site, "MEMBER");
  const item = await add(site, "Concurrent check");
  const entries = await Promise.all([member, site.owner, member, site.owner].map((actor, index) =>
    tick(site, item, { checked: true, note: `Attempt ${index}` }, { actor })));
  expect(entries).toEqual(Array(4).fill(entries[0]));
  expect(await prisma.checklistCheck.count()).toBe(1);
});

it("copies only active source ticks into gaps and preserves the target note, actor and source provenance", async () => {
  const site = await approvalSite();
  const member = await manager(site, "MEMBER");
  const foreign = await approvalSite("foreign");
  const otherEnvironment = await prisma.environment.create({
    data: { projectId: site.project.id, name: "Preview", slug: "preview", url: "https://preview.example.com" },
  });
  const other = await recordDeployment(site, "other", otherEnvironment.id);
  const target = await recordDeployment(site, "v2");
  const copiedItem = await add(site, "Copy me");
  const existingItem = await add(site, "Keep me");
  const sourceUnticked = await add(site, "Unticked");
  const archived = await add(site, "Archived");
  await tick(site, copiedItem, { checked: true, note: "Source note" });
  await tick(site, existingItem, { checked: true, note: "Source existing note" });
  await tick(site, sourceUnticked, { checked: true });
  await tick(site, sourceUnticked, { checked: false });
  await tick(site, archived, { checked: true });
  await site.owner.mutate("post", `${checklist(site)}/${archived.id}/archive`).expect(200);
  const existing = await tick(site, existingItem, { checked: true, note: "Target note" }, { deployment: target });
  const path = `${deploymentChecklist(site, target)}/copy`;
  const copy = (fromDeploymentId) => member.mutate("post", path, { fromDeploymentId });
  await copy("invalid").expect(400);
  for (const id of [other.id, target.id, foreign.deployment.id]) {
    expect((await copy(id).expect(409)).body.code).toBe("DEPLOYMENT_ENVIRONMENT_MISMATCH");
  }
  const responses = await Promise.all(Array.from({ length: 4 }, () => copy(site.deployment.id).expect(200)));
  expect(responses.map(({ body }) => body.data.copied).sort()).toEqual([0, 0, 0, 1]);
  const [{ body: { data: result } }] = responses;
  expect(result.deploymentId).toBe(target.id);
  expect(result.entries).toEqual([
    { item: copiedItem, check: {
      id: expect.any(String), checkedAt: expect.any(String), note: null,
      checkedBy: { id: member.id, name: "member-true" }, copiedFrom: { id: site.deployment.id, label: "v1" },
    } },
    existing,
    { item: sourceUnticked, check: null },
  ]);
  expect((await copy(site.deployment.id).expect(200)).body.data).toEqual({ ...result, copied: 0 });
  expect(await prisma.checklistCheck.count({ where: { deploymentId: target.id } })).toBe(2);
  expect(await prisma.checklistCheck.findUniqueOrThrow({ where: { id: result.entries[0].check.id } }))
    .toMatchObject({ checkedById: member.id, copiedFromDeploymentId: site.deployment.id, note: null });
});

it("combines issue and required checklist blockers while preserving the issue-only count", async () => {
  const site = await approvalSite();
  const required = await add(site, "Required");
  const hidden = await add(site, "Hidden required", { visibleToClient: false });
  await add(site, "Optional", { required: false });
  const other = await recordDeployment(site, "v2");
  await tick(site, required, { checked: true }, { deployment: other });
  const initial = await readReadiness(site);
  expect(initial).toMatchObject({
    totalBlockingIssues: 0, totalBlockers: 2, blockingIssues: [],
    checklist: { total: 3, checked: 0, missingRequired: 2, entries: [
      { item: { id: required.id, title: required.title, required: true, visibleToClient: true }, checked: false },
      { item: { id: hidden.id, title: hidden.title, required: true, visibleToClient: false }, checked: false },
      { item: { title: "Optional", required: false }, checked: false },
    ] },
  });
  expect(await readReadiness(site, other)).toMatchObject({ totalBlockingIssues: 0, totalBlockers: 1 });
  const issue = await site.issue(1, { priority: "CRITICAL" });
  expect(await readReadiness(site)).toMatchObject({
    totalBlockingIssues: 1, totalBlockers: 3, blockingIssues: [{ id: issue.id }],
  });
  await tick(site, required, { checked: true });
  expect(await readReadiness(site)).toMatchObject({ totalBlockingIssues: 1, totalBlockers: 2 });
  await site.owner.mutate("post", `${checklist(site)}/${hidden.id}/archive`).expect(200);
  expect(await readReadiness(site)).toMatchObject({
    totalBlockingIssues: 1, totalBlockers: 1, checklist: { total: 2, checked: 1, missingRequired: 0 },
  });
});

it("acknowledges checklist-only blockers and freezes the ordered v2 checklist without internal data", async () => {
  const site = await approvalSite();
  const mobile = await add(site, "Mobile");
  const hidden = await add(site, "PRIVATE-HIDDEN-CHECK", { visibleToClient: false, description: "PRIVATE-DESCRIPTION" });
  const browser = await add(site, "Browser", { required: false });
  const archived = await add(site, "PRIVATE-ARCHIVED");
  await tick(site, mobile, { checked: true, note: "PRIVATE-CHECK-NOTE" });
  await site.owner.mutate("post", `${checklist(site)}/${archived.id}/archive`).expect(200);
  await site.owner.mutate("post", `${checklist(site)}/order`, { itemIds: [browser.id, hidden.id, mobile.id] }).expect(200);
  const create = (fields) => site.owner.mutate("post", site.approvals, site.createInput(fields));
  for (const fields of [{}, { blockersAcknowledged: true }, { blockerNote: "PRIVATE-BLOCKER-NOTE" }]) {
    expect((await create(fields).expect(409)).body.code).toBe("APPROVAL_BLOCKERS_UNACKNOWLEDGED");
  }
  const response = await create({ blockersAcknowledged: true, blockerNote: "PRIVATE-BLOCKER-NOTE" }).expect(201);
  const { request: approval } = response.body.data;
  const token = tokenFrom(response);
  const detail = async () => (await site.owner.as("get", `${site.approvals}/${approval.id}`).expect(200)).body.data;
  const stored = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } });
  expect(approval.snapshot).toMatchObject({
    version: 2, hasBlockers: true, checklist: [{ title: "Browser", done: false }, { title: "Mobile", done: true }],
  });
  expect(stored.snapshot.checklistBaseline).toMatchObject({
    deploymentId: site.deployment.id,
    entries: [{ item: { id: browser.id }, check: null }, { item: { id: hidden.id }, check: null }, {
      item: { id: mobile.id }, check: { note: "PRIVATE-CHECK-NOTE", checkedById: site.owner.id },
    }],
  });
  expect((await detail()).comparison.checklistChanged).toBe(false);
  const later = await recordDeployment(site, "v2");
  await tick(site, hidden, { checked: true }, { deployment: later });
  expect((await detail()).comparison).toMatchObject({ checklistChanged: false, hasNewerDeployment: true });
  await site.owner.mutate("patch", `${checklist(site)}/${hidden.id}`, { description: "PRIVATE-EDITED-DESCRIPTION" }).expect(200);
  expect((await detail()).comparison.checklistChanged).toBe(true);
  await site.owner.mutate("patch", `${checklist(site)}/${hidden.id}`, { description: "PRIVATE-DESCRIPTION" }).expect(200);
  expect((await detail()).comparison.checklistChanged).toBe(false);
  await tick(site, hidden, { checked: true });
  expect((await detail()).comparison.checklistChanged).toBe(true);
  await tick(site, hidden, { checked: false });
  expect((await detail()).comparison.checklistChanged).toBe(false);
  await tick(site, mobile, { checked: false });
  await tick(site, mobile, { checked: true, note: "PRIVATE-CHECK-NOTE" });
  expect((await detail()).comparison.checklistChanged).toBe(true);

  const client = await publicApproval("get", token).expect(200);
  expect(client.body.data.snapshot).toEqual(approval.snapshot);
  expect(client.text).not.toMatch(/PRIVATE-|checklistBaseline|comparison|checkedById|copiedFromDeploymentId/);
  expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).snapshot).toEqual(stored.snapshot);
});

it("freezes optional unchecked items without requiring acknowledgement", async () => {
  const site = await approvalSite();
  await add(site, "Optional", { required: false });
  const response = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  expect(response.body.data.request.snapshot).toMatchObject({
    version: 2, checklist: [{ title: "Optional", done: false }], hasBlockers: false,
  });
});

it("keeps an existing v1 request readable, retryable and decidable through its original link", async () => {
  const site = await approvalSite();
  const token = `pf_ap_${randomBytes(32).toString("base64url")}`;
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000);
  const client = {
    version: 1, projectName: site.project.name, environmentName: site.environment.name,
    deployment: { label: site.deployment.label, url: "https://staging.example.com/", recordedAt: site.deployment.createdAt.toISOString() },
    message: null, issues: [], hasBlockers: false, createdAt: createdAt.toISOString(),
  };
  const snapshot = { version: 1, client, baseline: [] };
  const body = site.createInput();
  const { emailLink: _emailLink, supersedeRequestId, ...fields } = createApprovalRequestSchema.parse(body);
  const legacyHash = hashToken(JSON.stringify({ ...fields, supersedeRequestId }));
  const { id } = await prisma.approvalRequest.create({
    data: {
      ...fields, projectId: site.project.id, createdById: site.owner.id, expiresAt, createdAt, snapshot,
      tokenHash: hashToken(token), createPayloadHash: legacyHash, legacyCreatePayloadHash: legacyHash,
      approvers: { create: {
        position: 0, name: fields.approverName, email: fields.approverEmail, tokenHash: hashToken(token), expiresAt, createdAt,
      } },
    },
  });
  const detail = async () => (await site.owner.as("get", `${site.approvals}/${id}`).expect(200)).body.data;
  expect(await detail()).toMatchObject({ request: { snapshot: client }, comparison: { checklistChanged: false } });
  await prisma.checklistItem.create({ data: { projectId: site.project.id, title: "Added later", position: 0 } });
  expect(await detail()).toMatchObject({ request: { snapshot: client }, comparison: { checklistChanged: true } });
  expect((await site.owner.mutate("post", site.approvals, body).expect(200)).body.data)
    .toMatchObject({ request: { id, snapshot: client }, link: null });
  expect((await publicApproval("get", token).expect(200)).body.data).toMatchObject({ status: "OPEN", snapshot: client });
  await publicApproval("post", token, decisionInput()).expect(201);
  expect((await publicApproval("get", token).expect(200)).body.data).toMatchObject({ status: "APPROVED", snapshot: client });
  expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id } })).snapshot).toEqual(snapshot);
});
