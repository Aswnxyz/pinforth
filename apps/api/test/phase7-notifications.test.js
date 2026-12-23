import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import app from "../src/app.js";
import * as mailer from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { hashToken } from "../src/modules/auth/tokens.js";
import { countRecentApprovalLinkEmailAttempts } from "../src/modules/approvals/approval-link-email.service.js";
import { notificationQueue } from "../src/modules/notifications/notifications.service.js";
import { approvalActor, approvalSite, decisionInput, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";
import { widgetGuest, widgetRound } from "./widget-report-fixtures.js";

const settingsPath = "/account/notification-settings";
const defaultSettings = { APPROVAL_DECIDED: true, GUEST_FEEDBACK: true, GUEST_REPLY: true };

function expectEmailDate(mail, date) {
  const [, day, month, year, time] = date.toUTCString().split(" ");
  for (const body of [mail.text, mail.html]) {
    expect(body).toContain(`${Number(day)} ${month} ${year}, ${time.slice(0, 5)} UTC`);
    expect(body).not.toContain(date.toISOString());
  }
}

beforeEach(async () => {
  await resetDatabase();
  mailer.testOutbox.length = 0;
});
afterEach(async () => {
  await mailer.waitForPendingMail();
  vi.restoreAllMocks();
});
afterAll(() => prisma.$disconnect());

async function queueRecipients(kind, subjectId) {
  const rows = await prisma.notification.findMany({ where: { kind, subjectId } });
  return rows.map(row => row.recipientUserId).sort();
}

it("reads complete settings and lets unverified users update only their own preferences", async () => {
  const actor = await approvalActor("unverified@example.com", { verified: false });
  const other = await approvalActor("another@example.com");
  await request(app).get(`/api/v1${settingsPath}`).expect(401);
  const defaults = await actor.as("get", settingsPath).expect(200).expect("Cache-Control", "no-store");
  expect(defaults.body.data).toEqual({ settings: defaultSettings });

  const missingActor = await actor.as("patch", settingsPath).send({ GUEST_REPLY: false }).expect(409);
  expect(missingActor.body.code).toBe("AUTH_ACTOR_MISMATCH");
  const wrongActor = await actor.as("patch", settingsPath).set("X-Pinforth-Expected-Actor", other.id)
    .send({ GUEST_REPLY: false }).expect(409);
  expect(wrongActor.body.code).toBe("AUTH_ACTOR_MISMATCH");
  await actor.mutate("patch", settingsPath, { userId: other.id, GUEST_REPLY: false }).expect(400);
  await actor.mutate("patch", settingsPath, {}).expect(400);
  for (let i = 0; i < 2; i++) {
    const update = await actor.mutate("patch", settingsPath, { GUEST_REPLY: false }).expect(200);
    expect(update.body.data).toEqual({ settings: { ...defaultSettings, GUEST_REPLY: false } });
  }
  expect((await other.as("get", settingsPath).expect(200)).body.data.settings).toEqual(defaultSettings);
  expect(await prisma.notificationPreference.count()).toBe(1);
});

it("enqueues only the first approval decision for its creator and deduplicated managers", async () => {
  const site = await approvalSite();
  const creator = await approvalActor("creator@example.com", { organizationId: site.org.id, role: "ADMIN" });
  const admin = await approvalActor("admin@example.com", { organizationId: site.org.id, role: "ADMIN" });
  const member = await approvalActor("member@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const other = await approvalSite("rival");
  const create = await creator.mutate("post", site.approvals, site.createInput({ blockerNote: "Internal note" })).expect(201);

  // The original creator still receives decisions after moving to MEMBER.
  await prisma.organizationMember.updateMany({ where: { userId: creator.id }, data: { role: "MEMBER" } });
  const deployToken = `pf_dep_${"a".repeat(43)}`;
  const note = `<script> ${tokenFrom(create)} ${deployToken} https://private.example/path ${"a".repeat(520)} END_OF_NOTE`;
  const input = decisionInput({ decision: "CHANGES_REQUESTED", note });
  const token = tokenFrom(create);
  const responses = await Promise.all([publicApproval("post", token, input), publicApproval("post", token, input)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 201]);
  await mailer.waitForPendingMail();

  const decision = await prisma.approvalDecision.findFirstOrThrow();
  expect(await queueRecipients("APPROVAL_DECIDED", decision.id)).toEqual([site.owner.id, creator.id, admin.id].sort());
  expect(mailer.testOutbox.map(mail => mail.to).sort()).toEqual([
    "owner@agency.example", "creator@example.com", "admin@example.com",
  ].sort());
  expect(await prisma.notification.count({ where: { status: "SENT" } })).toBe(3);
  for (const mail of mailer.testOutbox) {
    expect(mail.subject).toBe("Client Website: v1 changes requested");
    expectEmailDate(mail, decision.createdAt);
    expect(mail.html).toContain("&#60;script&#62;");
    expect(mail.text).toContain("Client Reviewer");
    expect(mail.text).toContain(`/release/requests/${create.body.data.request.id}`);
    expect(mail.text).toContain("/account#email-notifications");
    expect(mail.html).not.toContain(deployToken);
    for (const hidden of ["END_OF_NOTE", "Internal note", token, deployToken, "https://private.example/path"]) {
      expect(mail.text).not.toContain(hidden);
    }
  }
  expect(await prisma.notification.count({ where: { recipientUserId: { in: [member.id, other.owner.id] } } })).toBe(0);

  const second = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  await publicApproval("post", tokenFrom(second), decisionInput()).expect(201);
  const ownerCreatedDecision = await prisma.approvalDecision.findUniqueOrThrow({
    where: { approverId: second.body.data.request.approvers[0].id },
  });
  expect(await queueRecipients("APPROVAL_DECIDED", ownerCreatedDecision.id)).toEqual([site.owner.id, admin.id].sort());
});

it("batches newly created feedback for the round creator, produces one digest and limits it to 20 links", async () => {
  const site = await approvalSite();
  const creator = await approvalActor("round@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const round = await widgetRound(site, creator.id);
  const alice = await widgetGuest(site, round);
  const bob = await widgetGuest(site, round, "Bob Client");
  const repeated = { title: "Check <dialog>", clientMutationId: "new-feedback" };
  const { body: { data: { issue: aliceIssue } } } = await alice.feedback(repeated).expect(201);
  await alice.feedback(repeated).expect(200);
  for (let i = 2; i <= 21; i++) await bob.feedback({ title: `Mobile ${i}`, clientMutationId: `r-${i}` }).expect(201);
  const rows = await prisma.notification.findMany();
  expect(rows).toHaveLength(21);
  expect(rows.every(row => row.kind === "GUEST_FEEDBACK" && row.batchKey === round.id &&
    row.recipientUserId === creator.id && row.status === "PENDING")).toBe(true);
  expect(mailer.testOutbox).toHaveLength(0);
  const digestCreatedAt = new Date(Date.now() - 180_000);
  await prisma.notification.updateMany({ data: { createdAt: digestCreatedAt } });
  await prisma.notification.updateMany({
    where: { kind: "GUEST_FEEDBACK", subjectId: aliceIssue.id },
    data: { createdAt: new Date(digestCreatedAt.getTime() - 1000) },
  });
  expect(await notificationQueue.sweep()).toMatchObject({ sent: 21, failed: 0 });
  expect(mailer.testOutbox).toHaveLength(1);
  const [mail] = mailer.testOutbox;
  expect(mail.to).toBe("round@example.com");
  expect(mail.subject).toBe("Client Website: 21 new reports from multiple reviewers");
  expect(mail.html).toContain("Check &#60;dialog&#62;");
  expect(mail.text).toContain("from Alice Client");
  expect(mail.text).toContain("from Bob Client");
  expect(mail.text).toContain("1 more report in the issue list");
  expect([...mail.html.matchAll(/<li>/g)]).toHaveLength(20);
  expect(mail.text).toContain("/w/agency/projects/website/issues/");
});

it("uses assignee, round creator and manager fallbacks and respects changes to already queued preferences", async () => {
  const site = await approvalSite();
  const admin = await approvalActor("manager@example.com", { organizationId: site.org.id, role: "ADMIN" });
  const creator = await approvalActor("round@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const developer = await approvalActor("dev@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const member = await prisma.organizationMember.findFirstOrThrow({ where: { userId: developer.id } });
  const guest = await widgetGuest(site, await widgetRound(site, creator.id));
  await guest.issue(1, { assigneeId: member.id });
  await guest.issue(2, { title: "x".repeat(100) });
  // Keep the committed rows pending so the settings update precedes the send.
  const dispatch = vi.spyOn(notificationQueue, "dispatchAfterCommit").mockResolvedValue();
  const devReply = await guest.reply(1, "Assignee message").expect(201);
  const roundReply = await guest.reply(2, `<img> ${"x".repeat(1000)} END_OF_REPLY`, "second").expect(201);
  await guest.reply(2, `<img> ${"x".repeat(1000)} END_OF_REPLY`, "second").expect(200);
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(await queueRecipients("GUEST_REPLY", devReply.body.data.comment.id)).toEqual([developer.id]);
  expect(await queueRecipients("GUEST_REPLY", roundReply.body.data.comment.id)).toEqual([creator.id]);

  await developer.mutate("patch", settingsPath, { GUEST_REPLY: false }).expect(200);
  const job = await notificationQueue.sweep();
  expect(job).toMatchObject({ sent: 1, skipped: 1 });
  expect(await prisma.notification.findFirst({ where: { subjectId: devReply.body.data.comment.id } }))
    .toMatchObject({ status: "SKIPPED", skipReason: "TURNED_OFF" });
  expect(mailer.testOutbox).toHaveLength(1);
  expect(mailer.testOutbox[0].subject).toBe(`Client Website: #2 ${"x".repeat(80)} — reply from Alice Client`);
  expect(mailer.testOutbox[0].html).toContain("&#60;img&#62;");
  expect(mailer.testOutbox[0].text).not.toContain("END_OF_REPLY");

  await prisma.organizationMember.deleteMany({ where: { userId: creator.id } });
  await prisma.project.update({ where: { id: site.project.id }, data: { lastIssueNumber: 2 } });
  const feedback = await guest.feedback({ clientMutationId: "fallback" }).expect(201);
  const reply = await guest.reply(2, "Managers", "third").expect(201);
  for (const [kind, subjectId] of [
    ["GUEST_FEEDBACK", feedback.body.data.issue.id], ["GUEST_REPLY", reply.body.data.comment.id],
  ]) {
    expect(await queueRecipients(kind, subjectId)).toEqual([site.owner.id, admin.id].sort());
  }
});

it("hides deleted replies from the widget report and skips their queued email", async () => {
  const site = await approvalSite();
  const guest = await widgetGuest(site, await widgetRound(site));
  const issue = await guest.issue(1);
  vi.spyOn(notificationQueue, "dispatchAfterCommit").mockResolvedValue();
  const { body: { data: { comment } } } = await guest.reply(issue.number, "Reply to remove").expect(201);
  const reportPath = `/reports/${issue.number}`;
  expect((await guest.as("get", reportPath).expect(200)).body.data.comments).toEqual([comment]);
  await site.owner.as("delete", `${site.path}/issues/${issue.number}/comments/${comment.id}`).expect(200);

  const report = await guest.as("get", reportPath).expect(200);
  expect(report.body.data.comments).toEqual([]);
  expect(report.body.data.report.publicCommentCount).toBe(0);
  expect(report.text).not.toContain(comment.body);
  expect(await notificationQueue.sweep()).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
  expect(await prisma.notification.findFirstOrThrow({ where: { subjectId: comment.id } }))
    .toMatchObject({ status: "SKIPPED", skipReason: "SUBJECT_GONE" });
  expect(mailer.testOutbox).toHaveLength(0);
});

it("runs the scheduled worker with production handlers and rejects cross-organization subjects", async () => {
  const site = await approvalSite();
  const other = await approvalSite("rival");
  const guest = await widgetGuest(site, await widgetRound(site));
  const { body: { data: { issue } } } = await guest.feedback({ clientMutationId: "worker-feedback" }).expect(201);
  await prisma.notification.updateMany({ data: { createdAt: new Date(Date.now() - 180_000) } });
  vi.spyOn(notificationQueue, "dispatchAfterCommit").mockResolvedValue();
  const { body: { data: { comment } } } = await guest.reply(issue.number, "Scheduled reply").expect(201);
  await prisma.notification.create({ data: {
    kind: "GUEST_REPLY", subjectId: comment.id, organizationId: other.org.id, recipientUserId: other.owner.id,
  } });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await import("../src/scripts/send-notifications.js");
  expect(log).toHaveBeenCalledWith(JSON.stringify({ sent: 2, skipped: 1, failed: 0, purged: 0 }));
  expect(mailer.testOutbox.map(mail => mail.subject).sort()).toEqual([
    "Client Website: #1 Checkout feedback — reply from Alice Client",
    "Client Website: 1 new report from Alice Client",
  ]);
  expect(mailer.testOutbox.every(mail => mail.to === "owner@agency.example")).toBe(true);
  expect(await prisma.notification.findFirst({ where: { recipientUserId: other.owner.id } }))
    .toMatchObject({ status: "SKIPPED", skipReason: "SUBJECT_GONE" });
});

it("rolls back each triggering action if transactional notification enqueue fails", async () => {
  const site = await approvalSite();
  const guest = await widgetGuest(site, await widgetRound(site));
  const issue = await guest.issue(2);
  const create = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  await prisma.$executeRawUnsafe(`
    CREATE FUNCTION fail_phase7_enqueue() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'forced enqueue failure'; END;
    $$ LANGUAGE plpgsql`);
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER fail_phase7_enqueue BEFORE INSERT ON "Notification"
      FOR EACH ROW EXECUTE FUNCTION fail_phase7_enqueue()`);
    await guest.feedback({ clientMutationId: "rollback" }).expect(500);
    await guest.reply(issue.number).expect(500);
    await publicApproval("post", tokenFrom(create), decisionInput()).expect(500);
    expect(await prisma.issue.count()).toBe(1);
    expect(await prisma.issueComment.count()).toBe(0);
    expect(await prisma.issueActivity.count()).toBe(0);
    expect(await prisma.approvalDecision.count()).toBe(0);
    expect(await prisma.notification.count()).toBe(0);
    expect((await prisma.approvalRequest.findFirstOrThrow()).status).toBe("OPEN");
    expect(mailer.testOutbox).toHaveLength(0);
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_phase7_enqueue ON "Notification"');
    await prisma.$executeRawUnsafe("DROP FUNCTION fail_phase7_enqueue()");
  }
});

it("emails a committed creation and rotation, preserves the legacy hash and never emails a create replay", async () => {
  const site = await approvalSite();
  const input = site.createInput({ message: `Review <checkout>. ${"x".repeat(1000)} END_OF_MESSAGE` });
  const normalizedBeforeEmail = {
    environmentId: input.environmentId, deploymentId: input.deploymentId, message: input.message,
    blockersAcknowledged: false, blockerNote: null, hiddenIssueIds: [], approverName: input.approverName,
    approverEmail: input.approverEmail, clientMutationId: input.clientMutationId, supersedeRequestId: null,
  };
  const res = await site.owner.mutate("post", site.approvals, { ...input, emailLink: true }).expect(201);
  const { request: approval, link, linkEmail } = res.body.data;
  expect(linkEmail).toBe("SENT");
  const stored = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } });
  expect(stored.createPayloadHash).toBe(hashToken(JSON.stringify(input)));
  expect(stored.legacyCreatePayloadHash).toBe(hashToken(JSON.stringify(normalizedBeforeEmail)));
  expect(mailer.testOutbox[0]).toMatchObject({ to: input.approverEmail });
  expect(mailer.testOutbox[0].text).toContain(link);
  expect(mailer.testOutbox[0].html).toContain("&#60;checkout&#62;");
  expect(mailer.testOutbox[0].text).not.toContain("END_OF_MESSAGE");
  expectEmailDate(mailer.testOutbox[0], new Date(approval.expiresAt));
  for (const replay of [input, { ...input, emailLink: true }, { ...input, emailLink: false }]) {
    const response = await site.owner.mutate("post", site.approvals, replay).expect(200);
    expect(response.body.data).toMatchObject({ link: null, linkEmail: null });
  }
  const rotated = await site.owner.mutate("post", `${site.approvals}/${approval.id}/link`, { emailLink: true }).expect(200);
  expect(rotated.body.data.linkEmail).toBe("SENT");
  expect(mailer.testOutbox).toHaveLength(2);
  expect(mailer.testOutbox[1].text).toContain(rotated.body.data.link);
  expectEmailDate(mailer.testOutbox[1], new Date(rotated.body.data.request.expiresAt));
  await publicApproval("get", tokenFrom(res)).expect(401);
  await publicApproval("get", tokenFrom(rotated)).expect(200);
  const persisted = JSON.stringify(await prisma.approvalRequest.findMany({
    include: { approvers: true, linkEmailAttempts: true, linkRotations: true },
  }));
  for (const token of [tokenFrom(res), tokenFrom(rotated)]) expect(persisted).not.toContain(token);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(2);
  expect(await prisma.notification.count()).toBe(0);
});

it("returns no status for an ambiguous SMTP failure, with a usable link and no logged transport details", async () => {
  const site = await approvalSite();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const transport = vi.spyOn(mailer, "sendMailWithDeadline").mockImplementation(async (message) => {
    const current = await prisma.approvalRequest.findFirstOrThrow();
    expect(message.text).toContain("pf_ap_");
    expect(current.status).toBe("OPEN");
    throw new Error(message.text);
  });
  const input = site.createInput({ emailLink: true });
  const created = await site.owner.mutate("post", site.approvals, input).expect(201);
  const path = `${site.approvals}/${created.body.data.request.id}/link`;
  expect(created.body.data.linkEmail).toBeNull();
  await site.owner.mutate("post", site.approvals, input).expect(200);
  const rotation = { emailLink: true, clientMutationId: randomUUID() };
  const rotated = await site.owner.mutate("post", path, rotation).expect(200);
  expect(rotated.body.data.linkEmail).toBeNull();
  expect((await site.owner.mutate("post", path, rotation).expect(200)).body.data)
    .toMatchObject({ replayed: true, link: null, linkEmail: null });
  await publicApproval("get", tokenFrom(rotated)).expect(200);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(log).not.toHaveBeenCalled();
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(2);
});

it("returns all five links before the HTTP deadline when parallel SMTP sends reject or stall", async () => {
  const site = await approvalSite();
  const recipients = Array.from({ length: 5 }, (_, i) => ({ name: `Reviewer ${i}`, email: `reviewer-${i}@example.com` }));
  const { approverName: _name, approverEmail: _email, ...input } = site.createInput();
  const sendWithDeadline = mailer.sendMailWithDeadline;
  const accepted = [];
  let started = 0;
  let release;
  const allStarted = new Promise((resolve) => { release = resolve; });
  vi.spyOn(mailer, "sendMailWithDeadline").mockImplementation((message) => sendWithDeadline(message, async (_, { signal }) => {
    const index = recipients.findIndex(({ email }) => email === message.to);
    if (++started === recipients.length) release();
    await allStarted;
    if (index === 1) throw new Error("SMTP rejected");
    if (index === 3) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return;
    }
    accepted.push(message);
  }));

  const { body: { data } } = await site.owner.mutate("post", site.approvals, { ...input, approvers: recipients, emailLink: true })
    .timeout({ deadline: 14_000 }).expect(201);
  expect(started).toBe(5);
  expect(data.links.map(({ approverId }) => approverId)).toEqual(data.request.approvers.map(({ id }) => id));
  expect(data.links.map(({ linkEmail }) => linkEmail)).toEqual(["SENT", null, "SENT", null, "SENT"]);
  expect(new Set(data.links.map(({ link }) => link)).size).toBe(5);
  for (const [index, { email }] of recipients.entries()) {
    const message = accepted.find(({ to }) => to === email);
    if ([1, 3].includes(index)) expect(message).toBeUndefined();
    else expect(message.text).toContain(data.links[index].link);
  }
  expect(await prisma.approvalLinkEmailAttempt.count({ where: { approvalRequestId: data.request.id } })).toBe(5);
}, 16_000);

it("allows exactly one reservation at 19 concurrent organization attempts across requests", async () => {
  const site = await approvalSite();
  const otherEnv = await prisma.environment.create({
    data: { projectId: site.project.id, name: "Preview", slug: "preview", url: "https://preview.example.com" },
  });
  const otherDeployment = await prisma.deployment.create({ data: { environmentId: otherEnv.id, label: "v2" } });
  const first = (await site.owner.mutate("post", site.approvals, site.createInput()).expect(201)).body.data.request;
  const second = (await site.owner.mutate("post", site.approvals, site.createInput({
    environmentId: otherEnv.id, deploymentId: otherDeployment.id, approverEmail: "second@example.com",
  })).expect(201)).body.data.request;
  await prisma.$executeRaw`
    INSERT INTO "ApprovalLinkEmailAttempt" (id, "approvalRequestId", "organizationId", "createdAt")
    SELECT gen_random_uuid(), ${first.id}::uuid, ${site.org.id}::uuid, clock_timestamp() - interval '1 minute'
    FROM generate_series(1, 19)
  `;

  const results = await Promise.all([first, second].map(({ id, approvers: [approver] }) =>
    site.owner.mutate("post", `${site.approvals}/${id}/approvers/${approver.id}/link`, {
      emailLink: true, clientMutationId: randomUUID(),
    }).expect(200)));
  expect(results.map(({ body }) => body.data.linkEmail).sort()).toEqual(["RATE_LIMITED", "SENT"]);
  expect(mailer.testOutbox).toHaveLength(1);
  expect(await prisma.approvalLinkEmailAttempt.count({ where: { organizationId: site.org.id } })).toBe(20);
  expect(await prisma.approvalLinkEmailAttempt.count({ where: {
    organizationId: site.org.id, approverId: { not: null },
  } })).toBe(1);
});

it.each(["UTC", "Asia/Kolkata"])("uses an exclusive one-hour cutoff in a %s PostgreSQL session", async (zone) => {
  const site = await approvalSite();
  const { body: { data: { request: { id } } } } = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  await prisma.$transaction(async (tx) => {
    const [{ timezone }] = await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true) AS timezone`;
    expect(timezone).toBe(zone);
    const [{ nowMs }] = await tx.$queryRaw`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "nowMs"`;
    for (const [offset, count] of [[-1, 0], [0, 0], [1, 1]]) {
      await tx.$executeRaw`
        INSERT INTO "ApprovalLinkEmailAttempt" (id, "approvalRequestId", "organizationId", "createdAt")
        VALUES (gen_random_uuid(), ${id}::uuid, ${site.org.id}::uuid,
          to_timestamp(${nowMs}::bigint / 1000.0) - interval '1 hour' + ${offset}::int * interval '1 millisecond')
      `;
      expect(await countRecentApprovalLinkEmailAttempts(tx, site.org.id, nowMs)).toBe(count);
    }
  });
});

it("enforces the per-approver and rolling organization limits while still returning new links", async () => {
  const site = await approvalSite();
  const input = site.createInput();
  const created = await site.owner.mutate("post", site.approvals, input).expect(201);
  expect(created.body.data.linkEmail).toBeNull();
  const path = `${site.approvals}/${created.body.data.request.id}/link`;
  const rotations = await Promise.all(Array.from({ length: 4 }, () =>
    site.owner.mutate("post", path, { emailLink: true })));
  expect(rotations.map(res => res.status)).toEqual([200, 200, 200, 200]);
  const emails = rotations.map(res => res.body.data.linkEmail);
  const sentCount = emails.filter(email => email === "SENT").length;
  // Reservation quota is atomic under concurrency: exactly one rotation is
  // rate-limited and three attempts are reserved. A reserved rotation
  // superseded by a later concurrent one may have its queued email
  // cancelled, reporting null instead of SENT.
  expect(emails.filter(email => email === "RATE_LIMITED")).toHaveLength(1);
  expect(emails.every(email => email === "RATE_LIMITED" || email === "SENT" || email === null)).toBe(true);
  expect(rotations.every(res => res.body.data.link.includes("#token="))).toBe(true);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(3);
  const validity = await Promise.all(rotations.map(res => publicApproval("get", tokenFrom(res))));
  expect(validity.map(({ status }) => status).sort()).toEqual([200, 401, 401, 401]);

  const next = await site.owner.mutate("post", site.approvals, site.createInput({
    supersedeRequestId: created.body.data.request.id,
  })).expect(201);
  await prisma.$executeRaw`
    INSERT INTO "ApprovalLinkEmailAttempt" (id, "approvalRequestId", "organizationId", "createdAt")
    SELECT gen_random_uuid(), ${created.body.data.request.id}::uuid, ${site.org.id}::uuid, clock_timestamp()
    FROM generate_series(1, 17)
  `;
  // Unattributed historical attempts still spend the organization budget.
  const nextPath = `${site.approvals}/${next.body.data.request.id}/link`;
  const limited = await site.owner.mutate("post", nextPath, { emailLink: true }).expect(200);
  expect(limited.body.data.linkEmail).toBe("RATE_LIMITED");
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(20);
  await publicApproval("get", tokenFrom(limited)).expect(200);
  await prisma.$executeRaw`UPDATE "ApprovalLinkEmailAttempt" SET "createdAt" = clock_timestamp() - interval '61 minutes'`;
  const afterWindow = await site.owner.mutate("post", nextPath, { emailLink: true }).expect(200);
  expect(afterWindow.body.data.linkEmail).toBe("SENT");
  expect(mailer.testOutbox).toHaveLength(sentCount + 1);
});
