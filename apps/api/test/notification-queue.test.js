import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testOutbox } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { createNotificationQueue, enqueueNotifications } from "../src/modules/notifications/notifications.service.js";
import { resetDatabase } from "./reset-database.js";

const REPLY = "GUEST_REPLY";
const FEEDBACK = "GUEST_FEEDBACK";
const minute = 60_000;
const ago = (minutes) => new Date(Date.now() - minutes * minute);
const transportFailure = () => Object.assign(new Error("private transport message pf_ap_secret"), {
  code: "ECONNECTION",
});

beforeEach(async () => {
  await resetDatabase();
  testOutbox.length = 0;
});

afterAll(() => prisma.$disconnect());

async function setup() {
  const organization = await prisma.organization.create({ data: { name: "Agency", slug: "agency" } });
  const recipient = await prisma.user.create({
    data: { name: "Priya", email: "priya@example.com", emailVerifiedAt: new Date() },
  });
  const membership = await prisma.organizationMember.create({
    data: { organizationId: organization.id, userId: recipient.id },
  });
  const project = await prisma.project.create({
    data: { organizationId: organization.id, name: "Website", slug: "website" },
  });
  const environment = await prisma.environment.create({
    data: { projectId: project.id, name: "Staging", slug: "staging", url: "https://staging.example.com" },
  });
  const round = await prisma.reviewRound.create({
    data: { projectId: project.id, environmentId: environment.id, name: "Client review" },
  });

  const createSubject = (db, number = 1) => db.issue.create({
    data: { projectId: project.id, title: `Report <${number}>`, number, reviewRoundId: round.id },
  });
  const enqueue = (tx, subjectId, overrides = {}) => enqueueNotifications(tx, {
    organizationId: organization.id,
    kind: REPLY,
    subjectId,
    recipientUserIds: [recipient.id],
    ...overrides,
  });
  async function addReply() {
    return prisma.$transaction(async (tx) => {
      const subject = await createSubject(tx);
      await enqueue(tx, subject.id);
      return tx.notification.findFirstOrThrow({ where: { subjectId: subject.id } });
    });
  }
  async function addFeedback(reports) {
    await prisma.$transaction(async (tx) => {
      for (const { number, age, batchKey = round.id, recipientUserIds = [recipient.id] } of reports) {
        const subject = await createSubject(tx, number);
        await enqueue(tx, subject.id, { kind: FEEDBACK, batchKey, recipientUserIds });
        await tx.notification.updateMany({
          where: { subjectId: subject.id },
          data: { createdAt: ago(age), nextAttemptAt: ago(age) },
        });
      }
    });
  }

  return { organization, recipient, membership, round, createSubject, enqueue, addReply, addFeedback };
}

// BE-4 has no product templates. Use issues as subjects for both fixture
// kinds to exercise the handler interface with actual database deletion.
function queueWith(send, render = ({ entries }) => ({
  subject: `${entries.length} report(s)`,
  paragraphs: entries.map(({ subject }) => subject.title),
})) {
  const handler = {
    async loadSubjects(rows) {
      const subjects = await prisma.issue.findMany({
        where: { id: { in: rows.map(row => row.subjectId) } },
        select: { id: true, title: true, project: { select: { organizationId: true } } },
      });
      const byId = new Map(subjects.map(subject => [subject.id, subject]));
      return new Map(rows.flatMap(row => {
        const subject = byId.get(row.subjectId);
        return subject?.project.organizationId === row.organizationId ? [[row.id, subject]] : [];
      }));
    },
    render,
  };
  return createNotificationQueue({ handlers: { [REPLY]: handler, [FEEDBACK]: handler }, send });
}

const getRow = (id) => prisma.notification.findUniqueOrThrow({ where: { id } });
const markDue = (id) => prisma.notification.update({ where: { id }, data: { nextAttemptAt: ago(1) } });
const expireLease = (id) => prisma.notification.update({ where: { id }, data: { claimedUntil: ago(1) } });

describe("individual notifications", () => {
  it("enqueues atomically, deduplicates recipients and replays, and ignores deleted recipients", async () => {
    const t = await setup();
    await expect(prisma.$transaction(async (tx) => {
      const subject = await t.createSubject(tx);
      expect(await t.enqueue(tx, subject.id)).toBe(1);
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await prisma.issue.count()).toBe(0);
    expect(await prisma.notification.count()).toBe(0);

    const subject = await prisma.$transaction(async (tx) => {
      const created = await t.createSubject(tx);
      expect(await t.enqueue(tx, created.id, {
        recipientUserIds: [t.recipient.id, t.recipient.id, randomUUID()],
      })).toBe(1);
      expect(await t.enqueue(tx, created.id)).toBe(0);
      return created;
    });
    const replay = () => prisma.$transaction(tx => t.enqueue(tx, subject.id));
    expect(await Promise.all([replay(), replay()])).toEqual([0, 0]);
    expect(await prisma.notification.count()).toBe(1);
  });

  it("delivers once when a post-commit dispatcher races concurrent sweeps", async () => {
    const t = await setup();
    const row = await t.addReply();
    const queue = queueWith();
    await Promise.all([queue.sweep(), queue.sweep(), queue.dispatchAfterCommit(row)]);
    expect(testOutbox).toHaveLength(1);
    expect(testOutbox[0]).toMatchObject({ to: t.recipient.email, subject: "1 report(s)" });
    expect(testOutbox[0].html).toContain("Report &#60;1&#62;");
    expect(testOutbox[0].text).toContain("/account#email-notifications");
    expect(await getRow(row.id)).toMatchObject({
      status: "SENT", attempts: 1, sentAt: expect.any(Date), claimedUntil: null,
    });
  });

  it("limits a sweep to 100 due individual notifications", async () => {
    const t = await setup();
    const rows = Array.from({ length: 101 }, () => ({
      organizationId: t.organization.id, recipientUserId: t.recipient.id, kind: REPLY, subjectId: randomUUID(),
    }));
    await prisma.notification.createMany({ data: rows });
    const result = await queueWith().sweep();
    expect(result).toMatchObject({ sent: 0, skipped: 100, failed: 0 });
    expect(await prisma.notification.count({ where: { status: "PENDING" } })).toBe(1);
  }, 20_000);

  it("backs off after transport failures and fails terminally after the fifth attempt", async () => {
    const t = await setup();
    const row = await t.addReply();
    const transport = vi.fn(async () => { throw transportFailure(); });
    const queue = queueWith(transport);
    const delays = [1, 5, 15, 60, null];
    const dbTime = async () => {
      const [{ nowMs }] = await prisma.$queryRaw`
        SELECT (extract(epoch FROM clock_timestamp()::timestamptz(3)) * 1000)::bigint AS "nowMs"
      `;
      return Number(nowMs);
    };

    for (const [index, delay] of delays.entries()) {
      if (index > 0) await markDue(row.id);
      const before = await dbTime();
      const result = index === 0 ? await queue.dispatchAfterCommit(row) : await queue.sweep();
      const stored = await getRow(row.id);
      expect(result.failed).toBe(1);
      expect(stored).toMatchObject({
        status: delay ? "PENDING" : "FAILED",
        attempts: index + 1,
        claimedUntil: null,
        lastError: "Error:ECONNECTION",
      });
      if (delay) {
        expect(stored.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + delay * minute);
        expect(stored.nextAttemptAt.getTime()).toBeLessThanOrEqual(await dbTime() + delay * minute);
      }
      expect((await queue.sweep()).failed).toBe(0);
    }
    expect(transport).toHaveBeenCalledTimes(5);
  });

  it("stores only the validated values from SMTP error accessors", async () => {
    const row = await (await setup()).addReply();
    const privateText = "To: client@example.com\nReview https://example.com/#token=pf_ap_secret";
    const readName = vi.fn().mockReturnValueOnce("Error").mockReturnValue(privateText);
    const readCode = vi.fn().mockReturnValueOnce("ECONNECTION").mockReturnValue(privateText);
    const error = Object.defineProperties({}, {
      name: { get: readName },
      code: { get: readCode },
    });
    const queue = queueWith(async () => { throw error; });

    expect(await queue.sweep()).toMatchObject({ sent: 0, failed: 1 });
    expect(await getRow(row.id)).toMatchObject({
      status: "PENDING", attempts: 1, lastError: "Error:ECONNECTION",
    });
    expect(readName).toHaveBeenCalledTimes(1);
    expect(readCode).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ name: "UnexpectedError", code: "ECONNECTION" }, "TransportError:ECONNECTION"],
    [{ name: "UnexpectedError", code: "unsupported" }, "TransportError"],
    [{ name: "TypeError", code: "unsupported" }, "TypeError"],
  ])("preserves the SMTP error fallback for %j", async (error, lastError) => {
    const row = await (await setup()).addReply();
    const queue = queueWith(async () => { throw error; });

    expect(await queue.sweep()).toMatchObject({ sent: 0, failed: 1 });
    expect(await getRow(row.id)).toMatchObject({ status: "PENDING", attempts: 1, lastError });
  });

  it("times out a stalled transport and begins the retry backoff", async () => {
    const row = await (await setup()).addReply();
    const queue = queueWith((_, { signal }) => new Promise(resolve => {
      signal.addEventListener("abort", resolve, { once: true });
    }));
    expect(await queue.sweep()).toMatchObject({ sent: 0, failed: 1 });
    expect(await getRow(row.id)).toMatchObject({
      status: "PENDING", attempts: 1, lastError: "TimeoutError:ETIMEDOUT",
    });
  }, 20_000);

  it("recovers expired claims and fences a stale worker's failure", async () => {
    const row = await (await setup()).addReply();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stale = queueWith(async () => {
      entered.resolve();
      await release.promise;
      throw transportFailure();
    }).sweep();

    try {
      await entered.promise;
      const active = await getRow(row.id);
      expect(active.status).toBe("SENDING");
      expect(active.claimedUntil.getTime() - Date.now()).toBeGreaterThan(110_000);
      expect((await queueWith().sweep()).sent).toBe(0);
      await expireLease(row.id);
      expect((await queueWith().sweep()).sent).toBe(1);
    } finally {
      release.resolve();
      await stale;
    }

    expect(testOutbox).toHaveLength(1);
    expect(await getRow(row.id)).toMatchObject({ status: "SENT", attempts: 2, lastError: null });
  });

  it.each([
    ["NOT_MEMBER", (t) => prisma.organizationMember.delete({ where: { id: t.membership.id } })],
    ["EMAIL_UNVERIFIED", (t) => prisma.user.update({
      where: { id: t.recipient.id }, data: { emailVerifiedAt: null },
    })],
    ["TURNED_OFF", (t) => prisma.notificationPreference.create({
      data: { userId: t.recipient.id, kind: REPLY, enabled: false },
    })],
    ["SUBJECT_GONE", (_, row) => prisma.issue.delete({ where: { id: row.subjectId } })],
  ])("skips %s at send time", async (skipReason, change) => {
    const t = await setup();
    const row = await t.addReply();
    await change(t, row);
    expect(await queueWith().sweep()).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
    expect(await getRow(row.id)).toMatchObject({ status: "SKIPPED", skipReason, sentAt: null });
    expect(testOutbox).toHaveLength(0);
  });
});

describe("feedback batching", () => {
  it("waits for quiet, never dispatches immediately, and claims an entire large batch once", async () => {
    const t = await setup();
    await t.addFeedback([{ number: 1, age: 4 }, { number: 2, age: 1 }]);
    const queue = queueWith();
    const row = await prisma.notification.findFirstOrThrow({ where: { kind: FEEDBACK } });
    await queue.dispatchAfterCommit(row);
    expect((await queue.sweep()).sent).toBe(0);

    await t.addFeedback(Array.from({ length: 20 }, (_, i) => ({ number: i + 3, age: 3 })));
    await prisma.notification.updateMany({ data: { createdAt: ago(3) } });
    const outcomes = await Promise.all([queue.sweep(), queue.sweep(), queue.sweep()]);
    expect(outcomes.reduce((total, entry) => total + entry.sent, 0)).toBe(22);
    expect(testOutbox.map(message => message.subject)).toEqual(["22 report(s)"]);
    const sent = await prisma.notification.findMany();
    expect(sent.every(entry => entry.status === "SENT" && entry.attempts === 1)).toBe(true);
    expect(new Set(sent.map(entry => entry.sentAt.getTime())).size).toBe(1);
  });

  it("forces a growing group at the maximum wait while keeping recipients and rounds separate", async () => {
    const t = await setup();
    const otherRecipient = await prisma.user.create({
      data: { email: "other@example.com", emailVerifiedAt: new Date() },
    });
    await prisma.organizationMember.create({
      data: { organizationId: t.organization.id, userId: otherRecipient.id },
    });
    await t.addFeedback([
      { number: 1, age: 16 },
      { number: 2, age: 0.5, recipientUserIds: [t.recipient.id, otherRecipient.id] },
      { number: 3, age: 0.5, batchKey: randomUUID() },
    ]);
    expect((await queueWith().sweep()).sent).toBe(2);
    expect(testOutbox.map(message => message.subject)).toEqual(["2 report(s)"]);
    expect(await prisma.notification.count({ where: { status: "PENDING" } })).toBe(2);
  });

  it("retries a failed batch atomically with backoff even when fresh reports arrive", async () => {
    const t = await setup();
    await t.addFeedback([{ number: 1, age: 3 }, { number: 2, age: 3 }]);
    const before = Date.now();
    const failure = await queueWith(async () => { throw transportFailure(); }).sweep();
    expect(failure).toMatchObject({ sent: 0, failed: 1 });
    const failed = await prisma.notification.findMany();
    for (const row of failed) {
      expect(row).toMatchObject({ status: "PENDING", attempts: 1, lastError: "Error:ECONNECTION" });
      expect(row.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + minute);
    }
    expect(new Set(failed.map(row => row.nextAttemptAt.getTime())).size).toBe(1);

    await t.addFeedback([{ number: 3, age: 0.5 }]);
    const queue = queueWith();
    expect((await queue.sweep()).sent).toBe(0);
    await prisma.notification.updateMany({ where: { attempts: 1 }, data: { nextAttemptAt: ago(1) } });
    expect((await queue.sweep()).sent).toBe(2);
    expect(testOutbox.map(message => message.subject)).toEqual(["2 report(s)"]);
    expect(await prisma.notification.count({ where: { attempts: 0, status: "PENDING" } })).toBe(1);
  });

  it("sends a ready fresh batch while an earlier cohort is backing off", async () => {
    const t = await setup();
    await t.addFeedback([{ number: 1, age: 3 }, { number: 2, age: 3 }]);
    expect((await queueWith(async () => { throw transportFailure(); }).sweep()).failed).toBe(1);
    await t.addFeedback([{ number: 3, age: 16 }, { number: 4, age: 0.5 }]);
    expect((await queueWith().sweep()).sent).toBe(2);
    expect(testOutbox[0].text).toContain("Report <3>");
    expect(testOutbox[0].text).toContain("Report <4>");
    expect(await prisma.notification.count({ where: { status: "PENDING", attempts: 1 } })).toBe(2);
  });

  it("recovers an expired batch together and keeps a stale acknowledgement from marking a retry sent", async () => {
    const t = await setup();
    await t.addFeedback([{ number: 1, age: 3 }, { number: 2, age: 3 }]);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stale = queueWith(async () => {
      entered.resolve();
      await release.promise;
    }).sweep();

    try {
      await entered.promise;
      await t.addFeedback([{ number: 3, age: 0.5 }]);
      expect((await queueWith().sweep()).sent).toBe(0);
      await prisma.notification.updateMany({ where: { status: "SENDING" }, data: { claimedUntil: ago(1) } });
      const recovery = await queueWith(async () => { throw transportFailure(); }).sweep();
      expect(recovery).toMatchObject({ sent: 0, failed: 1 });
    } finally {
      release.resolve();
      await stale;
    }
    expect(await prisma.notification.count({ where: { status: "PENDING", attempts: 2 } })).toBe(2);
    expect(await prisma.notification.count({ where: { status: "PENDING", attempts: 0 } })).toBe(1);
  });

  it("skips a missing subject without hiding surviving reports", async () => {
    const t = await setup();
    await t.addFeedback([{ number: 1, age: 3 }, { number: 2, age: 3 }]);
    await prisma.issue.deleteMany({ where: { number: 1 } });
    expect(await queueWith().sweep()).toMatchObject({ sent: 1, skipped: 1, failed: 0 });
    expect(testOutbox.map(message => message.subject)).toEqual(["1 report(s)"]);
    expect(await prisma.notification.count({ where: { status: "SKIPPED", skipReason: "SUBJECT_GONE" } })).toBe(1);
  });

  it("keeps subject skips when preparing the surviving reports fails", async () => {
    const t = await setup();
    await t.addFeedback([{ number: 1, age: 3 }, { number: 2, age: 3 }]);
    await prisma.issue.deleteMany({ where: { number: 1 } });
    const message = "To: client@example.com\nReview https://example.com/#token=pf_ap_secret\nPrivate email body";
    const queue = queueWith(undefined, () => { throw new TypeError(message); });
    expect(await queue.sweep()).toMatchObject({ sent: 0, skipped: 1, failed: 1 });
    const rows = await prisma.notification.findMany({ orderBy: { status: "asc" } });
    expect(rows).toMatchObject([
      { status: "PENDING", lastError: "PreparationError:TypeError" },
      { status: "SKIPPED", skipReason: "SUBJECT_GONE" },
    ]);
  });
});

it("purges only terminal records past 30 days and preserves unregistered queue work", async () => {
  const t = await setup();
  const rows = ["SENT", "SKIPPED", "FAILED", "PENDING", "SENDING", "SENT"].map((status, index) => ({
    id: randomUUID(), organizationId: t.organization.id, recipientUserId: t.recipient.id,
    kind: REPLY, subjectId: randomUUID(), status, createdAt: ago((index === 5 ? 29 : 31) * 24 * 60),
  }));
  await prisma.notification.createMany({ data: rows });
  expect(await createNotificationQueue().sweep()).toEqual({ sent: 0, skipped: 0, failed: 0, purged: 3 });
  const kept = await prisma.notification.findMany({ select: { id: true } });
  expect(kept.map(({ id }) => id).sort()).toEqual(rows.slice(3).map(({ id }) => id).sort());
});
