import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import request from "supertest";
import { extractText } from "unpdf";
import { afterAll, beforeEach, expect, it } from "vitest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { waitForPendingMail } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { getTeamSignoff } from "../src/modules/approvals/approvals.service.js";
import { renderSignoffPdf } from "../src/modules/approvals/signoff-pdf.js";
import { setTestStorage } from "../src/modules/attachments/storage.js";
import { approvalActor, approvalSite, decisionInput, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(resetDatabase);
afterAll(async () => {
  await waitForPendingMail();
  await prisma.$disconnect();
});

const publicPath = "/api/v1/approvals/current/signoff.pdf";
const teamPath = (site, id) => `${site.approvals}/${id}/signoff.pdf`;

function teamPdf(site, id, actor = site.owner) {
  return actor.as("get", teamPath(site, id)).buffer();
}

function clientPdf(token) {
  const call = request(app).get(publicPath).buffer();
  return token ? call.set("Authorization", `Bearer ${token}`) : call;
}

async function open(site, fields = {}) {
  return site.owner.mutate("post", site.approvals, site.createInput(fields)).expect(201);
}

async function pages(bytes) {
  return (await extractText(new Uint8Array(bytes))).text;
}

async function pdfText(response) {
  expect(response.headers).toMatchObject({
    "content-type": "application/pdf",
    "access-control-expose-headers": "Content-Disposition",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  expect(response.body.subarray(0, 5).toString()).toBe("%PDF-");
  return (await pages(response.body)).join(" ");
}

function expectInOrder(text, phrases) {
  let start = 0;
  for (const phrase of phrases) {
    const index = text.indexOf(phrase, start);
    expect(index, phrase).toBeGreaterThanOrEqual(start);
    start = index + phrase.length;
  }
}

it("authorizes team members and scopes request IDs to the current project and organization", async () => {
  const site = await approvalSite();
  const other = await approvalSite("other");
  const member = await approvalActor("member@agency.example", { organizationId: site.org.id, role: "MEMBER", verified: false });
  const { request: approval } = (await open(site)).body.data;
  await request(app).get(`/api/v1${teamPath(site, approval.id)}`).expect(401);
  await teamPdf(site, approval.id, other.owner).expect(404);
  await teamPdf(other, approval.id).expect(404);
  const sibling = await prisma.project.create({
    data: { organizationId: site.org.id, name: "Sibling", slug: "sibling" },
  });
  await site.owner.as("get", teamPath(site, approval.id).replace("/projects/website/", `/projects/${sibling.slug}/`)).expect(404);
  await teamPdf(site, randomUUID()).expect(404);
  await teamPdf(site, "bad-id").expect(404);
  const text = await pdfText(await teamPdf(site, approval.id, member).expect(200));
  expect(text).toContain("Awaiting decision");
});

it("shares the team download limit across requests for one user and isolates other users", async () => {
  const site = await approvalSite();
  const member = await approvalActor("member@agency.example", { organizationId: site.org.id, role: "MEMBER" });
  const { request: first } = (await open(site)).body.data;
  const { request: second } = (await open(site, { supersedeRequestId: first.id })).body.data;

  const previous = env.AUTH_RATE_LIMIT;
  env.AUTH_RATE_LIMIT = true;
  try {
    for (let i = 0; i < 20; i++) {
      await teamPdf(site, i % 2 === 0 ? first.id : second.id).expect(200);
    }
    const limited = await teamPdf(site, second.id).expect(429);
    expect(limited.body.code).toBe("TOO_MANY_REQUESTS");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    await teamPdf(site, first.id).expect(429);
    await teamPdf(site, second.id, member).expect(200);
  } finally {
    env.AUTH_RATE_LIMIT = previous;
  }
});

it("authenticates bearer tokens, rejects rotated and expired links, and blocks client PDF downloads while open", async () => {
  const site = await approvalSite();
  const created = await open(site);
  const { request: approval } = created.body.data;
  const token = tokenFrom(created);
  await clientPdf().query({ token }).expect(401);
  await clientPdf("invalid").expect(401);
  await clientPdf(`pf_ap_${"A".repeat(43)}`).expect(401);
  expect((await clientPdf(token).expect(409)).body.code).toBe("APPROVAL_NOT_DECIDED");
  const replacement = await site.owner.mutate("post", `${site.approvals}/${approval.id}/link`, {}).expect(200);
  await clientPdf(token).expect(401);
  const current = tokenFrom(replacement);
  expect((await clientPdf(current).expect(409)).body.code).toBe("APPROVAL_NOT_DECIDED");
  await prisma.approvalApprover.update({
    where: { id: approval.approvers[0].id }, data: { expiresAt: new Date(0) },
  });
  expect((await clientPdf(current).expect(410)).body.code).toBe("APPROVAL_LINK_EXPIRED");
});

it.each(["WITHDRAWN", "SUPERSEDED"])("lets the team download a %s request and refuses clients", async (status) => {
  const site = await approvalSite();
  const created = await open(site);
  const { request: approval } = created.body.data;
  if (status === "WITHDRAWN") {
    await site.owner.mutate("post", `${site.approvals}/${approval.id}/withdraw`, {}).expect(200);
  } else {
    await open(site, { supersedeRequestId: approval.id });
  }
  expect((await clientPdf(tokenFrom(created)).expect(409)).body.code).toBe("APPROVAL_NOT_DECIDED");
  const text = await pdfText(await teamPdf(site, approval.id).expect(200));
  expect(text).toContain(`Status: ${status === "WITHDRAWN" ? "Withdrawn" : "Superseded"}`);
  expect(text).not.toMatch(/Awaiting decision|Decided:/);
});

it.each([
  ["APPROVED", "Approved"],
  ["CHANGES_REQUESTED", "Changes requested"],
])("exports final %s requests for both audiences, including legacy snapshots", async (decision, label) => {
  const site = await approvalSite();
  const created = await open(site, { message: "Original note" });
  const { request: approval } = created.body.data;
  const token = tokenFrom(created);
  const { snapshot } = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } });
  const { checklist: _checklist, ...client } = snapshot.client;
  const legacy = { ...snapshot, client: { ...client, version: 1 } };
  await prisma.approvalRequest.update({ where: { id: approval.id }, data: { snapshot: legacy } });
  const recorded = await publicApproval("post", token, decisionInput({ decision, note: "Decision receipt note" })).expect(201);
  const stamp = recorded.body.data.decision.createdAt.replace("T", " ").slice(0, 19);
  const team = await pdfText(await teamPdf(site, approval.id).expect(200));
  const publicText = await pdfText(await clientPdf(token).expect(200));
  expectInOrder(publicText, [
    "Organization: agency", "Project: Client Website", "Environment: Staging",
    `Request ID: ${approval.id}`, `Status: ${label}`, "Created:", `Decided: ${stamp} UTC`,
    "Deployment", "Label: v1", "Destination URL: https://staging.example.com/", "Recorded:",
    "Approvers", "Client Reviewer", `Decision: ${label}`, "Confirmed name: Client Reviewer",
    "Decision time:", "Decision method: Approver link", "Decision note: Decision receipt note",
    "Team message: Original note", "Frozen issues", "Fingerprint", "Generated at:",
  ]);
  expect(publicText).not.toMatch(/Release checklist|Awaiting decision|reviewer@example\.com|Evidence attachments/);
  expectInOrder(team, ["Email: reviewer@example.com", "Decision note: Decision receipt note", "Evidence attachments: 0"]);
  expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).snapshot).toEqual(legacy);
});

it("scopes public PDFs to each viewer and keeps the full authorized team record", async () => {
  const site = await approvalSite();
  await prisma.deployment.update({
    where: { id: site.deployment.id }, data: { label: "V 2 / β", commitSha: "a".repeat(40) },
  });
  await prisma.user.update({ where: { id: site.owner.id }, data: { name: "Мария" } });
  const visible = await site.issue(1, { title: "Original visible issue" });
  const hidden = await site.issue(2, { title: "PRIVATE-HIDDEN-ISSUE" });
  const items = await Promise.all([
    ["Original done item", true], ["Original pending item", true], ["PRIVATE-HIDDEN-CHECKLIST", false],
  ].map(([title, visibleToClient], position) => prisma.checklistItem.create({
    data: { projectId: site.project.id, createdById: site.owner.id, title, visibleToClient, position },
  })));
  await prisma.checklistCheck.create({ data: { itemId: items[0].id, deploymentId: site.deployment.id, checkedById: site.owner.id } });
  const legacy = site.createInput({
    message: "Read this frozen message.", hiddenIssueIds: [hidden.id],
    blockerNote: "PRIVATE-BLOCKER-NOTE", blockersAcknowledged: true,
  });
  const { approverName: _name, approverEmail: _email, ...fields } = legacy;
  const { body: { data: { request: approval, links } } } = await site.owner.mutate("post", site.approvals, {
    ...fields, approvers: [{ name: "Αλέξης", email: "first@example.com" }, { name: "Zoë", email: "second@example.com" }],
  }).expect(201);
  const tokenOf = ({ link }) => new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  const firstToken = tokenOf(links[0]);
  const secondToken = tokenOf(links[1]);
  const partial = await publicApproval("post", firstToken, decisionInput({
    confirmedName: "Αλέξης", confirmedEmail: "first@example.com", note: `Public receipt ${firstToken}`,
  })).set("User-Agent", "PRIVATE-USER-AGENT").expect(201);
  const partialStamp = partial.body.data.decision.createdAt.replace("T", " ").slice(0, 19);
  const openText = await pdfText(await teamPdf(site, approval.id).expect(200));
  expect(openText).toContain("Awaiting decision");
  expect(openText).toContain(`Decision time: ${partialStamp} UTC`);
  expect(openText).not.toContain("Decided:");
  expect((await clientPdf(firstToken).expect(409)).body.code).toBe("APPROVAL_NOT_DECIDED");

  const evidencePDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%PRIVATE-EVIDENCE-CONTENT\nstartxref\n0\n%%EOF\n");
  let evidence;
  setTestStorage({ put: async () => {}, get: async () => Readable.from([evidencePDF]), delete: async () => {} });
  try {
    const uploaded = await site.owner.mutate("post", `${site.path}/uploads`)
      .field("clientUploadId", randomUUID()).field("purpose", "APPROVAL_EVIDENCE").field("approvalRequestId", approval.id)
      .attach("file", evidencePDF, "PRIVATE-EVIDENCE-FILENAME.pdf").expect(201);
    evidence = uploaded.body.data.attachment;
  } finally {
    setTestStorage(undefined);
  }
  await site.owner.mutate("post", `${site.approvals}/${approval.id}/approvers/${approval.approvers[1].id}/decision-on-behalf`, {
    decision: "CHANGES_REQUESTED", method: "meeting", evidenceNote: "PRIVATE-EVIDENCE-NOTE",
    note: "Please adjust the layout.", evidenceIds: [evidence.id], clientMutationId: randomUUID(),
  }).expect(201);

  await prisma.issue.update({ where: { id: visible.id }, data: { title: "PRIVATE-LIVE-ISSUE" } });
  await prisma.checklistItem.update({ where: { id: items[0].id }, data: { title: "PRIVATE-LIVE-CHECKLIST" } });
  const response = await clientPdf(secondToken).expect(200);
  expect(response.headers["content-disposition"]).toBe('attachment; filename="signoff-website-V-2.pdf"');
  const secondPdf = await pdfText(response);
  const firstPdf = await pdfText(await clientPdf(firstToken).expect(200));
  const team = await pdfText(await teamPdf(site, approval.id).expect(200));
  expectInOrder(team, [
    "Status: Changes requested", "Label: V 2 / β", `Commit SHA: ${"a".repeat(40)}`,
    "Αλέξης", "first@example.com", "Public receipt [redacted]", "Evidence attachments: 0",
    "Zoë", "second@example.com", "Recorded by Мария on behalf of Zoë (Meeting)",
    "Please adjust the layout.", "Evidence attachments: 1", "Read this frozen message.",
    "outstanding blockers", "Original visible issue", "Release checklist",
    "Original done item — Done", "Original pending item — Not done", "SHA-256:", "Generated at:",
  ]);
  expectInOrder(secondPdf, [
    "Αλέξης", "Decision: Approved", "Zoë", "Decision: Changes requested", "Confirmed name: Zoë",
    "Recorded by Мария on behalf of Zoë (Meeting)", "Please adjust the layout.",
  ]);
  expect(secondPdf).not.toContain("Public receipt");
  expectInOrder(firstPdf, [
    "Αλέξης", "Decision: Approved", "Public receipt [redacted]",
    "Zoë", "Decision: Changes requested", "Decision method: Recorded on behalf",
  ]);
  expect(firstPdf).not.toMatch(/Please adjust the layout|Мария|Meeting|Decided:/);
  const final = await prisma.approvalDecision.findUniqueOrThrow({ where: { approverId: approval.approvers[1].id } });
  const stamp = final.createdAt.toISOString().replace("T", " ").slice(0, 19);
  for (const text of [team, secondPdf]) expect(text).toContain(`Decided: ${stamp} UTC`);
  for (const text of [firstPdf, secondPdf]) {
    expect(text).not.toMatch(/first@example\.com|second@example\.com|Evidence attachments/);
    expect(text.match(/Decision time:/g)).toHaveLength(1);
  }
  for (const text of [team, firstPdf, secondPdf]) {
    expect(text).not.toMatch(/PRIVATE-|owner@agency\.example|pf_ap_|127\.0\.0\.1/);
  }
  const raw = response.body.toString("latin1");
  for (const secret of [firstToken, secondToken, evidence.id, "PRIVATE-EVIDENCE", "PRIVATE-BLOCKER-NOTE"]) {
    expect(raw).not.toContain(secret);
  }
  expect(raw).not.toMatch(/\/EmbeddedFile\b/);

  const fingerprint = (text) => text.match(/SHA-256: ([a-f0-9]{64})/)?.[1];
  const fingerprints = [team, firstPdf, secondPdf].map(fingerprint);
  for (const hash of fingerprints) expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(new Set(fingerprints).size).toBe(3);

  await prisma.approvalDecision.update({
    where: { approverId: approval.approvers[0].id },
    data: { note: "Revised first receipt", createdAt: new Date("2026-11-01T00:00:00Z") },
  });
  const after = await Promise.all([
    teamPdf(site, approval.id).expect(200), clientPdf(firstToken).expect(200), clientPdf(secondToken).expect(200),
  ]);
  const afterFingerprints = (await Promise.all(after.map(pdfText))).map(fingerprint);
  for (const hash of afterFingerprints) expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(afterFingerprints[0]).not.toBe(fingerprints[0]);
  expect(afterFingerprints[1]).not.toBe(fingerprints[1]);
  expect(afterFingerprints[2]).toBe(fingerprints[2]);
});

it("hashes sorted canonical public data and changes only timestamp operands across repeated renders", async () => {
  const site = await approvalSite();
  const created = await open(site);
  const { request: approval } = created.body.data;
  const token = tokenFrom(created);
  const response = await publicApproval("post", token, decisionInput({ note: "Client note" })).expect(201);
  const row = await getTeamSignoff(site.project.id, approval.id);
  function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  const expected = createHash("sha256").update(canonical({
    snapshot: row.snapshot.client,
    decisions: [{
      name: approval.approverName, email: approval.approverEmail, decision: "APPROVED",
      decidedAt: response.body.data.decision.createdAt, method: "Approver link", note: "Client note", evidenceCount: 0,
    }],
  })).digest("hex");
  const timestamp1 = "2030-01-02 03:04:05 UTC";
  const timestamp2 = "2048-11-09 18:27:36 UTC";
  const first = await renderSignoffPdf(row, new Date("2030-01-02T03:04:05Z"));
  const second = await renderSignoffPdf(row, new Date("2048-11-09T18:27:36Z"));
  const firstText = (await pages(first.bytes)).join(" ");
  const secondText = (await pages(second.bytes)).join(" ");
  expect(firstText).toContain(`SHA-256: ${expected}`);
  expect(firstText).toContain(`Generated at: ${timestamp1}`);
  expect(secondText.replace(timestamp2, timestamp1)).toBe(firstText);
  const firstLines = first.bytes.toString("latin1").split("\n");
  const secondLines = second.bytes.toString("latin1").split("\n");
  expect(secondLines).toHaveLength(firstLines.length);
  const changed = firstLines.flatMap((line, index) => line === secondLines[index] ? [] : [index]);
  expect(changed).toHaveLength(1);
  const [index] = changed;
  expect(firstLines[index]).toContain(Buffer.from(timestamp1).toString("hex"));
  expect(secondLines[index]).toContain(Buffer.from(timestamp2).toString("hex"));

  row.snapshot.client.deployment.label = `Release ${token}`;
  expect((await renderSignoffPdf(row)).filename).toBe("signoff-website-Release-redacted.pdf");
});

it("keeps the fingerprint unchanged when the recorder is renamed but prints the current name", async () => {
  const site = await approvalSite();
  const { request: approval } = (await open(site)).body.data;
  await site.owner.mutate("post", `${site.approvals}/${approval.id}/approvers/${approval.approvers[0].id}/decision-on-behalf`, {
    decision: "APPROVED", method: "email", evidenceNote: "Confirmed by email.", clientMutationId: randomUUID(),
  }).expect(201);
  const fingerprintOf = (text) => text.match(/SHA-256: ([a-f0-9]{64})/)?.[1];
  const beforeRow = await getTeamSignoff(site.project.id, approval.id);
  const before = await pages((await renderSignoffPdf(beforeRow)).bytes);
  const beforeText = before.join(" ");
  expect(beforeText).toContain("Recorded by owner on behalf of");
  const beforeFingerprint = fingerprintOf(beforeText);
  expect(beforeFingerprint).toMatch(/^[a-f0-9]{64}$/);

  await prisma.user.update({ where: { id: site.owner.id }, data: { name: "Renamed Owner" } });
  const afterRow = await getTeamSignoff(site.project.id, approval.id);
  const afterText = (await pages((await renderSignoffPdf(afterRow)).bytes)).join(" ");
  expect(afterText).toContain("Recorded by Renamed Owner on behalf of");
  expect(fingerprintOf(afterText)).toBe(beforeFingerprint);
});

it.each(["pf_mcp_", "pf_dep_"])("redacts %s tokens from PDF text, filenames and fingerprint inputs", async (prefix) => {
  const site = await approvalSite();
  const { request: approval } = (await open(site)).body.data;
  const row = await getTeamSignoff(site.project.id, approval.id);
  const token = `${prefix}${"a".repeat(43)}`;
  row.snapshot.client.message = `Synthetic test token ${token}`;
  row.snapshot.client.deployment.label = `Release ${token.toUpperCase()}`;
  const generatedAt = new Date("2030-01-02T03:04:05Z");
  const { bytes, filename } = await renderSignoffPdf(row, generatedAt);
  const text = (await pages(bytes)).join(" ");
  expect(text).toContain("Synthetic test token [redacted]");
  expect(text).toContain("Label: Release [redacted]");
  expect(text.toLowerCase()).not.toContain(prefix);
  expect(filename).toBe("signoff-website-Release-redacted.pdf");

  row.snapshot.client.message = "Synthetic test token [redacted]";
  row.snapshot.client.deployment.label = "Release [redacted]";
  expect((await renderSignoffPdf(row, generatedAt)).bytes).toEqual(bytes);
});

it("caps displayed issues without changing the frozen snapshot or excluding them from the fingerprint", async () => {
  const site = await approvalSite();
  const { request: approval } = (await open(site)).body.data;
  const row = await getTeamSignoff(site.project.id, approval.id);
  row.snapshot.client.issues = Array.from({ length: 500 }, (_, i) => ({
    number: i + 1,
    title: `Item ${i + 1} · Café Αθήνα Москва 🫠 ${"long description ".repeat(7).trim()}`,
    state: i % 2 ? "WAITING_FOR_RETEST" : "VERIFIED",
  }));
  const snapshotBeforeRender = structuredClone(row.snapshot);
  const start = performance.now();
  const { bytes } = await renderSignoffPdf(row);
  const elapsed = performance.now() - start;
  expect(elapsed).toBeLessThan(2000);
  expect(bytes.toString("latin1")).toContain("NotoSans");
  const rendered = await pages(bytes);
  expect(rendered.length).toBeGreaterThan(1);
  for (const page of rendered) expect(page).toContain("Awaiting decision");
  const full = rendered.join(" ");
  expect(full).toContain("Café Αθήνα Москва ?");
  expect(full).not.toContain("🫠");
  for (let i = 1; i <= 100; i++) expect(full).toContain(`#${i} Item ${i} ·`);
  expect(full.match(/#\d+ Item \d+ ·/g)).toHaveLength(100);
  expect(full).not.toContain("#101 Item 101");
  expect(full).toContain("+400 more");
  expect(row.snapshot).toEqual(snapshotBeforeRender);
  expect(full).toContain("Verified");
  expect(full).toContain("Waiting for retest");
  expect(rendered.at(-1)).toContain("Generated at:");

  const fingerprint = full.match(/SHA-256: ([a-f0-9]{64})/)?.[1];
  expect(fingerprint).toBeDefined();
  row.snapshot.client.issues[499].title = "Changed outside the display cap";
  const changed = await renderSignoffPdf(row);
  const changedText = (await pages(changed.bytes)).join(" ");
  expect(changedText).not.toContain("Changed outside the display cap");
  expect(changedText).toContain("+400 more");
  expect(changedText).not.toContain(`SHA-256: ${fingerprint}`);

  row.snapshot.client.issues = row.snapshot.client.issues.slice(0, 100);
  const boundary = await renderSignoffPdf(row);
  expect((await pages(boundary.bytes)).join(" ")).not.toMatch(/\+\d+ more/);
});
