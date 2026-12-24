import {
  clientReplyResponseSchema, clientReportResponseSchema, clientReportsResponseSchema,
} from "@pinforth/shared";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { waitForPendingMail } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { approvalSite } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";
import { widgetGuest, widgetRound } from "./widget-report-fixtures.js";

beforeEach(resetDatabase);
afterAll(async () => {
  await waitForPendingMail();
  await prisma.$disconnect();
});

async function setup() {
  const site = await approvalSite();
  const round = await widgetRound(site);
  const guest = await widgetGuest(site, round);
  return { site, round, guest };
}

it("pages only the caller's reports and maps every status, with counts across all pages", async () => {
  const { site, round, guest } = await setup();
  const sameRound = await widgetGuest(site, round, "Another reviewer");
  const differentRound = await widgetRound(site);
  const otherSite = await approvalSite("rival");
  const otherProject = await widgetGuest(otherSite, await widgetRound(otherSite));
  const statuses = [
    ["NEW", null, "RECEIVED"], ["IN_PROGRESS", null, "IN_PROGRESS"],
    ["READY_FOR_VERIFICATION", null, "FIX_BEING_CHECKED"], ["VERIFIED", null, "FIXED_AND_CHECKED"],
    ["CLOSED", "RESOLVED", "FIXED_AND_CHECKED"], ["CLOSED", "WONT_FIX", "NOT_CHANGING"],
    ["CLOSED", "DUPLICATE", "NOT_CHANGING"], ["CLOSED", "NOT_A_BUG", "NOT_CHANGING"],
    ["CLOSED", "OTHER", "CLOSED"], ["CLOSED", null, "CLOSED"],
  ];
  for (const [index, [status, closeReason]] of statuses.entries()) {
    await guest.issue(index + 1, { status, closeReason, description: "Private description" });
  }
  await sameRound.issue(20);
  await site.issue(21);
  await guest.issue(22, { reviewRoundId: differentRound.id });
  await otherProject.issue(30, { guestLinkId: guest.link.id, reviewRoundId: round.id });
  await otherProject.issue(31);

  const first = await guest.as("get", "/reports?limit=3").expect(200).expect("Cache-Control", "no-store");
  const page = clientReportsResponseSchema.parse(first.body.data);
  expect(page.counts).toEqual({
    RECEIVED: 1, IN_PROGRESS: 1, FIX_BEING_CHECKED: 1, FIXED_AND_CHECKED: 2, NOT_CHANGING: 3, CLOSED: 2,
  });
  expect(page.reports.map(report => report.number)).toEqual([10, 9, 8]);
  const next = await guest.as("get", `/reports?cursor=${page.pagination.nextCursor}`).expect(200);
  expect(next.body.data.counts).toEqual(page.counts);
  const all = [...page.reports, ...next.body.data.reports].reverse();
  expect(all.map(({ progress }) => progress)).toEqual(statuses.map(([, reason, state]) => ({
    state, reason: state === "NOT_CHANGING" ? reason : null,
  })));
  expect(first.text).not.toContain("Private description");

  for (const number of [20, 21, 22, 30, 31]) {
    await guest.as("get", `/reports/${number}`).expect(404);
    await guest.reply(number).expect(404);
  }
  await sameRound.as("get", "/reports/1").expect(404);
  await otherProject.as("get", "/reports/1").expect(404);
  expect((await otherProject.as("get", "/reports").expect(200)).body.data.reports.map(row => row.number))
    .toEqual([31]);
});

it("returns safe summaries and pages public comments oldest first with an ID tie-breaker", async () => {
  const { guest, site, round } = await setup();
  const other = await widgetGuest(site, round, "Outsider");
  const issue = await guest.issue(1, { description: "Private description" });
  const createdAt = new Date("2026-11-25T12:00:00.000Z");
  const lastTeamReplyAt = new Date("2026-11-25T13:00:00.000Z");
  const later = new Date("2026-11-25T14:00:00.000Z");
  const ids = [
    "2b3cbf59-2c4a-41db-980d-15136330b4e1",
    "2b3cbf59-2c4a-41db-980d-15136330b4e2",
    "2b3cbf59-2c4a-41db-980d-15136330b4e3",
  ];
  await prisma.issueComment.createMany({ data: [
    { id: ids[1], issueId: issue.id, createdAt, body: "Guest comment", authorKind: "GUEST", guestLinkId: guest.link.id,
      guestName: "Alice Client", guestEmail: "secret@example.com" },
    { id: ids[0], issueId: issue.id, createdAt, body: "First team comment", authorId: site.owner.id },
    { id: ids[2], issueId: issue.id, createdAt: lastTeamReplyAt, body: "Historical member" },
    { issueId: issue.id, createdAt: later, body: "Internal secret", visibility: "INTERNAL" },
    { issueId: issue.id, createdAt: later, body: "Deleted secret", deletedAt: later },
    { issueId: issue.id, createdAt: later, body: "Other guest secret", authorKind: "GUEST", guestLinkId: other.link.id },
  ] });

  const first = await guest.as("get", "/reports/1?limit=1").expect(200).expect("Cache-Control", "no-store");
  const page = clientReportResponseSchema.parse(first.body.data);
  expect(page.report).toMatchObject({ publicCommentCount: 3, lastTeamReplyAt: lastTeamReplyAt.toISOString() });
  expect(page.comments).toMatchObject([{ id: ids[0], author: { kind: "TEAM", name: "owner" } }]);
  const next = await guest.as("get", `/reports/1?cursor=${page.pagination.nextCursor}`).expect(200);
  const rest = clientReportResponseSchema.parse(next.body.data);
  expect(rest.comments.map(({ id, author }) => ({ id, author }))).toEqual([
    { id: ids[1], author: { kind: "YOU", name: "Alice Client" } },
    { id: ids[2], author: { kind: "TEAM", name: null } },
  ]);
  expect(rest.pagination).toEqual({ limit: 50, hasMore: false, nextCursor: null });
  for (const secret of ["Private description", "secret@example.com", "Internal secret", "Deleted secret", "Other guest secret"]) {
    expect(first.text + next.text).not.toContain(secret);
  }
  expect((await guest.as("get", "/reports").expect(200)).body.data.reports[0]).toEqual(page.report);
});

it("creates one reply across concurrent retries, copies identity, and doesn't create an activity", async () => {
  const { guest } = await setup();
  const issue = await guest.issue(1, { status: "CLOSED", closeReason: "DUPLICATE" });
  await guest.issue(2);
  const replies = await Promise.all([guest.reply(1, " More context "), guest.reply(1)]);
  expect(replies.map(response => response.status).sort()).toEqual([200, 201]);
  expect(replies[0].body).toEqual(replies[1].body);
  expect(replies[0].headers["cache-control"]).toBe("no-store");
  const { comment } = clientReplyResponseSchema.parse(replies[0].body.data);
  expect(comment).toMatchObject({ body: "More context", author: { kind: "YOU", name: "Alice Client" } });
  expect(await prisma.issueComment.findUnique({ where: { id: comment.id } })).toMatchObject({
    issueId: issue.id, authorKind: "GUEST", authorId: null, visibility: "PUBLIC", guestLinkId: guest.link.id,
    guestName: guest.link.reviewerName, guestEmail: guest.link.reviewerEmail, clientMutationId: "reply-1",
  });
  expect(await prisma.issueComment.count()).toBe(1);
  expect(await prisma.issueActivity.count({ where: { issueId: issue.id } })).toBe(0);
  expect(await prisma.issue.findUnique({ where: { id: issue.id } })).toMatchObject({ status: "CLOSED" });
  for (const conflict of [await guest.reply(1, "changed"), await guest.reply(2)]) {
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  }
  expect(await prisma.notification.count({ where: { kind: "GUEST_REPLY", subjectId: comment.id } })).toBe(1);
});

it("returns 404 and enqueues nothing when a deleted reply is replayed", async () => {
  const { site, guest } = await setup();
  const issue = await guest.issue(1);
  const created = clientReplyResponseSchema.parse((await guest.reply(1, "More context").expect(201)).body.data).comment;
  expect(await prisma.notification.count({ where: { kind: "GUEST_REPLY", subjectId: created.id } })).toBe(1);

  await site.owner.as("delete", `${site.path}/issues/${issue.number}/comments/${created.id}`).expect(200);
  expect(await prisma.issueComment.findUniqueOrThrow({ where: { id: created.id } }).then(row => row.deletedAt)).toBeInstanceOf(Date);

  const replay = await guest.reply(1, "More context").expect(404);
  expect(replay.body.code).toBe("NOT_FOUND");
  expect(await prisma.issueComment.count()).toBe(1);
  expect(await prisma.notification.count({ where: { kind: "GUEST_REPLY", subjectId: created.id } })).toBe(1);
});

it("rejects malformed cursors, invalid inputs and foreign origins, and advertises CORS GET", async () => {
  const { guest } = await setup();
  await guest.issue(1);
  const preflight = await guest.as("options", "/reports").set("Access-Control-Request-Method", "GET").expect(204);
  expect(preflight.headers["access-control-allow-methods"]).toContain("GET");
  expect(preflight.headers["access-control-allow-origin"]).toBe(guest.origin);
  for (const path of ["/reports?cursor=bogus", "/reports/1?cursor=bogus"]) {
    const response = await guest.as("get", path).expect(400).expect("Cache-Control", "no-store");
    expect(response.body.code).toBe("BAD_REQUEST");
  }
  for (const path of ["/reports?limit=51", "/reports?extra=1", "/reports/0", "/reports/1?limit=101"]) {
    const response = await guest.as("get", path).expect(400);
    expect(response.body.code).toBe("VALIDATION_ERROR");
  }
  const origin = await guest.as("get", "/reports", "https://other.example").expect(403);
  expect(origin.headers["access-control-allow-origin"]).toBeUndefined();
  const invalidBody = await guest.as("post", "/reports/1/comments")
    .send({ body: "safe", clientMutationId: "id", "private invalid key": true }).expect(400);
  expect(invalidBody.text).not.toContain("private invalid key");
  await guest.as("post", "/reports/1/comments").send({ body: "a".repeat(66_000), clientMutationId: "id" })
    .expect(413).expect("Cache-Control", "no-store");
});

it.each([
  [401, ({ guest }) => prisma.guestSession.update({ where: { id: guest.session.id }, data: { expiresAt: new Date(0) } })],
  [401, ({ guest }) => prisma.guestAccessLink.update({ where: { id: guest.link.id }, data: { expiresAt: new Date(0) } })],
  [401, ({ guest }) => prisma.guestAccessLink.update({ where: { id: guest.link.id }, data: { revokedAt: new Date() } })],
  [403, ({ round }) => prisma.reviewRound.update({ where: { id: round.id }, data: { status: "CLOSED" } })],
])("enforces widget access on all report routes (%i)", async (status, revokeAccess) => {
  const t = await setup();
  await t.guest.issue(1);
  await revokeAccess(t);
  await t.guest.as("get", "/reports").expect(status).expect("Cache-Control", "no-store");
  await t.guest.as("get", "/reports/1").expect(status);
  await t.guest.reply(1).expect(status);
  expect(await prisma.issueComment.count()).toBe(0);
});

it("refuses a reply that passed initial auth while link revocation commits first", async () => {
  const { guest } = await setup();
  await guest.issue(1);
  const acquired = Promise.withResolvers();
  const release = Promise.withResolvers();
  const revoke = prisma.$transaction(async (tx) => {
    await tx.guestAccessLink.update({ where: { id: guest.link.id }, data: { revokedAt: new Date() } });
    acquired.resolve();
    await release.promise;
    await tx.guestSession.update({ where: { id: guest.session.id }, data: { revokedAt: new Date() } });
  }, { timeout: 10_000 });
  await acquired.promise;
  const reply = guest.reply(1).then(response => response);
  try {
    await vi.waitFor(async () => {
      const [waiting] = await prisma.$queryRaw`
        SELECT 1 AS blocked FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE 'SELECT id FROM "GuestAccessLink"%FOR SHARE' LIMIT 1`;
      expect(waiting?.blocked).toBe(1);
    });
  } finally {
    release.resolve();
    await revoke;
  }
  expect((await reply).status).toBe(401);
  expect(await prisma.issueComment.count()).toBe(0);
  expect(await prisma.notification.count()).toBe(0);
});

it("uses one read budget across report endpoints and a separate reply budget per link", async () => {
  const { guest } = await setup();
  await guest.issue(1);
  const enabled = env.AUTH_RATE_LIMIT;
  env.AUTH_RATE_LIMIT = true;
  try {
    for (let i = 0; i < 150; i++) await guest.as("get", i % 2 ? "/reports/1" : "/reports").expect(200);
    await guest.as("get", "/reports/1").expect(429).expect("Cache-Control", "no-store");
    await guest.reply(1).expect(201);
    for (let i = 1; i < 20; i++) await guest.reply(1).expect(200);
    await guest.reply(1).expect(429);
  } finally {
    env.AUTH_RATE_LIMIT = enabled;
  }
}, 25_000);
