import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import app from "../src/app.js";
import { testOutbox, waitForPendingMail } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { cookieValue, credentials, WEB_ORIGIN } from "./helpers.js";
import { resetDatabase } from "./reset-database.js";

/** Phase 12a backend: docs/contracts/client-experience-v1.md §3 (BE-1 to BE-3). */

const SITE = "https://staging.example.com";
const DAY = 86_400_000;
const actorHeader = "X-Pinforth-Expected-Actor";
const data = (res) => res.body.data;

beforeEach(async () => {
  await resetDatabase();
  testOutbox.length = 0;
});
afterAll(() => prisma.$disconnect());

async function account(name) {
  const res = await request(app).post("/api/v1/auth/signup").set("Origin", WEB_ORIGIN)
    .send(credentials({ name, email: `${name}@example.com` })).expect(201);
  await waitForPendingMail();
  const id = data(res).user.id;
  await prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  const cookie = `pf_access=${cookieValue(res, "pf_access")}`;
  return { id, as: (method, path) => request(app)[method](path).set("Origin", WEB_ORIGIN).set("Cookie", cookie) };
}

async function site() {
  const owner = await account("owner");
  const member = await account("member");
  const org = await prisma.organization.create({
    data: { name: "Agency", slug: "agency", members: { create: [{ userId: owner.id, role: "OWNER" }, { userId: member.id, role: "MEMBER" }] } },
  });
  const project = await prisma.project.create({ data: { name: "Website", slug: "website", organizationId: org.id } });
  const environment = await prisma.environment.create({ data: { name: "Staging", slug: "staging", url: SITE, projectId: project.id } });
  const base = `/api/v1/organizations/${org.id}/projects/${project.slug}/reviewers`;
  const invite = (body, actor = owner) => actor.as("post", base).set(actorHeader, actor.id).send(body);
  const act = (method, path, actor = owner) => actor.as(method, `${base}${path}`).set(actorHeader, actor.id);
  // Sign-up verification emails aren't part of what these tests check.
  await waitForPendingMail();
  testOutbox.length = 0;
  return { owner, member, org, project, environment, base, invite, act };
}

const tokenOf = (inviteUrl) => new URL(inviteUrl).hash.replace("#invite=", "");
const guest = (path, body) => request(app).post(`/api/v1/guest/reviewers/${path}`).set("Origin", WEB_ORIGIN).send(body);
const widget = (method, path, token, origin = SITE) => {
  const call = request(app)[method](`/api/v1/widget${path}`).set("Origin", origin);
  return token ? call.set("Authorization", `Bearer ${token}`) : call;
};

/** Opens the invite, takes the handoff to the site and exchanges it, like a device would. */
async function signIn(inviteToken, environmentId) {
  const handoff = await guest("handoff", { token: inviteToken, environmentId }).expect(200);
  const code = new URL(data(handoff).siteUrl).hash.replace("#pf_handoff=", "");
  const exchange = await widget("post", "/sessions/exchange").send({ handoffCode: code }).expect(200);
  return data(exchange);
}

async function invited(t, body = {}) {
  const res = await t.invite({ email: "priya@example.com", name: "Priya", openEnvironmentIds: [t.environment.id], ...body }).expect(201);
  return { result: data(res), token: tokenOf(data(res).inviteUrl) };
}

const report = (token, body = {}) => widget("post", "/issues", token).send({
  description: "The checkout button overlaps the footer\nOn iPhone only", pageUrl: `${SITE}/checkout`,
  context: { viewport: { width: 390, height: 844 }, composeMs: 42_000 }, clientMutationId: crypto.randomUUID(), ...body,
});

describe("inviting clients", () => {
  it("invites, opens a review round, emails the link and lists the client", async () => {
    const t = await site();
    const { result } = await invited(t);
    expect(result.emailStatus).toBe("SENT");
    expect(result.openedRounds).toEqual([expect.objectContaining({ environmentId: t.environment.id, name: "Client review" })]);
    expect(result.reviewer).toMatchObject({ email: "priya@example.com", name: "Priya", status: "INVITED", activeDevices: 0 });
    expect(result.inviteUrl).toMatch(/\/review#invite=pf_rl_[A-Za-z0-9_-]{32}$/);
    expect(testOutbox).toHaveLength(1);
    expect(testOutbox[0]).toMatchObject({ to: "priya@example.com", subject: "Agency invited you to review Website" });
    expect(testOutbox[0].text).toContain(result.inviteUrl);

    const list = await t.member.as("get", t.base).expect(200);
    expect(data(list).reviewers.map((reviewer) => reviewer.email)).toEqual(["priya@example.com"]);
    await t.invite({ email: "other@example.com" }, t.member).expect(403);
  });

  it("refuses an active email, reactivates a removed one and leaves an open round alone", async () => {
    const t = await site();
    const { result } = await invited(t);
    const again = await t.invite({ email: "Priya@Example.com" }).expect(409);
    expect(again.body.code).toBe("REVIEWER_EXISTS");

    await t.act("delete", `/${result.reviewer.id}`).expect(204);
    const back = await invited(t);
    expect(back.result.reviewer).toMatchObject({ id: result.reviewer.id, status: "INVITED" });
    expect(back.result.openedRounds).toEqual([]);
    expect(await prisma.reviewRound.count({ where: { status: "ACTIVE" } })).toBe(1);
  });

  it("rejects another project's environment", async () => {
    const t = await site();
    const other = await prisma.project.create({ data: { name: "Other", slug: "other", organizationId: t.org.id } });
    const elsewhere = await prisma.environment.create({ data: { name: "Staging", slug: "staging", url: "https://other.example.com", projectId: other.id } });
    const res = await t.invite({ email: "priya@example.com", openEnvironmentIds: [elsewhere.id] }).expect(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(await prisma.projectReviewer.count()).toBe(0);
  });

  it("keeps clients' hidden links out of the one-off link lists", async () => {
    const t = await site();
    const { token } = await invited(t);
    await signIn(token, t.environment.id);
    const links = await t.owner.as("get", `/api/v1/organizations/${t.org.id}/projects/website/environments/${t.environment.id}/guest-links`).expect(200);
    expect(data(links).guestLinks).toEqual([]);
    const rounds = await t.owner.as("get", `/api/v1/organizations/${t.org.id}/projects/website/review-rounds`).expect(200);
    expect(data(rounds).reviewRounds[0].activeLinksCount).toBe(0);
  });
});

describe("client sign-in and devices", () => {
  it("works on two devices, and a resend replaces the link without signing anyone out", async () => {
    const t = await site();
    const { result, token } = await invited(t);
    const landing = await guest("open", { token }).expect(200);
    expect(data(landing)).toEqual({
      reviewer: { name: "Priya" }, project: { name: "Website" },
      environments: [{ id: t.environment.id, name: "Staging", url: SITE }], target: null,
    });

    const phone = await signIn(token, t.environment.id);
    expect(phone).toMatchObject({ kind: "REVIEWER", reviewRound: null, reviewer: { name: "Priya", email: "priya@example.com" } });
    expect(phone.sessionToken).toMatch(/^pf_rs_/);
    expect(Date.parse(phone.expiresAt) - Date.now()).toBeGreaterThan(29 * DAY);
    const laptop = await signIn(token, t.environment.id);

    const resent = await t.act("post", `/${result.reviewer.id}/invite`).send({}).expect(200);
    await guest("open", { token }).expect(401);
    await guest("open", { token: tokenOf(data(resent).inviteUrl) }).expect(200);
    await widget("get", "/reports", phone.sessionToken).expect(200);
    await widget("get", "/reports", laptop.sessionToken).expect(200);

    const list = await t.owner.as("get", t.base).expect(200);
    expect(data(list).reviewers[0]).toMatchObject({ status: "ACTIVE", activeDevices: 2 });
  });

  it("ends sessions and links when a client is removed or signed out", async () => {
    const t = await site();
    const { result, token } = await invited(t);
    const device = await signIn(token, t.environment.id);

    await t.act("post", `/${result.reviewer.id}/sign-out`).send({}).expect(200);
    await widget("get", "/reports", device.sessionToken).expect(401);

    const again = await signIn(token, t.environment.id);
    await t.act("delete", `/${result.reviewer.id}`).expect(204);
    await widget("get", "/reports", again.sessionToken).expect(401);
    await guest("open", { token }).expect(401);
    await t.act("delete", `/${result.reviewer.id}`).expect(204);
  });

  it("extends a session only after a day, never past 90 days, and refuses other origins", async () => {
    const t = await site();
    const { token } = await invited(t);
    const device = await signIn(token, t.environment.id);
    const where = { reviewerId: { not: null } };

    const before = await prisma.guestSession.findFirstOrThrow({ where });
    await widget("get", "/reports", device.sessionToken).expect(200);
    expect((await prisma.guestSession.findFirstOrThrow({ where })).expiresAt).toEqual(before.expiresAt);

    const soon = new Date(Date.now() + 2 * DAY);
    await prisma.guestSession.updateMany({ where, data: { lastUsedAt: new Date(Date.now() - 2 * DAY), expiresAt: soon } });
    await widget("get", "/reports", device.sessionToken).expect(200);
    const extended = await prisma.guestSession.findFirstOrThrow({ where });
    expect(extended.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * DAY);

    const cap = new Date(Date.now() + 5 * DAY);
    await prisma.guestSession.updateMany({ where, data: { lastUsedAt: new Date(Date.now() - 2 * DAY), absoluteExpiresAt: cap } });
    await widget("get", "/reports", device.sessionToken).expect(200);
    expect((await prisma.guestSession.findFirstOrThrow({ where })).expiresAt).toEqual(cap);

    await widget("get", "/reports", device.sessionToken, "https://evil.example.com").expect(403);
  });

  it("answers a link request the same way, and only emails invited clients", async () => {
    const t = await site();
    const { token } = await invited(t);
    testOutbox.length = 0;

    const unknown = await guest("link-request", { email: "nobody@example.com" }).expect(202);
    expect(data(unknown)).toEqual({ sent: true });
    await waitForPendingMail();
    expect(testOutbox).toHaveLength(0);

    await guest("link-request", { email: "PRIYA@example.com" }).expect(202);
    await waitForPendingMail();
    expect(testOutbox).toHaveLength(1);
    const fresh = testOutbox[0].text.match(/review#invite=(pf_rl_[A-Za-z0-9_-]{32})/)[1];
    await guest("open", { token }).expect(401);
    await guest("open", { token: fresh }).expect(200);
  });

  it("signs one device out", async () => {
    const t = await site();
    const { token } = await invited(t);
    const device = await signIn(token, t.environment.id);
    await widget("delete", "/sessions/current", device.sessionToken).expect(204);
    await widget("get", "/reports", device.sessionToken).expect(401);
    await widget("delete", "/sessions/current", device.sessionToken).expect(204);
  });
});

describe("client reports", () => {
  it("takes one box, derives the title and keeps the timing", async () => {
    const t = await site();
    const { result, token } = await invited(t);
    const device = await signIn(token, t.environment.id);

    const res = await report(device.sessionToken).expect(201);
    expect(data(res).issue).toMatchObject({ title: "The checkout button overlaps the footer", type: "BUG", priority: "MEDIUM", reviewRound: null });
    const issue = await prisma.issue.findFirstOrThrow();
    expect(issue).toMatchObject({ reviewerId: result.reviewer.id, guestName: "Priya", guestEmail: "priya@example.com", source: "WIDGET" });
    expect(issue.context.composeMs).toBe(42_000);

    await report(device.sessionToken, { description: "  ", clientMutationId: crypto.randomUUID() }).expect(400);
    const titled = await report(device.sessionToken, { title: "Old widget", type: "DESIGN", priority: "HIGH", clientMutationId: crypto.randomUUID() }).expect(201);
    expect(data(titled).issue).toMatchObject({ title: "Old widget", type: "DESIGN", priority: "HIGH" });
    await report(device.sessionToken, { context: { viewport: { width: 1, height: 1 }, composeMs: -1 } }).expect(400);
  });

  it("replays by the client's own key", async () => {
    const t = await site();
    const { token } = await invited(t);
    const device = await signIn(token, t.environment.id);
    const id = crypto.randomUUID();
    const first = await report(device.sessionToken, { clientMutationId: id }).expect(201);
    const replay = await report(device.sessionToken, { clientMutationId: id }).expect(200);
    expect(data(replay).issue.number).toBe(data(first).issue.number);
    expect(await prisma.issue.count()).toBe(1);
  });

  it("pauses sending without a review, keeps reading, and follows the next round", async () => {
    const t = await site();
    const { token } = await invited(t);
    const device = await signIn(token, t.environment.id);
    await report(device.sessionToken).expect(201);

    await prisma.reviewRound.updateMany({ data: { status: "CLOSED" } });
    const paused = await report(device.sessionToken).expect(409);
    expect(paused.body.code).toBe("REVIEW_PAUSED");
    expect(data(await widget("get", "/reports", device.sessionToken).expect(200)).reports).toHaveLength(1);

    const next = await prisma.reviewRound.create({ data: { projectId: t.project.id, environmentId: t.environment.id, name: "Round 2" } });
    await report(device.sessionToken).expect(201);
    expect((await prisma.issue.findFirstOrThrow({ orderBy: { number: "desc" } })).reviewRoundId).toBe(next.id);
    expect(data(await widget("get", "/reports", device.sessionToken).expect(200)).reports).toHaveLength(2);
  });

  it("shows a client only their own reports", async () => {
    const t = await site();
    const priya = await invited(t);
    const sam = await invited(t, { email: "sam@example.com", name: "Sam" });
    const priyaDevice = await signIn(priya.token, t.environment.id);
    const samDevice = await signIn(sam.token, t.environment.id);
    await report(priyaDevice.sessionToken).expect(201);
    expect(data(await widget("get", "/reports", samDevice.sessionToken).expect(200)).reports).toEqual([]);
  });

  it("refuses a handoff when no review is open", async () => {
    const t = await site();
    const { token } = await invited(t);
    await prisma.reviewRound.updateMany({ data: { status: "CLOSED" } });
    const landing = await guest("open", { token }).expect(200);
    expect(data(landing).environments).toEqual([]);
    const res = await guest("handoff", { token, environmentId: t.environment.id }).expect(409);
    expect(res.body.code).toBe("REVIEW_PAUSED");
  });
});

describe("install check", () => {
  it("marks a known site as seen, at most every five minutes, and ignores unknown ones", async () => {
    const t = await site();
    await widget("post", "/seen").send({ version: "1.4.0" }).expect(204);
    const seen = await prisma.environment.findUniqueOrThrow({ where: { id: t.environment.id } });
    expect(seen.widgetVersion).toBe("1.4.0");
    expect(seen.widgetLastSeenAt).toBeInstanceOf(Date);

    await widget("post", "/seen").send({ version: "1.5.0" }).expect(204);
    expect((await prisma.environment.findUniqueOrThrow({ where: { id: t.environment.id } })).widgetVersion).toBe("1.4.0");

    await widget("post", "/seen", null, "https://unknown.example.com").send({}).expect(204);
    const project = await t.owner.as("get", `/api/v1/organizations/${t.org.id}/projects/website`).expect(200);
    expect(data(project).project.environments[0].widget).toMatchObject({ version: "1.4.0" });
  });
});
