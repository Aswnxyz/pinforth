import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import pg from "pg";
import { createApprovalRequestSchema } from "@pinforth/shared";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import * as mailer from "../src/lib/mailer.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { dispatchApprovalLinkEmail, readApprovalDispatchWindow, sweepApprovalLinkEmails, withApprovalDeliveryLock } from "../src/modules/approvals/approval-link-email.service.js";
import { changeOpenApproval, createApprovalRequest } from "../src/modules/approvals/approvals.service.js";
import { hashToken } from "../src/modules/auth/tokens.js";
import { approvalSite, publicApproval } from "./approval-fixtures.js";
import { assertTestDatabase } from "./database-url.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(async () => {
  await resetDatabase();
  mailer.testOutbox.length = 0;
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

const tokenFrom = (link) => new URLSearchParams(new URL(link).hash.slice(1)).get("token");

async function createWithoutDispatch(site) {
  const body = site.createInput({ emailLink: true });
  return createApprovalRequest(site.project, site.owner.id, createApprovalRequestSchema.parse(body), body);
}

async function agePending(id) {
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "createdAt" = clock_timestamp() - interval '1 minute'
    WHERE id = ${id}::uuid
  `;
}

it("replaces and withdraws without waiting for in-flight delivery, while a same-key replay returns immediately", async () => {
  const site = await approvalSite();
  const { body: { data: { request } } } = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  const approverId = request.approvers[0].id;
  const legacyPath = `${site.approvals}/${request.id}/link`;
  const scopedPath = `${site.approvals}/${request.id}/approvers/${approverId}/link`;
  let entered;
  let release;
  const transportEntered = new Promise((resolve) => { entered = resolve; });
  const transportPaused = new Promise((resolve) => { release = resolve; });
  const tokensAtSend = [];
  const transport = vi.spyOn(mailer, "sendMailWithDeadline").mockImplementation(async (message) => {
    const { tokenHash } = await prisma.approvalApprover.findUniqueOrThrow({ where: { id: approverId } });
    const [, token] = /#token=(pf_ap_[\w-]+)/.exec(message.text);
    tokensAtSend.push({ actual: tokenHash, expected: hashToken(token) });
    if (tokensAtSend.length === 1) {
      entered();
      await transportPaused;
    }
  });

  const firstInput = { clientMutationId: randomUUID(), emailLink: true };
  const secondInput = { clientMutationId: randomUUID(), emailLink: true };
  const first = site.owner.mutate("post", legacyPath, firstInput).expect(200).then((response) => response.body.data);
  await transportEntered;
  let second;
  try {
    // No waiting for the paused SMTP send: the replacement commits at once,
    // its queued email is cancelled by the withdrawal below, and the
    // in-flight send is allowed to finish for a now-invalid link.
    second = site.owner.mutate("post", scopedPath, secondInput).expect(200).then((response) => response.body.data);
    const issuedSecond = await second;
    expect(issuedSecond.linkEmail).toBeNull();
    const replay = await site.owner.mutate("post", scopedPath, firstInput).expect(200);
    expect(replay.body.data).toMatchObject({ replayed: true, link: null, linkEmail: null });
    expect(await prisma.approvalLinkRotation.count()).toBe(2);
    expect(await prisma.approvalLinkEmailAttempt.count()).toBe(2);
    expect(transport).toHaveBeenCalledTimes(1);
    await site.owner.mutate("post", `${site.approvals}/${request.id}/withdraw`).expect(200);
    const attempts = await prisma.approvalLinkEmailAttempt.findMany({ orderBy: { createdAt: "asc" } });
    expect(attempts.map(({ deliveryState }) => deliveryState)).toEqual(["SENDING", "SKIPPED"]);
  } finally {
    release();
  }
  const issuedFirst = await first;
  expect(issuedFirst.linkEmail).toBe("SENT");
  expect(tokensAtSend).toHaveLength(1);
  for (const { actual, expected } of tokensAtSend) expect(actual).toBe(expected);
  expect(await prisma.approvalLinkEmailAttempt.findMany({ orderBy: { createdAt: "asc" } }))
    .toMatchObject([{ deliveryState: "SENT" }, { deliveryState: "SKIPPED", encryptedLink: null }]);
  await publicApproval("get", tokenFrom(issuedFirst.link)).expect(401);
}, 12_000);

it("recovers an encrypted rotation committed before interruption without reserving again", async () => {
  const site = await approvalSite();
  const { body: { data: { request } } } = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  const input = { clientMutationId: randomUUID(), emailLink: true };
  const rotated = await changeOpenApproval(site.project, site.owner.id, request.id, "link", input);
  const id = rotated.issued.deliveryId;
  const pending = await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id } });
  expect(pending).toMatchObject({ deliveryState: "PENDING", encryptedLink: expect.any(String) });
  expect(JSON.stringify(pending)).not.toContain(tokenFrom(rotated.link));
  expect(mailer.testOutbox).toHaveLength(0);
  await agePending(id);
  const replay = await site.owner.mutate("post", `${site.approvals}/${request.id}/link`, input).expect(200);
  expect(replay.body.data).toMatchObject({ replayed: true, link: null, linkEmail: null });
  expect(await sweepApprovalLinkEmails()).toBe(0);
  expect(await sweepApprovalLinkEmails()).toBe(0);
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(1);
  expect(await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id } }))
    .toMatchObject({ deliveryState: "SENT", encryptedLink: null, sendUntil: null });
  expect(mailer.testOutbox).toHaveLength(1);
  expect(mailer.testOutbox[0].text).toContain(rotated.link);
  await publicApproval("get", tokenFrom(rotated.link)).expect(200);
});

it("drops queued work made stale by rotation, supersession, or a changed token hash", async () => {
  for (const operation of ["rotate", "supersede", "hash"]) {
    const site = await approvalSite(`agency-${operation}`);
    const { request, links: [{ approverId, deliveryId, link }] } = await createWithoutDispatch(site);
    await agePending(deliveryId);
    if (operation === "rotate") {
      await site.owner.mutate("post", `${site.approvals}/${request.id}/link`).expect(200);
    } else if (operation === "supersede") {
      await site.owner.mutate("post", site.approvals, site.createInput({ supersedeRequestId: request.id })).expect(201);
    } else {
      await prisma.approvalApprover.update({ where: { id: approverId }, data: { tokenHash: hashToken("replacement") } });
    }

    await sweepApprovalLinkEmails();
    expect(await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id: deliveryId } }))
      .toMatchObject({ deliveryState: "SKIPPED", encryptedLink: null });
    expect(mailer.testOutbox).toHaveLength(0);
    const result = await publicApproval("get", tokenFrom(link)).expect(operation === "supersede" ? 200 : 401);
    if (operation === "supersede") expect(result.body.data.status).toBe("SUPERSEDED");
  }
});

it("records an interrupted claim as unknown and does not resend it", async () => {
  const site = await approvalSite();
  const { request, links: [{ deliveryId }] } = await createWithoutDispatch(site);
  // Simulate a committed claim whose process died before recording the SMTP result.
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "deliveryState" = 'SENDING', "encryptedLink" = NULL, "encryptionKeyId" = NULL,
      "sendUntil" = clock_timestamp() - interval '1 second'
    WHERE id = ${deliveryId}::uuid
  `;
  expect(await sweepApprovalLinkEmails()).toBe(0);
  expect(await dispatchApprovalLinkEmail(deliveryId, request.id)).toBe("UNKNOWN");
  expect(await prisma.approvalLinkEmailAttempt.count()).toBe(1);
  expect(mailer.testOutbox).toHaveLength(0);
});

it.each([["SENT", undefined], ["FAILED", 550]])("reconciles a recovered UNKNOWN with a definitive %s without resending", async (state, responseCode) => {
  const site = await approvalSite();
  const transport = vi.spyOn(mailer, "sendMailWithDeadline").mockImplementationOnce(async () => {
    const [attempt] = await prisma.approvalLinkEmailAttempt.findMany();
    expect(attempt.deliveryState).toBe("SENDING");
    await prisma.$executeRaw`
      UPDATE "ApprovalLinkEmailAttempt"
      SET "sendUntil" = clock_timestamp() - interval '1 second'
      WHERE id = ${attempt.id}::uuid
    `;
    await sweepApprovalLinkEmails();
    expect(await dispatchApprovalLinkEmail(attempt.id, attempt.approvalRequestId)).toBe("UNKNOWN");
    if (responseCode) throw Object.assign(new Error("SMTP rejected"), { responseCode });
  });
  const input = site.createInput({ emailLink: true });
  const { body: { data } } = await site.owner.mutate("post", site.approvals, input).expect(201);
  expect(data.linkEmail).toBe(state);
  const [attempt] = await prisma.approvalLinkEmailAttempt.findMany();
  expect(attempt).toMatchObject({ deliveryState: state, encryptedLink: null, sendUntil: null });
  await site.owner.mutate("post", site.approvals, input).expect(200);
  await sweepApprovalLinkEmails();
  expect(transport).toHaveBeenCalledTimes(1);
});

it.each([
  [550, "FAILED", "FAILED"],
  [undefined, "UNKNOWN", null],
])("keeps one reservation and records SMTP response %s as %s", async (responseCode, state, linkEmail) => {
  const site = await approvalSite();
  vi.spyOn(mailer, "sendMailWithDeadline").mockRejectedValue(Object.assign(new Error("Transport failure"), { responseCode }));
  const body = site.createInput({ emailLink: true });
  const response = await site.owner.mutate("post", site.approvals, body).expect(201);
  expect(response.body.data.linkEmail).toBe(linkEmail);
  await site.owner.mutate("post", site.approvals, body).expect(200);
  expect(await sweepApprovalLinkEmails()).toBe(0);
  expect(mailer.sendMailWithDeadline).toHaveBeenCalledTimes(1);
  const rows = await prisma.approvalLinkEmailAttempt.findMany();
  expect(rows).toMatchObject([{ deliveryState: state, encryptedLink: null, sendUntil: null, dispatchStartedAt: expect.any(Date) }]);
});

it("reuses a session connection only after successfully unlocking, including SMTP failure", async () => {
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  const id = randomUUID();
  try {
    let session;
    const send = async () => {
      const inUse = await prisma.$queryRaw`SELECT pg_try_advisory_lock(hashtextextended(${"pinforth-approval-link-send:" + id}, 0)) AS acquired`;
      expect(inUse[0].acquired).toBe(false);
      throw new Error("SMTP failed");
    };
    await expect(withApprovalDeliveryLock(pool, id, send)).rejects.toThrow("SMTP failed");
    const firstSession = await pool.query("SELECT pg_backend_pid() AS pid");
    session = firstSession.rows[0].pid;
    expect(await withApprovalDeliveryLock(pool, id, async () => "SENT")).toBe("SENT");
    expect((await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(session);
    expect((await pool.query("SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()"))
      .rows[0].count).toBe(0);
  } finally {
    await pool.end();
  }
});

it.each(["false", "error", "timeout"])("destroys a session when unlock returns %s", async (failure) => {
  const client = new EventEmitter();
  client.release = vi.fn();
  client.query = vi.fn().mockResolvedValueOnce({ rows: [{ acquired: true }] });
  if (failure === "false") client.query.mockResolvedValueOnce({ rows: [{ unlocked: false }] });
  else if (failure === "error") client.query.mockRejectedValueOnce(new Error("query failed"));
  else client.query.mockReturnValueOnce(new Promise(() => {}));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(withApprovalDeliveryLock({ connect: async () => client }, randomUUID(), async () => "SENT", 25))
    .resolves.toBe("SENT");
  expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(JSON.parse(warn.mock.calls[0][0])).toEqual({
    event: "approval_delivery_unlock_failed", reason: { false: "lock_not_owned", error: "query_failed", timeout: "timeout" }[failure],
  });
});

it("preserves confirmed SMTP acceptance in the API and the outbox when unlock times out", async () => {
  const site = await approvalSite();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const connect = pg.Pool.prototype.connect;
  const releaseObservers = [];
  vi.spyOn(pg.Pool.prototype, "connect").mockImplementation(function (...args) {
    const connection = connect.apply(this, args);
    if (this.options.application_name !== "pinforth-approval-delivery") return connection;
    return connection.then((client) => {
      const query = client.query.bind(client);
      client.query = (sql, ...params) => String(sql).includes("pg_advisory_unlock")
        ? new Promise(() => {}) : query(sql, ...params);
      releaseObservers.push(vi.spyOn(client, "release"));
      return client;
    });
  });
  const input = site.createInput({ emailLink: true });
  const { body: { data } } = await site.owner.mutate("post", site.approvals, input).expect(201);
  expect(data).toMatchObject({ linkEmail: "SENT", links: [{ linkEmail: "SENT" }] });
  expect(await prisma.approvalLinkEmailAttempt.findMany({ where: { approvalRequestId: data.request.id } }))
    .toMatchObject([{ deliveryState: "SENT", encryptedLink: null }]);
  expect(releaseObservers).toHaveLength(1);
  expect(releaseObservers[0]).toHaveBeenCalledExactlyOnceWith(true);
  expect(JSON.parse(warn.mock.calls[0][0])).toEqual({ event: "approval_delivery_unlock_failed", reason: "timeout" });
  await site.owner.mutate("post", site.approvals, input).expect(200);
  await sweepApprovalLinkEmails();
  expect(mailer.testOutbox).toHaveLength(1);
}, 12_000);

it("rejects session pooling when both URLs authenticate as the same backend role", async () => {
  const client = new EventEmitter();
  client.release = vi.fn();
  client.query = vi.fn().mockResolvedValue({ rows: [{ database: "pinforth", role: "same_role" }] });
  const send = vi.fn();
  await expect(withApprovalDeliveryLock({ connect: async () => client }, randomUUID(), send, 25,
    { database: "pinforth", role: "same_role" })).rejects.toThrow("separate PgBouncer backend role");
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(send).not.toHaveBeenCalled();
});

it.skipIf(!process.env.TEST_APPROVAL_PGBOUNCER_ADMIN_URL)("dispatches a pending job with separate one-slot PgBouncer session pools", async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_APPROVAL_PGBOUNCER_ADMIN_URL });
  await admin.connect();
  try {
    const { rows: config } = await admin.query("SHOW CONFIG");
    expect(config).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "default_pool_size", value: "1" }),
      expect.objectContaining({ key: "reserve_pool_size", value: "0" }),
      expect.objectContaining({ key: "server_reset_query", value: "DISCARD ALL" }),
    ]));
    expect(env.APPROVAL_DELIVERY_DATABASE_MODE).toBe("session");
    const site = await approvalSite();
    const { request, links: [{ deliveryId }] } = await createWithoutDispatch(site);
    await agePending(deliveryId);
    expect(await sweepApprovalLinkEmails()).toBe(0);
    expect(await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id: deliveryId } }))
      .toMatchObject({ approvalRequestId: request.id, deliveryState: "SENT" });
    expect(mailer.testOutbox).toHaveLength(1);
    const [{ database, role }] = await prisma.$queryRaw`SELECT current_database() AS database, session_user::text AS role`;
    const deliveryRole = new URL(env.APPROVAL_DELIVERY_DATABASE_URL).username;
    expect(deliveryRole).not.toBe(role);
    const { rows: pools } = await admin.query("SHOW POOLS");
    expect(pools).toEqual(expect.arrayContaining([role, deliveryRole].map((user) =>
      expect.objectContaining({ database, user, pool_mode: "session", sv_active: 1, cl_waiting: 0 }))));
  } finally {
    await admin.end();
  }
}, 15_000);

it.skipIf(process.env.TEST_APPROVAL_CROSS_CLUSTER !== "1")("rejects a same-named database on a different cluster before SMTP", async () => {
  assertTestDatabase(env.APPROVAL_DELIVERY_DATABASE_URL);
  expect(env.APPROVAL_DELIVERY_DATABASE_MODE).toBe("session");
  const other = new pg.Client({ connectionString: env.APPROVAL_DELIVERY_DATABASE_URL });
  await other.connect();
  try {
    const identitySql = "SELECT current_database() AS database, session_user::text AS role";
    const { rows: [deliveryIdentity] } = await other.query(identitySql);
    const [applicationIdentity] = await prisma.$queryRaw`SELECT current_database() AS database, session_user::text AS role`;
    expect(deliveryIdentity.database).toBe(applicationIdentity.database);
    expect(deliveryIdentity.role).not.toBe(applicationIdentity.role);
    const site = await approvalSite();
    const { request, links: [{ deliveryId }] } = await createWithoutDispatch(site);
    await expect(dispatchApprovalLinkEmail(deliveryId, request.id)).rejects.toThrow("share a PostgreSQL advisory-lock domain");
    expect(await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id: deliveryId } }))
      .toMatchObject({ deliveryState: "PENDING", dispatchStartedAt: null, encryptedLink: expect.any(String) });
    expect(mailer.testOutbox).toHaveLength(0);
  } finally {
    await other.end();
  }
});

it("bounds a stalled query on an already connected session and frees its pool slot", async () => {
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  const id = randomUUID();
  let stalledPid;
  const send = vi.fn();
  try {
    const stall = {
      connect: async () => {
        const client = await pool.connect();
        stalledPid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const query = client.query.bind(client);
        client.query = () => query("SELECT pg_sleep(30)");
        vi.spyOn(client, "release");
        stall.client = client;
        return client;
      },
    };
    await expect(withApprovalDeliveryLock(stall, id, send, 50)).rejects.toThrow("timed out");
    expect(stall.client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(send).not.toHaveBeenCalled();
    expect(await withApprovalDeliveryLock(pool, id, async () => "SENT")).toBe("SENT");
    expect((await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid).not.toBe(stalledPid);
  } finally {
    await pool.end();
  }
});

it("does not invoke SMTP when rendering finishes after the fifteen-second start deadline", async () => {
  const site = await approvalSite();
  const render = mailer.renderEmail;
  const realNow = performance.now.bind(performance);
  const transport = vi.spyOn(mailer, "sendMailWithDeadline");
  let clock;
  vi.spyOn(mailer, "renderEmail").mockImplementationOnce((...args) => {
    const message = render(...args);
    // Simulate time passing just before the transport call, after the claim.
    clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + 16_000);
    return message;
  });
  try {
    const { body: { data } } = await site.owner.mutate("post", site.approvals, site.createInput({ emailLink: true })).expect(201);
    expect(data.linkEmail).toBe("FAILED");
    expect(await prisma.approvalLinkEmailAttempt.findMany({ where: { approvalRequestId: data.request.id } }))
      .toMatchObject([{ deliveryState: "FAILED", dispatchStartedAt: expect.any(Date) }]);
    expect(transport).not.toHaveBeenCalled();
  } finally {
    clock?.mockRestore();
  }
});

it("retains all twenty noon permits until the delayed start has left the rolling hour", async () => {
  const site = await approvalSite();
  const { request } = await createWithoutDispatch(site);
  const noon = BigInt(Date.parse("2026-12-14T12:00:00Z"));
  // All permits are issued at noon. A sender may start at noon + five seconds,
  // but the database need not observe that SMTP event for the cap to hold.
  await prisma.$executeRaw`
    INSERT INTO "ApprovalLinkEmailAttempt" (id, "organizationId", "approvalRequestId", "dispatchStartedAt")
    SELECT gen_random_uuid(), ${site.org.id}::uuid, ${request.id}::uuid, to_timestamp(${noon}::bigint / 1000.0)
    FROM generate_series(1, 20)
  `;
  for (const now of [noon + 3_600_001n, noon + 3_605_000n, noon + 3_614_999n]) {
    expect(await readApprovalDispatchWindow(prisma, site.org.id, now))
      .toEqual({ count: 20n, nextMs: noon + 3_615_000n });
  }
  expect(await readApprovalDispatchWindow(prisma, site.org.id, noon + 3_615_000n))
    .toEqual({ count: 0n, nextMs: null });
});

it("returns a link with null email status when only dispatch capacity is exhausted", async () => {
  const site = await approvalSite();
  const { request } = await createWithoutDispatch(site);
  await prisma.$executeRaw`
    INSERT INTO "ApprovalLinkEmailAttempt" (id, "organizationId", "approvalRequestId", "createdAt", "dispatchStartedAt")
    SELECT gen_random_uuid(), ${site.org.id}::uuid, ${request.id}::uuid,
      clock_timestamp() - interval '90 minutes', clock_timestamp() - interval '1 minute'
    FROM generate_series(1, 20)
  `;
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "createdAt" = clock_timestamp() - interval '1 minute'
    WHERE "approvalRequestId" = ${request.id}::uuid AND "deliveryState" = 'PENDING'
  `;
  const response = await site.owner.mutate("post", `${site.approvals}/${request.id}/link`, {
    clientMutationId: randomUUID(), emailLink: true,
  }).expect(200);
  expect(response.body.data).toMatchObject({ link: expect.stringContaining("#token="), linkEmail: null });
  expect(await prisma.approvalLinkEmailAttempt.findFirstOrThrow({ where: { deliveryState: "PENDING" } }))
    .toMatchObject({ dispatchStartedAt: null, deliveryReason: "DISPATCH_QUOTA", nextDeliveryAt: expect.any(Date) });
  expect(mailer.testOutbox).toHaveLength(0);
});

it("defer-releases the 21st SMTP start across competing workers and keeps other organizations moving", async () => {
  const site = await approvalSite();
  const other = await approvalSite("other");
  const { request, links: [first] } = await createWithoutDispatch(site);
  // A replacement in a separate environment shares the organization dispatch window.
  const environment = await prisma.environment.create({
    data: { projectId: site.project.id, name: "Other", slug: "other", url: "https://other.example.com" },
  });
  const deployment = await prisma.deployment.create({ data: { environmentId: environment.id, label: "v2" } });
  const body = site.createInput({ environmentId: environment.id, deploymentId: deployment.id, emailLink: true });
  const second = await createApprovalRequest(site.project, site.owner.id, createApprovalRequestSchema.parse(body), body);
  const third = await createWithoutDispatch(other);
  await agePending(first.deliveryId);
  await agePending(second.links[0].deliveryId);
  await agePending(third.links[0].deliveryId);
  await prisma.$executeRaw`
    INSERT INTO "ApprovalLinkEmailAttempt" (id, "organizationId", "approvalRequestId", "createdAt", "dispatchStartedAt")
    SELECT gen_random_uuid(), ${site.org.id}::uuid, ${request.id}::uuid,
      clock_timestamp() - interval '90 minutes', clock_timestamp() - interval '59 minutes'
    FROM generate_series(1, 19)
  `;
  await Promise.all([sweepApprovalLinkEmails(), sweepApprovalLinkEmails()]);
  const rows = await prisma.approvalLinkEmailAttempt.findMany({
    where: { id: { in: [first.deliveryId, second.links[0].deliveryId] } },
  });
  expect(rows.map(({ deliveryState }) => deliveryState).sort()).toEqual(["PENDING", "SENT"]);
  expect(rows.find(({ deliveryState }) => deliveryState === "PENDING"))
    .toMatchObject({ dispatchStartedAt: null, deliveryReason: "DISPATCH_QUOTA", nextDeliveryAt: expect.any(Date) });
  expect(mailer.testOutbox).toHaveLength(2);
  expect(await prisma.approvalLinkEmailAttempt.count({
    where: { organizationId: site.org.id, dispatchStartedAt: { not: null } },
  })).toBe(20);
  await sweepApprovalLinkEmails();
  expect(mailer.testOutbox).toHaveLength(2);
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "dispatchStartedAt" = clock_timestamp() - interval '1 hour 5 seconds'
    WHERE "organizationId" = ${site.org.id}::uuid AND "deliveryState" IS NULL
  `;
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "nextDeliveryAt" = clock_timestamp() - interval '1 second'
    WHERE "organizationId" = ${site.org.id}::uuid AND "deliveryState" = 'PENDING'
  `;
  await Promise.all([sweepApprovalLinkEmails(), sweepApprovalLinkEmails()]);
  expect(mailer.testOutbox).toHaveLength(2);
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "dispatchStartedAt" = clock_timestamp() - interval '61 minutes'
    WHERE "organizationId" = ${site.org.id}::uuid AND "deliveryState" IS NULL
  `;
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "nextDeliveryAt" = clock_timestamp() - interval '1 second'
    WHERE "organizationId" = ${site.org.id}::uuid AND "deliveryState" = 'PENDING'
  `;
  await sweepApprovalLinkEmails();
  expect(mailer.testOutbox).toHaveLength(3);
  expect(await prisma.approvalLinkEmailAttempt.count({ where: { organizationId: site.org.id } })).toBe(21);
});

it("expires before decryption, quarantines known corrupt data, and delivers a valid legacy record", async () => {
  const [expired, corrupt, legacy] = await Promise.all(["expired", "corrupt", "legacy"].map(async slug =>
    (await createWithoutDispatch(await approvalSite(slug))).links[0].deliveryId));
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "createdAt" = clock_timestamp() - interval '61 minutes',
      "encryptedLink" = 'invalid-ciphertext'
    WHERE id = ${expired}::uuid
  `;
  await agePending(corrupt);
  await agePending(legacy);
  await prisma.approvalLinkEmailAttempt.update({ where: { id: corrupt }, data: { encryptedLink: "invalid-ciphertext" } });
  await prisma.approvalLinkEmailAttempt.update({ where: { id: legacy }, data: { encryptionKeyId: null } });
  expect(await sweepApprovalLinkEmails()).toBe(0);
  for (const [id, deliveryState, deliveryReason] of [
    [expired, "SKIPPED", "EXPIRED"], [corrupt, "FAILED", "AUTHENTICATION_FAILED"], [legacy, "SENT", null],
  ]) {
    expect(await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id } }))
      .toMatchObject({ deliveryState, deliveryReason, encryptedLink: null, encryptionKeyId: null });
  }
  await sweepApprovalLinkEmails();
  expect(mailer.testOutbox).toHaveLength(1);
});

it("defers a missing historical key without erasing its recoverable ciphertext", async () => {
  const { links: [{ deliveryId: id }] } = await createWithoutDispatch(await approvalSite());
  const { encryptedLink, encryptionKeyId } = await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id } });
  await agePending(id);
  await prisma.approvalLinkEmailAttempt.update({ where: { id }, data: { encryptionKeyId: "f".repeat(32) } });
  expect(await sweepApprovalLinkEmails()).toBe(0);
  expect(await prisma.approvalLinkEmailAttempt.findUniqueOrThrow({ where: { id } })).toMatchObject({
    deliveryState: "PENDING", deliveryReason: "KEY_UNAVAILABLE", encryptedLink, nextDeliveryAt: expect.any(Date),
  });
  expect(mailer.testOutbox).toHaveLength(0);
  await prisma.approvalLinkEmailAttempt.update({ where: { id }, data: { encryptionKeyId, nextDeliveryAt: null } });
  await sweepApprovalLinkEmails();
  expect(mailer.testOutbox).toHaveLength(1);
});

it.each([false, true])("validates replacement keys consistently on both routes with enforcement=%s", async (required) => {
  const original = env.APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY;
  env.APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY = required;
  try {
    const site = await approvalSite();
    const { body: { data: { request } } } = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
    for (const suffix of ["/link", `/approvers/${request.approvers[0].id}/link`]) {
      const path = `${site.approvals}/${request.id}${suffix}`;
      await site.owner.mutate("post", path).expect(required ? 400 : 200);
      await site.owner.mutate("post", path, { clientMutationId: " " }).expect(400);
      const input = { clientMutationId: randomUUID(), emailLink: true };
      await site.owner.mutate("post", path, input).expect(200);
      expect((await site.owner.mutate("post", path, input).expect(200)).body.data)
        .toMatchObject({ replayed: true, link: null, linkEmail: null });
    }
    expect(mailer.testOutbox).toHaveLength(2);
  } finally {
    env.APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY = original;
  }
});
