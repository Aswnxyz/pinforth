import { randomUUID } from "node:crypto";
import { hashToken } from "../src/modules/auth/tokens.js";
import { prisma } from "../src/lib/prisma.js";
import { testOutbox, waitForPendingMail } from "../src/lib/mailer.js";
import { afterAll, beforeEach, expect, it } from "vitest";
import { approvalActor, approvalSite, decisionInput, publicApproval } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(async () => {
  await resetDatabase();
  testOutbox.length = 0;
});
afterAll(async () => {
  await waitForPendingMail();
  await prisma.$disconnect();
});

const recipients = [
  { name: "Ana Reviewer", email: "ana@example.com" },
  { name: "Ben Reviewer", email: "ben@example.com" },
];
const tokenFromLink = (link) => new URLSearchParams(new URL(link).hash.slice(1)).get("token");
const approvalInput = (site, approvers = recipients) => {
  const { approverName: _name, approverEmail: _email, ...input } = site.createInput();
  return { ...input, approvers };
};
const create = (site, body, actor = site.owner) => actor.mutate("post", site.approvals, body);
const detail = (site, id) => site.owner.as("get", `${site.approvals}/${id}`);
const decision = (index, fields) => decisionInput({
  confirmedName: recipients[index].name, confirmedEmail: recipients[index].email, ...fields,
});

async function createMulti(site, fields = {}) {
  const { body } = await create(site, { ...approvalInput(site), ...fields }).expect(201);
  const { request, links } = body.data;
  return { request, links, tokens: links.map(({ link }) => tokenFromLink(link)) };
}

it("validates approver input, retains position zero in legacy fields and hashes the submitted shape", async () => {
  const site = await approvalSite();
  const body = approvalInput(site, [{ name: " Ana Reviewer ", email: " ANA@example.com " }, recipients[1]]);
  for (const approvers of [[], Array(6).fill(recipients[0]), [recipients[0], { name: "Duplicate", email: " ANA@example.com " }]]) {
    await create(site, { ...body, approvers }).expect(400);
  }
  await create(site, { ...body, approverName: "Legacy", approverEmail: "legacy@example.com" }).expect(400);
  const member = await approvalActor("member@example.com", { organizationId: site.org.id, role: "MEMBER" });
  await create(site, body, member).expect(403);
  expect(await prisma.approvalRequest.count()).toBe(0);

  const issued = (await create(site, body).expect(201)).body.data;
  expect(issued).toMatchObject({ link: null, linkEmail: null, request: {
    approverName: recipients[0].name, approverEmail: recipients[0].email, decision: null,
    approvalProgress: { approved: 0, total: 2 },
    approvers: recipients.map(({ name, email }, position) => ({
      id: expect.any(String), position, name, email, expiresAt: issued.request.expiresAt, decision: null, decisionSource: null,
    })),
  } });
  expect(issued.links).toEqual(issued.request.approvers.map(({ id }) => ({
    approverId: id, link: expect.stringMatching(/#token=pf_ap_/), linkEmail: null,
  })));
  expect(new Set(issued.links.map(({ link }) => link)).size).toBe(2);
  expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: issued.request.id } })).toMatchObject({
    approverName: null, approverEmail: null, tokenHash: null, createPayloadHash: hashToken(JSON.stringify(body)),
  });
  const replay = (await create(site, { ...body, emailLink: true }).expect(200)).body.data;
  expect(replay).toEqual({ request: issued.request, links: [], link: null, linkEmail: null });
  expect((await create(site, { ...body, approvers: recipients }).expect(409)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  expect((await member.as("get", site.approvals).expect(200)).body.data.requests[0])
    .toMatchObject({ approvers: issued.request.approvers, approvalProgress: { approved: 0, total: 2 } });
});

it.each([
  ["legacy identity", "Client Reviewer", "reviewer@example.com"],
  ["no stored identity", null, null],
])("lists and reads requests with no approver rows and %s", async (_label, approverName, approverEmail) => {
  const site = await approvalSite();
  const input = site.createInput();
  const created = (await create(site, input).expect(201)).body.data;
  const { id } = created.request;
  const token = tokenFromLink(created.link);
  await prisma.approvalApprover.deleteMany({ where: { approvalRequestId: id } });
  await prisma.approvalRequest.update({
    where: { id }, data: { approverName, approverEmail, tokenHash: hashToken(token) },
  });

  const expected = {
    id, approverName: approverName ?? "", approverEmail: approverEmail ?? "",
    approvers: [], approvalProgress: { approved: 0, total: 0 },
    expiresAt: created.request.expiresAt, decision: null,
  };
  const list = (await site.owner.as("get", site.approvals).expect(200)).body.data.requests;
  const request = (await detail(site, id).expect(200)).body.data.request;
  expect(list).toMatchObject([expected]);
  expect(request).toMatchObject(expected);
  const replay = (await create(site, { ...input, emailLink: true }).expect(200)).body.data;
  expect(replay).toEqual({ request, links: [], link: null, linkEmail: null });
  expect(JSON.stringify({ list, request })).not.toContain(hashToken(token));
  await publicApproval("get", token).expect(401);
  await publicApproval("post", token, decision(0)).expect(401);
  const rotation = await site.owner.mutate("post", `${site.approvals}/${id}/link`).expect(409);
  expect(rotation.body.code).toBe("APPROVER_REQUIRED");
  expect(testOutbox).toHaveLength(0);
});

it("emails five personal links once even when creation is retried concurrently", async () => {
  const site = await approvalSite();
  const five = Array.from({ length: 5 }, (_, i) => ({
    name: `Reviewer ${i + 1}`, email: `reviewer${i + 1}@example.com`,
  }));
  const input = { ...approvalInput(site, five), emailLink: true };
  const results = await Promise.all([create(site, input), create(site, input)]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 201]);
  const { request, links } = results.find(({ status }) => status === 201).body.data;
  expect(links).toHaveLength(5);
  expect(new Set(links.map(({ link }) => link)).size).toBe(5);
  expect(testOutbox).toHaveLength(5);
  for (const [i, link] of links.entries()) {
    expect(link).toMatchObject({ approverId: request.approvers[i].id, linkEmail: "SENT" });
    const messages = testOutbox.filter(({ to }) => to === five[i].email);
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain(link.link);
  }
  expect(results.find(({ status }) => status === 200).body.data)
    .toMatchObject({ links: [], link: null, linkEmail: null });
  await create(site, { ...input, emailLink: false }).expect(200);
  expect(testOutbox).toHaveLength(5);
  const attempts = await prisma.approvalLinkEmailAttempt.findMany({ where: { approvalRequestId: request.id } });
  expect(attempts.map(({ approverId }) => approverId).sort())
    .toEqual(request.approvers.map(({ id }) => id).sort());
});

it("limits each approver independently across create and link replacements", async () => {
  const site = await approvalSite();
  const { request, links } = await createMulti(site, { emailLink: true });
  expect(links.map(({ linkEmail }) => linkEmail)).toEqual(["SENT", "SENT"]);
  const rotate = (approverId) => site.owner.mutate(
    "post", `${site.approvals}/${request.id}/approvers/${approverId}/link`, { emailLink: true },
  ).expect(200);
  const [first, second] = request.approvers;
  const rotations = await Promise.all(Array.from({ length: 3 }, () => rotate(first.id)));
  const rotationData = rotations.map(({ body }) => body.data);
  const emails = rotationData.map(({ linkEmail }) => linkEmail);
  // Reservation quota is atomic under concurrency: exactly one rotation is
  // rate-limited and only two attempts are reserved beyond creation. A
  // reserved rotation superseded by a later concurrent one may have its
  // queued email cancelled, reporting null instead of SENT.
  expect(emails.filter((email) => email === "RATE_LIMITED")).toHaveLength(1);
  expect(emails.every((email) => email === "RATE_LIMITED" || email === "SENT" || email === null)).toBe(true);
  expect(await prisma.approvalLinkEmailAttempt.count({
    where: { approvalRequestId: request.id, approverId: first.id },
  })).toBe(3);
  const validity = await Promise.all(rotationData.map(({ link }) => publicApproval("get", tokenFromLink(link))));
  expect(validity.map(({ status }) => status).sort()).toEqual([200, 401, 401]);
  const sentCount = emails.filter((email) => email === "SENT").length;
  const result = (await rotate(second.id)).body.data;
  expect(result.linkEmail).toBe("SENT");
  expect(await prisma.approvalLinkEmailAttempt.count({
    where: { approvalRequestId: request.id, approverId: second.id },
  })).toBe(2);
  expect(testOutbox).toHaveLength(3 + sentCount);
  expect(testOutbox.filter(({ to }) => to === first.email)).toHaveLength(1 + sentCount);
  expect(testOutbox.at(-1).to).toBe(second.email);
  expect(testOutbox.at(-1).text).toContain(result.link);
  await publicApproval("get", tokenFromLink(links[1].link)).expect(401);
  await publicApproval("get", tokenFromLink(result.link)).expect(200);
});

it.each(["legacy", "per-approver"])("replays a keyed replacement through the %s route without another rotation or email", async (route) => {
  const site = await approvalSite();
  const { request, links } = await createMulti(site, { approvers: [recipients[0]] });
  const [{ approverId, link: oldLink }] = links;
  const legacyPath = `${site.approvals}/${request.id}/link`;
  const scopedPath = `${site.approvals}/${request.id}/approvers/${approverId}/link`;
  const path = route === "legacy" ? legacyPath : scopedPath;
  const otherPath = route === "legacy" ? scopedPath : legacyPath;
  const input = { clientMutationId: randomUUID(), emailLink: true };
  const rotate = (url = path, body = input) => site.owner.mutate("post", url, body).expect(200);
  const responses = (await Promise.all([rotate(), rotate()])).map(({ body }) => body.data);
  expect(responses.map(({ replayed }) => replayed).sort()).toEqual([false, true]);
  const issued = responses.find(({ replayed }) => !replayed);
  expect(issued).toMatchObject({ link: expect.stringContaining("#token="), linkEmail: "SENT" });
  const replay = { replayed: true, link: null, linkEmail: null };
  expect(responses.find(({ replayed }) => replayed)).toMatchObject(replay);
  expect((await rotate(otherPath, { ...input, emailLink: false })).body.data).toMatchObject(replay);
  await publicApproval("get", tokenFromLink(oldLink)).expect(401);
  await publicApproval("get", tokenFromLink(issued.link)).expect(200);

  const where = { approvalRequestId: request.id, approverId };
  expect(await prisma.approvalLinkRotation.count({ where })).toBe(1);
  expect(await prisma.approvalLinkEmailAttempt.count({ where })).toBe(1);
  expect(testOutbox).toHaveLength(1);
  expect(testOutbox[0].text).toContain(issued.link);
  expect(JSON.stringify(await prisma.approvalLinkRotation.findMany({ where }))).not.toContain(tokenFromLink(issued.link));

  await site.owner.mutate("post", `${site.approvals}/${request.id}/withdraw`).expect(200);
  expect((await rotate()).body.data).toMatchObject(replay);
});

it("keeps the single-link create and replacement fields with the new one-approver input shape", async () => {
  const site = await approvalSite();
  const body = { ...approvalInput(site, [recipients[0]]), emailLink: true };
  const created = (await create(site, body).expect(201)).body.data;
  expect(created.linkEmail).toBe("SENT");
  expect(created.links).toEqual([{ approverId: created.request.approvers[0].id, link: created.link, linkEmail: "SENT" }]);
  const originalToken = tokenFromLink(created.link);
  await publicApproval("get", originalToken).expect(200);
  const rotated = (await site.owner.mutate("post", `${site.approvals}/${created.request.id}/link`).expect(200)).body.data;
  await publicApproval("get", originalToken).expect(401);
  await publicApproval("post", tokenFromLink(rotated.link), decision(0)).expect(201);
});

it("keeps the request open until all approve, exposes only the current receipt and queues each decision once", async () => {
  const site = await approvalSite();
  const { request, tokens: [ana, ben] } = await createMulti(site);
  expect((await publicApproval("post", ana, decision(1)).expect(403)).body.code).toBe("APPROVER_EMAIL_MISMATCH");
  const first = decision(0, { note: "ANA-PRIVATE-NOTE", clientMutationId: "same-key" });
  const second = decision(1, { clientMutationId: "same-key" });
  const one = (await publicApproval("post", ana, first).expect(201)).body.data;
  expect(one).toMatchObject({ status: "OPEN", decision: { decision: "APPROVED", note: first.note } });
  expect((await publicApproval("post", ana, first).expect(200)).body.data).toEqual(one);
  expect((await publicApproval("post", ana, { ...first, note: "new" }).expect(409)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  expect((await publicApproval("post", ana, decision(0)).expect(409)).body.code).toBe("APPROVAL_NOT_OPEN");

  const view = await publicApproval("get", ben).expect(200);
  expect(view.body.data).toMatchObject({
    status: "OPEN", decision: null, approvers: [
      { name: recipients[0].name, isYou: false, decision: "APPROVED", onBehalf: false },
      { name: recipients[1].name, isYou: true, decision: null, onBehalf: false },
    ],
  });
  expect(view.text).not.toContain(first.note);
  expect(view.text).not.toContain(recipients[0].email);
  expect(view.text).not.toContain(one.decision.createdAt);
  expect((await publicApproval("get", ana).expect(200)).body.data.decision).toEqual(one.decision);

  const results = await Promise.all([publicApproval("post", ben, second), publicApproval("post", ben, second)]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 201]);
  expect(results[0].body.data).toEqual(results[1].body.data);
  expect(results[0].body.data.status).toBe("APPROVED");
  expect((await publicApproval("get", ana).expect(200)).body.data).toMatchObject({ status: "APPROVED", decision: one.decision });
  const response = (await detail(site, request.id).expect(200)).body.data.request;
  expect(response).toMatchObject({
    status: "APPROVED", approvalProgress: { approved: 2, total: 2 },
    decision: { confirmedEmail: recipients[0].email },
    approvers: [{ decisionSource: "APPROVER_LINK" }, { decisionSource: "APPROVER_LINK" }],
  });
  const decisions = await prisma.approvalDecision.findMany({ where: { approvalRequestId: request.id } });
  expect(decisions).toHaveLength(2);
  const events = await prisma.notification.findMany({ where: { kind: "APPROVAL_DECIDED" }, select: { subjectId: true } });
  expect(events.map(({ subjectId }) => subjectId).sort()).toEqual(decisions.map(({ id }) => id).sort());
  await waitForPendingMail();
  expect(testOutbox.filter(({ text }) => text.includes("All approvers approved v1."))).toHaveLength(1);
  expect(testOutbox.filter(({ text }) => text.includes("awaiting other approvers"))).toHaveLength(1);
});

it("rejects link replacement for an approver who already decided while the request stays open", async () => {
  const site = await approvalSite();
  const { request, tokens: [ana, ben] } = await createMulti(site);
  await publicApproval("post", ana, decision(0)).expect(201);
  const decided = await site.owner.mutate("post", `${site.approvals}/${request.id}/approvers/${request.approvers[0].id}/link`).expect(409);
  expect(decided.body.code).toBe("APPROVER_ALREADY_DECIDED");
  const rotated = (await site.owner.mutate("post", `${site.approvals}/${request.id}/approvers/${request.approvers[1].id}/link`).expect(200)).body.data;
  await publicApproval("get", ben).expect(401);
  await publicApproval("get", tokenFromLink(rotated.link)).expect(200);
});

it("closes on the first change request and preserves only the viewer's own receipt", async () => {
  const site = await approvalSite();
  const { tokens: [ana, ben, pending] } = await createMulti(site, { approvers: [...recipients, { name: "Chen", email: "chen@example.com" }] });
  const recorded = (await publicApproval("post", ana, decision(0)).expect(201)).body.data.decision;
  const changed = await publicApproval("post", ben, decision(1, { decision: "CHANGES_REQUESTED", note: "PRIVATE-BEN-NOTE" })).expect(201);
  expect(changed.body.data.status).toBe("CHANGES_REQUESTED");
  for (const [token, receipt] of [[ana, recorded], [pending, null]]) {
    const read = await publicApproval("get", token).expect(200);
    expect(read.body.data).toMatchObject({ status: "CHANGES_REQUESTED", decision: receipt });
    expect(read.text).not.toMatch(/PRIVATE-BEN-NOTE|ben@example.com/);
    expect((await publicApproval("post", token, decision(0)).expect(409)).body.code).toBe("APPROVAL_NOT_OPEN");
  }
  await waitForPendingMail();
  expect(testOutbox.filter(({ text }) => text.includes("Ben Reviewer requested changes. The request is closed."))).toHaveLength(1);
});

it.each(["APPROVED", "CHANGES_REQUESTED"])("serializes concurrent independent final decisions when the second is %s", async (choice) => {
  const site = await approvalSite();
  const { request, tokens: [ana, ben] } = await createMulti(site);
  const [one, two] = await Promise.all([
    publicApproval("post", ana, decision(0)),
    publicApproval("post", ben, decision(1, choice === "CHANGES_REQUESTED" ? { decision: choice, note: "Needs work" } : {})),
  ]);
  expect(two.status).toBe(201);
  if (choice === "APPROVED") {
    expect(one.status).toBe(201);
    expect([one.body.data.status, two.body.data.status].sort()).toEqual(["APPROVED", "OPEN"]);
  } else if (one.status === 201) {
    expect(one.body.data.status).toBe("OPEN");
  } else {
    expect(one.body.code).toBe("APPROVAL_NOT_OPEN");
    expect(one.status).toBe(409);
  }
  expect((await detail(site, request.id).expect(200)).body.data.request.status).toBe(choice);
  const rows = await prisma.approvalDecision.findMany({ where: { approvalRequestId: request.id } });
  expect(rows.filter(({ requestStatusAfterDecision }) => requestStatusAfterDecision === choice)).toHaveLength(1);
});

it("rotates only the requested approver, scopes authorization", async () => {
  const site = await approvalSite();
  const outsider = await approvalSite("foreign");
  const { request, links, tokens: [ana, ben] } = await createMulti(site, { emailLink: true });
  expect(links.map(({ linkEmail }) => linkEmail)).toEqual(["SENT", "SENT"]);
  expect(testOutbox.map(({ to }) => to).sort()).toEqual(recipients.map(({ email }) => email).sort());
  const [anaMail, benMail] = recipients.map(({ email }) => testOutbox.find(({ to }) => to === email));
  expect(anaMail.text).toContain(links[0].link);
  expect(anaMail.text).not.toContain(links[1].link);
  expect(benMail.text).toContain(links[1].link);
  expect((await site.owner.mutate("post", `${site.approvals}/${request.id}/link`).expect(409)).body.code)
    .toBe("APPROVER_REQUIRED");
  const path = `${site.approvals}/${request.id}/approvers/${request.approvers[1].id}/link`;
  const foreign = await createMulti(outsider);
  await site.owner.mutate("post", path.replace(request.approvers[1].id, foreign.request.approvers[1].id)).expect(404);
  await outsider.owner.mutate("post", path).expect(404);
  await site.owner.as("post", path).send({ emailLink: true }).expect(400);
  const rotation = (await site.owner.mutate("post", path, { emailLink: true }).expect(200)).body.data;
  expect(rotation.linkEmail).toBe("SENT");
  expect(testOutbox.at(-1).to).toBe(recipients[1].email);
  expect(testOutbox.at(-1).text).toContain(rotation.link);
  expect(rotation.request.linkRotations[0]).toMatchObject({ approverId: request.approvers[1].id });
  expect(rotation.request.expiresAt).toBe(rotation.request.approvers[1].expiresAt);
  await publicApproval("get", ben).expect(401);
  await publicApproval("get", ana).expect(200);
  await publicApproval("get", tokenFromLink(rotation.link)).expect(200);
  expect(await prisma.approvalLinkEmailAttempt.count({
    where: { approvalRequestId: request.id, approverId: request.approvers[1].id },
  })).toBe(2);
});

it("reports APPROVAL_NOT_OPEN instead of APPROVER_REQUIRED for the old link route on a closed request", async () => {
  const site = await approvalSite();
  const { request } = await createMulti(site);
  expect((await site.owner.mutate("post", `${site.approvals}/${request.id}/link`).expect(409)).body.code)
    .toBe("APPROVER_REQUIRED");
  await site.owner.mutate("post", `${site.approvals}/${request.id}/withdraw`).expect(200);
  expect((await site.owner.mutate("post", `${site.approvals}/${request.id}/link`).expect(409)).body.code)
    .toBe("APPROVAL_NOT_OPEN");
});
