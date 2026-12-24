import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import request from "supertest";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import app from "../src/app.js";
import * as mail from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { cleanupAttachments } from "../src/modules/attachments/attachments.service.js";
import { setTestStorage } from "../src/modules/attachments/storage.js";
import { approvalActor, approvalSite, decisionInput, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

const objects = new Map();
const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n0\n%%EOF\n");

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  mail.testOutbox.length = 0;
  objects.clear();
  setTestStorage({
    put: async (key, bytes) => objects.set(key, Buffer.from(bytes)),
    get: async (key) => Readable.from(objects.get(key)),
    delete: async (key) => objects.delete(key),
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await mail.waitForPendingMail();
  setTestStorage(undefined);
  await prisma.$disconnect();
});

const input = (over = {}) => ({
  decision: "APPROVED", method: "email", evidenceNote: "PRIVATE-EVIDENCE-NOTE", clientMutationId: randomUUID(), ...over,
});
const path = (site, approval, approver = approval.approvers[0]) =>
  `${site.approvals}/${approval.id}/approvers/${approver.id}/decision-on-behalf`;
const decide = (site, approval, payload, approver, actor = site.owner) =>
  actor.mutate("post", path(site, approval, approver), payload);
const tokenFor = (link) => new URLSearchParams(new URL(link).hash.slice(1)).get("token");

async function open(site, count = 1) {
  const legacy = site.createInput();
  const { approverName: _name, approverEmail: _email, ...fields } = legacy;
  const body = count === 1 ? legacy : {
    ...fields, approvers: Array.from({ length: count }, (_, i) => ({ name: `Reviewer ${i}`, email: `client${i}@example.com` })),
  };
  const http = await site.owner.mutate("post", site.approvals, body).expect(201);
  return http.body.data;
}

function upload(site, fields, actor = site.owner) {
  let call = actor.mutate("post", `${site.path}/uploads`).field("clientUploadId", randomUUID());
  for (const [key, value] of Object.entries(fields)) call = call.field(key, value);
  return call.attach("file", pdf, "private-evidence.pdf");
}

it("requires a verified manager and binds the expected actor and project", async () => {
  const site = await approvalSite();
  const other = await approvalSite("other");
  const { request: approval } = await open(site);
  const member = await approvalActor("member@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const admin = await approvalActor("admin@example.com", { organizationId: site.org.id, role: "ADMIN" });
  const unverified = await approvalActor("unverified@example.com", { organizationId: site.org.id, role: "ADMIN", verified: false });
  const payload = input();
  await request(app).post(`/api/v1${path(site, approval)}`).send(payload).expect(401);
  await decide(site, approval, payload, undefined, member).expect(403);
  expect((await decide(site, approval, payload, undefined, unverified).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  await decide(site, approval, payload, undefined, other.owner).expect(404);
  await site.owner.as("post", path(site, approval)).send(payload).expect(400);
  expect((await site.owner.as("post", path(site, approval)).set("X-Pinforth-Expected-Actor", admin.id)
    .send(payload).expect(409)).body.code).toBe("AUTH_ACTOR_MISMATCH");
  await decide(site, approval, payload, { id: randomUUID() }).expect(404);
  expect(await prisma.approvalDecision.count()).toBe(0);

  await decide(site, approval, payload, undefined, admin).expect(201);
  expect(await prisma.approvalDecision.findFirstOrThrow()).toMatchObject({
    recordedById: admin.id, confirmedEmail: approval.approverEmail, confirmedName: approval.approverName,
    method: "EMAIL", source: "TEAM_ON_BEHALF",
  });
});

it("records decisions despite expired links, and rejects a decided approver or closed request", async () => {
  const site = await approvalSite();
  const { request: approval, links } = await open(site, 3);
  const [first, second, third] = approval.approvers;
  await prisma.approvalApprover.update({ where: { id: first.id }, data: { expiresAt: new Date(0) } });
  await publicApproval("get", tokenFor(links[0].link)).expect(410);
  const early = await decide(site, approval, input(), first).expect(201);
  expect(early.body.data).toEqual({ approverId: first.id, status: "OPEN", approverEmail: "SENT" });
  expect((await decide(site, approval, input(), first).expect(409)).body.code).toBe("APPROVER_ALREADY_DECIDED");
  for (const fields of [{ decision: "CHANGES_REQUESTED" }, { evidenceNote: " " }, { method: "fax" },
    { evidenceIds: Array.from({ length: 6 }, randomUUID) }]) {
    expect((await decide(site, approval, input(fields), second).expect(400)).body.code).toBe("VALIDATION_ERROR");
  }
  const result = await decide(site, approval, input({ decision: "CHANGES_REQUESTED", method: "meeting", note: "Client note" }), second).expect(201);
  expect(result.body.data).toMatchObject({ approverId: second.id, status: "CHANGES_REQUESTED", approverEmail: "SENT" });
  expect((await decide(site, approval, input(), third).expect(409)).body.code).toBe("APPROVER_ALREADY_DECIDED");
  const pending = await publicApproval("get", tokenFor(links[2].link)).expect(200);
  expect(pending.body.data).toMatchObject({ status: "CHANGES_REQUESTED", decision: null });
  expect(pending.text).not.toMatch(/Client note|PRIVATE-EVIDENCE-NOTE/);
  expect(await prisma.approvalDecision.count()).toBe(2);
  await mail.waitForPendingMail();
  const teamNotices = mail.testOutbox.filter(({ subject }) => subject.endsWith("(recorded on behalf)"));
  expect(teamNotices).toHaveLength(2);
  expect(teamNotices).toEqual(expect.arrayContaining([
    expect.objectContaining({
      subject: "Client Website: v1 approved (recorded on behalf)",
      text: expect.stringContaining(`Decision for v1: approved. Recorded by owner on behalf of ${first.name} (Email)`),
    }),
    expect.objectContaining({
      subject: "Client Website: v1 changes requested (recorded on behalf)",
      text: expect.stringContaining(`Decision for v1: changes requested. Recorded by owner on behalf of ${second.name} (Meeting)`),
    }),
  ]));
  expect(teamNotices.every(({ text }) => !text.includes("PRIVATE-EVIDENCE-NOTE"))).toBe(true);
});

it("scopes approval evidence to its manager, purpose, project and request and keeps consumed evidence immutable and team-only", async () => {
  const site = await approvalSite();
  const other = await approvalSite("other");
  const { request: approval, links } = await open(site, 2);
  const { request: foreign } = await open(other);
  const member = await approvalActor("member@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const admin = await approvalActor("admin@example.com", { organizationId: site.org.id, role: "ADMIN" });
  const evidenceFields = { purpose: "APPROVAL_EVIDENCE", approvalRequestId: approval.id };
  await upload(site, { purpose: "APPROVAL_EVIDENCE" }).expect(400);
  await upload(site, { ...evidenceFields, issueNumber: "1" }).expect(400);
  await upload(site, { ...evidenceFields, purpose: "ISSUE" }).expect(400);
  await upload(site, { ...evidenceFields, approvalRequestId: foreign.id }).expect(404);
  await upload(site, evidenceFields, member).expect(403);
  const evidence = (await upload(site, evidenceFields).expect(201)).body.data.attachment;
  expect(evidence).toMatchObject({ approvalRequestId: approval.id, issueId: null, expiresAt: expect.any(String) });
  const wrongActor = (await upload(site, evidenceFields, admin).expect(201)).body.data.attachment;
  const wrongPurpose = (await upload(site, { purpose: "ISSUE" }).expect(201)).body.data.attachment;
  const wrongProject = (await upload(other, { ...evidenceFields, approvalRequestId: foreign.id }).expect(201)).body.data.attachment;
  const { body: { data: { environment } } } = await site.owner.mutate("post", `${site.path}/environments`, {
    name: "Preview", url: "https://preview.example.com",
  }).expect(201);
  const deployment = await prisma.deployment.create({ data: { environmentId: environment.id, label: "preview" } });
  const additional = await site.owner.mutate("post", site.approvals, site.createInput({
    deploymentId: deployment.id, environmentId: environment.id,
  })).expect(201);
  const wrongRequest = (await upload(site, { ...evidenceFields, approvalRequestId: additional.body.data.request.id }).expect(201)).body.data.attachment;

  await member.as("get", `${site.path}/attachments/${evidence.id}`).expect(404);
  for (const wrong of [wrongActor, wrongPurpose, wrongProject, wrongRequest]) {
    const failed = await decide(site, approval, input({ evidenceIds: [evidence.id, wrong.id] })).expect(400);
    expect(failed.body.code).toBe("INVALID_ATTACHMENT");
  }
  expect(await prisma.approvalDecision.count()).toBe(0);
  expect(await prisma.notification.count()).toBe(0);
  const payload = input({ evidenceIds: [evidence.id], note: "Public receipt note" });
  await decide(site, approval, payload).expect(201);
  const stored = await prisma.attachment.findUniqueOrThrow({ where: { id: evidence.id } });
  expect(stored).toMatchObject({ approvalDecisionId: expect.any(String), expiresAt: null, state: "READY" });
  await expect(prisma.attachment.update({ where: { id: evidence.id }, data: { originalFilename: "changed.pdf" } }))
    .rejects.toThrow(/Approval evidence is immutable/);
  await expect(prisma.attachment.delete({ where: { id: evidence.id } })).rejects.toThrow(/Approval evidence is immutable/);
  await cleanupAttachments();
  expect(await prisma.attachment.findUniqueOrThrow({ where: { id: evidence.id } })).toEqual(stored);

  const detail = await site.owner.as("get", `${site.approvals}/${approval.id}`).expect(200);
  expect(detail.body.data.request.decision).toMatchObject({
    source: "TEAM_ON_BEHALF", method: "EMAIL", evidenceIds: [evidence.id], evidenceNote: payload.evidenceNote,
  });
  expect(detail.body.data.request.approvers[0]).toMatchObject({ decisionSource: "TEAM_ON_BEHALF", evidenceIds: [evidence.id] });
  const read = await publicApproval("get", tokenFor(links[0].link)).expect(200);
  expect(read.body.data.decision).toMatchObject({
    note: payload.note, source: "TEAM_ON_BEHALF", recordedByName: "owner", method: "EMAIL",
  });
  const peer = await publicApproval("get", tokenFor(links[1].link)).expect(200);
  expect(peer.body.data.approvers[0]).toEqual({ name: approval.approverName, isYou: false, decision: "APPROVED", onBehalf: true });
  expect(peer.text).not.toContain(payload.note);
  for (const response of [read, peer]) {
    expect(response.text).not.toMatch(/PRIVATE-EVIDENCE-NOTE|private-evidence.pdf|evidenceIds|recordedById|storageKey/);
    expect(response.text).not.toContain(evidence.id);
  }

  await other.owner.as("get", `${site.path}/attachments/${evidence.id}`).expect(404);
  const memberDetails = await member.as("get", `${site.path}/attachments/${evidence.id}`).expect(200);
  const file = new URL(memberDetails.body.data.attachment.fileUrl).pathname;
  await request(app).get(file).expect(401);
  await request(app).get(file).set("Authorization", `Bearer ${tokenFor(links[0].link)}`).expect(401);
  await admin.as("get", file.replace("/api/v1", "")).expect(404);
  await member.as("get", file.replace("/api/v1", "")).expect(200).expect("Content-Type", /application\/pdf/);
  await decide(site, approval, input({ evidenceIds: [evidence.id] }), approval.approvers[1]).expect(400);
});

it("refuses evidence uploads to a withdrawn approval request and stores nothing", async () => {
  const site = await approvalSite();
  const { request: approval } = await open(site);
  await site.owner.mutate("post", `${site.approvals}/${approval.id}/withdraw`).expect(200);
  const rejected = await upload(site, { purpose: "APPROVAL_EVIDENCE", approvalRequestId: approval.id }).expect(409);
  expect(rejected.body.code).toBe("APPROVAL_NOT_OPEN");
  expect(await prisma.attachment.count()).toBe(0);
  expect(objects.size).toBe(0);
});

it("serializes public and on-behalf decisions on the same request", async () => {
  const site = await approvalSite();
  const { request: approval, link } = await open(site);
  const outcomes = await Promise.all([
    publicApproval("post", tokenFor(link), decisionInput()),
    decide(site, approval, input({ decision: "CHANGES_REQUESTED", note: "Please update" })),
  ]);
  expect(outcomes.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(await prisma.approvalDecision.count()).toBe(1);
  expect(await prisma.notification.count({ where: { kind: "APPROVAL_DECIDED" } })).toBe(1);
  const row = await prisma.approvalDecision.findFirstOrThrow();
  expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe(row.decision);
});

it("finalizes simultaneous on-behalf approvals on different seats exactly once", async () => {
  const site = await approvalSite();
  const { request: approval } = await open(site, 2);
  const responses = await Promise.all(approval.approvers.map((approver) => decide(site, approval, input(), approver)));
  expect(responses.map(({ status }) => status)).toEqual([201, 201]);
  expect(responses.map(({ body }) => body.data.status).sort()).toEqual(["APPROVED", "OPEN"]);
  expect(await prisma.approvalDecision.count()).toBe(2);
  await mail.waitForPendingMail();
  expect(mail.testOutbox.filter(({ text }) => text.includes("All approvers approved v1."))).toHaveLength(1);
});

it("sends only one post-commit notice across concurrent retries and rejects reuse for changed input or another seat", async () => {
  const site = await approvalSite();
  const { request: approval, links } = await open(site, 2);
  const send = mail.sendMailWithDeadline;
  const notice = vi.fn(async (message) => {
    expect(message.to).toBe(approval.approverEmail);
    expect(message.text).toContain("recorded that you approved Client Website v1");
    expect(message.text).not.toMatch(/pf_ap_|PRIVATE-EVIDENCE-NOTE/);
    expect(message.text).not.toContain(links[0].link);
    expect(await prisma.approvalDecision.count()).toBe(1);
    await delay(150);
  });
  vi.spyOn(mail, "sendMailWithDeadline").mockImplementation((message) =>
    message.to === approval.approverEmail ? notice(message) : send(message));
  const payload = input();
  const responses = await Promise.all([decide(site, approval, payload), decide(site, approval, payload)]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 201]);
  expect(responses[0].body.data).toEqual(responses[1].body.data);
  expect(responses[0].body.data.approverEmail).toBe("SENT");
  expect(notice).toHaveBeenCalledTimes(1);
  expect((await decide(site, approval, { ...payload, evidenceNote: "changed" }).expect(409)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  expect((await decide(site, approval, payload, approval.approvers[1]).expect(409)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  expect(await prisma.approvalOnBehalfNotice.count({ where: { attemptedAt: { not: null } } })).toBe(1);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(0);
  expect(await prisma.notification.count({ where: { kind: "APPROVAL_DECIDED" } })).toBe(1);
});

it("returns the persisted SENT outcome when the replay polling deadline has already elapsed", async () => {
  const site = await approvalSite();
  const { request: approval } = await open(site);
  const payload = input();
  const smtpStarted = Promise.withResolvers();
  const finishSmtp = Promise.withResolvers();
  const send = mail.sendMailWithDeadline;
  const notice = vi.fn(async () => {
    smtpStarted.resolve();
    await finishSmtp.promise;
  });
  vi.spyOn(mail, "sendMailWithDeadline").mockImplementation((message) =>
    message.to === approval.approverEmail ? notice(message) : send(message));

  const original = decide(site, approval, payload).expect(201).then((response) => response);
  try {
    await Promise.race([
      smtpStarted.promise,
      original.then(() => { throw new Error("Decision returned before sending the notice"); }),
    ]);
    let attemptedAt;
    const transaction = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementation(async (...args) => {
      const result = await transaction(...args);
      if (result?.send === false && result.notice?.status === null) {
        attemptedAt = result.notice.attemptedAt;
        // The replay has already read the pending row. Let the original
        // finish before returning that stale snapshot to the replay.
        finishSmtp.resolve();
        await original;
        vi.spyOn(Date, "now").mockReturnValue(
          attemptedAt.getTime() + (mail.MAIL_SEND_TIMEOUT_SECONDS + 1) * 1000 + 1,
        );
      }
      return result;
    });

    const replay = await decide(site, approval, payload).expect(200);
    const created = await original;
    expect(created.body.data.approverEmail).toBe("SENT");
    expect(replay.body.data).toEqual(created.body.data);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(await prisma.approvalOnBehalfNotice.findMany({
      select: { status: true, attemptedAt: true },
    })).toEqual([{ status: "SENT", attemptedAt }]);
    expect(attemptedAt).toBeInstanceOf(Date);
  } finally {
    finishSmtp.resolve();
    vi.restoreAllMocks();
  }
});

it("reports SMTP failure without rolling back, releasing the attempt, or resending on retry", async () => {
  const site = await approvalSite();
  const { request: approval } = await open(site);
  const send = mail.sendMailWithDeadline;
  const notice = vi.fn().mockRejectedValue(new Error("transport failed"));
  vi.spyOn(mail, "sendMailWithDeadline").mockImplementation((message) =>
    message.to === approval.approverEmail ? notice(message) : send(message));
  const payload = input();
  const created = await decide(site, approval, payload).expect(201);
  expect(created.body.data).toMatchObject({ status: "APPROVED", approverEmail: "FAILED" });
  expect((await decide(site, approval, payload).expect(200)).body.data).toEqual(created.body.data);
  expect(notice).toHaveBeenCalledTimes(1);
  expect(await prisma.approvalDecision.count()).toBe(1);
  expect(await prisma.approvalOnBehalfNotice.count({ where: { status: "FAILED", attemptedAt: { not: null } } })).toBe(1);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(0);
});

it("emails all five approvers independently of approval-link attempts", async () => {
  const site = await approvalSite();
  const { request: approval } = await open(site, 5);
  const linkPath = `${site.approvals}/${approval.id}/approvers/${approval.approvers[4].id}/link`;
  const rotate = () => site.owner.mutate("post", linkPath, { emailLink: true }).expect(200);
  for (const approver of approval.approvers.slice(0, 3)) {
    expect((await decide(site, approval, input(), approver).expect(201)).body.data.approverEmail).toBe("SENT");
  }
  const payload = input();
  const fourth = await decide(site, approval, payload, approval.approvers[3]).expect(201);
  expect(fourth.body.data.approverEmail).toBe("SENT");
  expect((await decide(site, approval, payload, approval.approvers[3]).expect(200)).body.data).toEqual(fourth.body.data);
  expect(await prisma.approvalOnBehalfNotice.count({ where: { attemptedAt: { not: null } } })).toBe(4);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(0);
  for (let i = 0; i < 3; i++) expect((await rotate()).body.data.linkEmail).toBe("SENT");
  expect((await rotate()).body.data.linkEmail).toBe("RATE_LIMITED");
  expect((await decide(site, approval, input(), approval.approvers[4]).expect(201)).body.data).toMatchObject({
    status: "APPROVED", approverEmail: "SENT",
  });
  await mail.waitForPendingMail();
  const approverNotices = mail.testOutbox.filter(({ subject }) => subject === "Your decision for Client Website v1 was recorded");
  expect(approverNotices.map(({ to }) => to).sort()).toEqual(approval.approvers.map(({ email }) => email).sort());
  expect(await prisma.approvalOnBehalfNotice.count({ where: { attemptedAt: { not: null } } })).toBe(5);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(3);
});

it("reserves the last organization attempt once under concurrency and keeps link quotas separate", async () => {
  const site = await approvalSite();
  const { request: first } = await open(site, 2);
  // Seed 19 recent notice reservations and one outside the rolling hour.
  await prisma.$executeRaw`
    WITH requests AS (
      INSERT INTO "ApprovalRequest" (id, "projectId", "environmentId", "deploymentId", status,
        snapshot, "expiresAt", "clientMutationId", "createPayloadHash")
      SELECT gen_random_uuid(), ${site.project.id}::uuid, ${site.environment.id}::uuid, ${site.deployment.id}::uuid, 'APPROVED',
        '{}', now(), 'old-' || g::text, repeat('x', 64)
      FROM generate_series(1, 20) AS g RETURNING id, "clientMutationId"
    ), approvers AS (
      INSERT INTO "ApprovalApprover" (id, "approvalRequestId", position, name, email, "tokenHash", "expiresAt")
      SELECT gen_random_uuid(), id, 0, 'Previous reviewer', 'other@example.com', md5(id::text), now()
      FROM requests RETURNING id, "approvalRequestId"
    ), decisions AS (
      INSERT INTO "ApprovalDecision" (id, "approvalRequestId", "approverId", source, decision, "requestStatusAfterDecision",
        "confirmedName", "confirmedEmail", "clientMutationId", "recordedById", method, "evidenceNote")
      SELECT gen_random_uuid(), "approvalRequestId", id, 'TEAM_ON_BEHALF', 'APPROVED', 'APPROVED',
        'Previous reviewer', 'other@example.com', id::text, ${site.owner.id}::uuid, 'CALL', 'Historic attempt'
      FROM approvers RETURNING id, "approvalRequestId"
    )
    INSERT INTO "ApprovalOnBehalfNotice" ("decisionId", "organizationId", status, "attemptedAt")
    SELECT decisions.id, ${site.org.id}::uuid, 'FAILED', now() - CASE WHEN requests."clientMutationId" = 'old-1'
      THEN interval '61 minutes' ELSE interval '5 minutes' END
    FROM decisions JOIN requests ON requests.id = decisions."approvalRequestId"
  `;
  const payloads = first.approvers.map(() => input());
  const results = await Promise.all(first.approvers.map((approver, index) =>
    decide(site, first, payloads[index], approver).expect(201)));
  expect(results.map(({ body }) => body.data.approverEmail).sort()).toEqual(["RATE_LIMITED", "SENT"]);
  const limited = results.findIndex(({ body }) => body.data.approverEmail === "RATE_LIMITED");
  expect((await decide(site, first, payloads[limited], first.approvers[limited]).expect(200)).body.data)
    .toEqual(results[limited].body.data);

  const { request: second } = await open(site);
  const rotate = (id) => site.owner.mutate("post", `${site.approvals}/${id}/link`, { emailLink: true }).expect(200);
  expect((await rotate(second.id)).body.data.linkEmail).toBe("SENT");

  await prisma.approvalLinkEmailAttempt.createMany({ data: Array.from({ length: 19 }, () => ({
    organizationId: site.org.id, approvalRequestId: first.id,
  })) });
  await prisma.$executeRaw`
    UPDATE "ApprovalOnBehalfNotice" SET "attemptedAt" = now() - interval '61 minutes'
    WHERE "decisionId" = (
      SELECT "decisionId" FROM "ApprovalOnBehalfNotice"
      WHERE "organizationId" = ${site.org.id}::uuid AND "attemptedAt" > now() - interval '1 hour'
      ORDER BY "attemptedAt", "decisionId" LIMIT 1
    )
  `;
  expect((await rotate(second.id)).body.data.linkEmail).toBe("RATE_LIMITED");
  expect((await decide(site, second, input()).expect(201)).body.data.approverEmail).toBe("SENT");
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(20);
  expect(await prisma.approvalOnBehalfNotice.count({ where: { status: "RATE_LIMITED", attemptedAt: null } })).toBe(1);
});
