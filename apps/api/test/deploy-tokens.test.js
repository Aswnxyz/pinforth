import { createHash, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { deployTokenSecretSchema } from "@pinforth/shared";
import app from "../src/app.js";
import { waitForPendingMail } from "../src/lib/mailer.js";
import { prisma } from "../src/lib/prisma.js";
import { cookieValue, credentials, WEB_ORIGIN } from "./helpers.js";
import { resetDatabase } from "./reset-database.js";

const ciPath = "/api/v1/deployments";
const actorHeader = "X-Pinforth-Expected-Actor";
const day = 86_400_000;
const data = (res) => res.body.data;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const ci = (body, secret) => {
  const call = request(app).post(ciPath);
  if (secret) call.set("Authorization", `Bearer ${secret}`);
  return call.send(body);
};

async function account(name, verified = true) {
  const res = await request(app).post("/api/v1/auth/signup").set("Origin", WEB_ORIGIN)
    .send(credentials({ name, email: `${name}@example.com` })).expect(201);
  await waitForPendingMail();
  const id = data(res).user.id;
  if (verified) await prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  const cookie = `pf_access=${cookieValue(res, "pf_access")}`;
  return {
    id, cookie,
    as: (method, path) => request(app)[method](path).set("Origin", WEB_ORIGIN).set("Cookie", cookie),
  };
}

async function site() {
  const owner = await account("owner");
  const org = await prisma.organization.create({
    data: { name: "Agency", slug: "agency", members: { create: { userId: owner.id, role: "OWNER" } } },
  });
  const project = await prisma.project.create({ data: { name: "Website", slug: "website", organizationId: org.id } });
  const environment = await prisma.environment.create({
    data: { name: "Staging", slug: "staging", url: "https://staging.example.com", projectId: project.id },
  });
  const environmentPath = (id) => `/api/v1/organizations/${org.id}/projects/${project.slug}/environments/${id}`;
  const tokenPath = `${environmentPath(environment.id)}/deploy-tokens`;
  const deploymentPath = `${environmentPath(environment.id)}/deployments`;
  const scope = { organizationId: org.id, projectId: project.id, environmentId: environment.id };
  const create = (body = { name: "CI" }, actor = owner, path = tokenPath) =>
    actor.as("post", path).set(actorHeader, actor.id).send(body);
  const revoke = (id, actor = owner, path = tokenPath) =>
    actor.as("delete", `${path}/${id}`).set(actorHeader, actor.id);
  async function join(actor, role) {
    return prisma.organizationMember.create({ data: { organizationId: org.id, userId: actor.id, role } });
  }
  async function anotherEnvironment() {
    return prisma.environment.create({
      data: { name: "Preview", slug: "preview", url: "https://preview.example.com", projectId: project.id },
    });
  }
  return { owner, org, project, environment, scope, environmentPath, tokenPath, deploymentPath,
    create, revoke, join, anotherEnvironment };
}

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

it("protects team writes and scopes token listing and revocation to the environment", async () => {
  const t = await site();
  const admin = await account("admin");
  const member = await account("member", false);
  const unverified = await account("unverified", false);
  const outsider = await account("outsider");
  await t.join(admin, "ADMIN");
  await t.join(member, "MEMBER");
  await t.join(unverified, "ADMIN");
  await t.owner.as("post", t.tokenPath).send({ name: "Missing actor" }).expect(400);
  await t.create({}, admin).set(actorHeader, t.owner.id).expect(409);
  await t.create({ name: "Denied" }, member).expect(403);
  expect((await t.create({ name: "Denied" }, unverified).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  const created = await t.create({ name: "Admin CI" }, admin).expect(201);
  const { token, secret } = data(created);
  expect(created.headers["cache-control"]).toBe("no-store");
  expect(token.createdBy).toEqual({ id: admin.id, name: "admin" });
  const memberList = await member.as("get", t.tokenPath).expect(200);
  expect(data(memberList)).toEqual({ tokens: [token] });
  expect(memberList.headers["cache-control"]).toBe("no-store");

  const other = await t.anotherEnvironment();
  const otherPath = `${t.environmentPath(other.id)}/deploy-tokens`;
  expect(data(await t.owner.as("get", otherPath).expect(200)).tokens).toEqual([]);
  await t.revoke(token.id, t.owner, otherPath).expect(404);
  await t.revoke("invalid-id").expect(404);
  await t.revoke(token.id, member).expect(403);
  expect((await t.revoke(token.id, unverified).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  await outsider.as("get", t.tokenPath).expect(404);
  await t.revoke(token.id, outsider).expect(404);
  expect((await request(app).get(t.tokenPath).expect(401)).headers["cache-control"]).toBe("no-store");
  expect((await request(app).get(`${t.tokenPath}/${token.id}`)
    .set("Authorization", `Bearer ${secret}`).expect(401)).headers["cache-control"]).toBe("no-store");
  const revoked = await t.revoke(token.id, admin).expect(200);
  expect(revoked.headers["cache-control"]).toBe("no-store");
  expect(data(revoked).token.revokedAt).not.toBeNull();
  expect(data(await t.revoke(token.id).expect(200))).toEqual(data(revoked));
  const stored = await prisma.deployToken.findUniqueOrThrow({ where: { id: token.id } });
  expect(stored.revokedById).toBe(admin.id);
  expect(JSON.stringify([memberList.body, revoked.body])).not.toContain(secret);
  expect(JSON.stringify([memberList.body, revoked.body])).not.toContain(stored.tokenHash);
  await expect(prisma.environment.delete({ where: { id: t.environment.id } })).rejects.toMatchObject({ code: "P2003" });
  await prisma.user.delete({ where: { id: admin.id } });
  expect(await prisma.deployToken.findUniqueOrThrow({ where: { id: token.id } }))
    .toMatchObject({ createdById: null, revokedById: null });
  expect(data(await t.owner.as("get", t.tokenPath).expect(200)).tokens[0].createdBy).toBeNull();
});

it("validates token input, uses bounded expiry and stores only the SHA-256 digest", async () => {
  const t = await site();
  for (const input of [{ name: "" }, { name: "x".repeat(81) }, { name: "CI", expiresInDays: 0 },
    { name: "CI", expiresInDays: 366 }, { name: "CI", expiresInDays: 1.5 }, { name: "CI", environmentId: t.environment.id }]) {
    await t.create(input).expect(400);
  }
  const { token, secret } = data(await t.create({ name: ` ${"x".repeat(80)} ` }).expect(201));
  expect(token.name).toHaveLength(80);
  expect(deployTokenSecretSchema.safeParse(secret).success).toBe(true);
  expect(Buffer.from(secret.slice("pf_dep_".length), "base64url")).toHaveLength(32);
  expect(Date.parse(token.expiresAt) - Date.parse(token.createdAt)).toBe(365 * day);
  const persisted = await prisma.deployToken.findUniqueOrThrow({ where: { id: token.id } });
  expect(persisted).toMatchObject({ ...t.scope, tokenHash: sha256(secret), createdById: t.owner.id });
  expect(JSON.stringify(persisted)).not.toContain(secret);
  const short = data(await t.create({ name: "Short", expiresInDays: 1 }).expect(201));
  expect(Date.parse(short.token.expiresAt) - Date.parse(short.token.createdAt)).toBe(day);
  expect(short.secret).not.toEqual(secret);
  const listed = await t.owner.as("get", t.tokenPath).expect(200);
  expect(data(listed).tokens.map(({ id }) => id)).toEqual([short.token.id, token.id]);
});

it("enforces the active-token cap atomically and lists expired and revoked tokens", async () => {
  const t = await site();
  const now = Date.now();
  const seed = (name, fields = {}) => ({
    ...t.scope, name, tokenHash: sha256(randomUUID()), expiresAt: new Date(now + day), ...fields,
  });
  await prisma.deployToken.createMany({
    data: [
      ...Array.from({ length: 9 }, (_, i) => seed(`Active ${i}`)),
      seed("Expired", { expiresAt: new Date(now - day) }),
      seed("Revoked", { revokedAt: new Date(now - 1000) }),
    ],
  });
  const results = await Promise.all([t.create({ name: "Concurrent one" }), t.create({ name: "Concurrent two" })]);
  expect(results.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(results.find(({ status }) => status === 409).body.code).toBe("DEPLOY_TOKEN_LIMIT");
  const tokens = data(await t.owner.as("get", t.tokenPath).expect(200)).tokens;
  expect(tokens).toHaveLength(12);
  expect(tokens).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "Expired", revokedAt: null }),
    expect.objectContaining({ name: "Revoked", revokedAt: expect.any(String) }),
  ]));
  const other = await t.anotherEnvironment();
  await t.create({ name: "Separate scope" }, t.owner, `${t.environmentPath(other.id)}/deploy-tokens`).expect(201);
  await t.revoke(data(results.find(({ status }) => status === 201)).token.id).expect(200);
  await t.create({ name: "Replacement" }).expect(201);
});

it("rejects browser requests and cookie authentication before processing a deployment", async () => {
  const t = await site();
  const { secret } = data(await t.create().expect(201));
  for (const origin of [WEB_ORIGIN, "https://untrusted.example", "null", ""]) {
    const response = await ci({ label: "browser" }, secret).set("Origin", origin).expect(403);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  }
  const preflight = await request(app).options(ciPath).set("Origin", WEB_ORIGIN)
    .set("Access-Control-Request-Method", "POST").expect(403);
  expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
  const cookie = await ci({ label: "cookie" }).set("Cookie", t.owner.cookie).expect(401);
  expect(cookie.headers["www-authenticate"]).toBe("Bearer");
  expect(cookie.headers["access-control-allow-origin"]).toBeUndefined();
  await ci({ label: "token" }, secret).set("Cookie", "pf_access=invalid").expect(201);
  expect(await prisma.deployment.count()).toBe(1);
});

it("returns the same Bearer challenge for unknown, expired, revoked or out-of-scope tokens", async () => {
  const t = await site();
  const expired = data(await t.create({ name: "Expired" }).expect(201));
  const revoked = data(await t.create({ name: "Revoked" }).expect(201));
  const mismatched = data(await t.create({ name: "Wrong project" }).expect(201));
  const anotherProject = await prisma.project.create({
    data: { name: "Other", slug: "other", organizationId: t.org.id },
  });
  await prisma.deployToken.update({ where: { id: expired.token.id }, data: { expiresAt: new Date(0) } });
  await prisma.deployToken.update({ where: { id: mismatched.token.id }, data: { projectId: anotherProject.id } });
  await t.revoke(revoked.token.id).expect(200);
  const unknown = `pf_dep_${randomBytes(32).toString("base64url")}`;
  for (const candidate of [undefined, "wrong-prefix", unknown, expired.secret, revoked.secret, mismatched.secret]) {
    const res = await ci({ label: "denied" }, candidate).expect(401);
    expect(res.headers["www-authenticate"]).toBe("Bearer");
    expect(res.body.code).toBe("UNAUTHORIZED");
  }
  expect(await prisma.deployment.count()).toBe(0);
});

it("records only in the token's environment and exposes stable attribution in all deployment routes", async () => {
  const t = await site();
  const { token, secret } = data(await t.create({ name: "CI snapshot" }).expect(201));
  const other = await t.anotherEnvironment();
  for (const fields of [{ environmentId: other.id }, { projectId: t.project.id }, { createdById: t.owner.id }]) {
    await ci({ label: "scope", ...fields }, secret).expect(400);
  }
  const res = await ci({ label: "CI release", commitSha: "ABCDEF1" }, secret).expect(201);
  const { deployment } = data(res);
  expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  expect(deployment).toMatchObject({
    environmentId: t.environment.id, commitSha: "abcdef1", createdBy: null,
    recordedBy: { kind: "TOKEN", id: token.id, name: "CI snapshot" },
  });
  const row = await prisma.deployment.findUniqueOrThrow({ where: { id: deployment.id } });
  expect(row).toMatchObject({ createdById: null, createdByTokenId: token.id, createdByTokenName: "CI snapshot" });
  await expect(prisma.deployment.update({ where: { id: row.id }, data: { createdById: t.owner.id } })).rejects.toThrow();

  const firstTouch = (await prisma.deployToken.findUniqueOrThrow({ where: { id: token.id } })).lastUsedAt;
  expect(firstTouch).toBeInstanceOf(Date);
  await ci({ label: "Another release" }, secret).expect(201);
  expect((await prisma.deployToken.findUniqueOrThrow({ where: { id: token.id } })).lastUsedAt).toEqual(firstTouch);
  await prisma.deployToken.update({ where: { id: token.id }, data: { name: "Renamed", lastUsedAt: new Date(0) } });
  await ci({ label: "CI release", commitSha: "abcdef1" }, secret).expect(200);
  expect((await prisma.deployToken.findUniqueOrThrow({ where: { id: token.id } })).lastUsedAt.getTime())
    .toBeGreaterThanOrEqual(firstTouch.getTime());
  await t.revoke(token.id).expect(200);

  const list = data(await t.owner.as("get", t.deploymentPath).expect(200)).deployments;
  expect(list).toContainEqual(deployment);
  expect(JSON.stringify(list)).not.toContain(secret);
  expect(await prisma.deployment.count({ where: { environmentId: other.id } })).toBe(0);
  const detailPath = `${t.deploymentPath}/${deployment.id}`;
  expect(data(await t.owner.as("get", detailPath).expect(200)).deployment).toEqual(deployment);
  await prisma.deployToken.delete({ where: { id: token.id } });
  expect(data(await t.owner.as("get", detailPath).expect(200)).deployment.recordedBy).toBeNull();
  expect((await prisma.deployment.findUniqueOrThrow({ where: { id: row.id } })).createdByTokenName).toBe("CI snapshot");
});

it("preserves manual attribution and returns one winner for concurrent CI retries or conflicts", async () => {
  const t = await site();
  const first = data(await t.create({ name: "Build A" }).expect(201));
  const second = data(await t.create({ name: "Build B" }).expect(201));
  const manual = await account("developer");
  const membership = await t.join(manual, "MEMBER");
  const { deployment } = data(await manual.as("post", t.deploymentPath)
    .send({ label: "Manual", commitSha: "ABCDEF0" }).expect(201));
  expect(deployment.recordedBy).toEqual({ kind: "MEMBER", id: manual.id, name: "developer" });
  expect(data(await ci({ label: "Manual", commitSha: "abcdef0" }, first.secret).expect(200)).deployment).toEqual(deployment);
  await prisma.organizationMember.delete({ where: { id: membership.id } });
  expect(data(await t.owner.as("get", `${t.deploymentPath}/${deployment.id}`).expect(200)).deployment.recordedBy).toBeNull();

  const shared = { label: "Race", url: "https://build.example.com", notes: "Release" };
  const retries = await Promise.all([
    ci({ ...shared, commitSha: "ABCD012" }, first.secret),
    ci({ ...shared, commitSha: "abcd012" }, second.secret),
  ]);
  expect(retries.map(({ status }) => status).sort()).toEqual([200, 201]);
  expect(data(retries[0])).toEqual(data(retries[1]));
  for (const different of [{ commitSha: "1234567" }, { notes: "Other" }, { url: "https://other.example.com" }]) {
    const res = await ci({ ...shared, commitSha: "abcd012", ...different }, first.secret).expect(409);
    expect(res.body.code).toBe("DEPLOYMENT_LABEL_TAKEN");
  }
  const conflict = await Promise.all([
    ci({ label: "Different", notes: "first" }, first.secret),
    ci({ label: "Different", notes: "second" }, second.secret),
  ]);
  expect(conflict.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(await prisma.deployment.count()).toBe(3);
  await request(app).delete(ciPath).set("Authorization", `Bearer ${first.secret}`).expect(404);
  await request(app).patch(ciPath).set("Authorization", `Bearer ${first.secret}`).send({ label: "Edit" }).expect(404);
});

it("limits requests per token and per IP across concurrent requests and returns Retry-After", async () => {
  const t = await site();
  const a = data(await t.create({ name: "A" }).expect(201));
  const b = data(await t.create({ name: "B" }).expect(201));
  const seed = (key, count) => prisma.$executeRaw`
    UPDATE "AgentRateLimit" SET hits = array_fill(clock_timestamp(), ARRAY[${count}::integer]) WHERE key = ${key}
  `;
  await ci({}, a.secret).expect(400);
  await seed(`deploy-token:${a.token.id}`, 59);
  const tokenBurst = await Promise.all([ci({}, a.secret), ci({}, a.secret)]);
  expect(tokenBurst.map(({ status }) => status).sort()).toEqual([400, 429]);
  expect(tokenBurst.find(({ status }) => status === 429).headers["retry-after"]).toBe("900");
  await ci({}, b.secret).expect(400);

  const ip = await prisma.agentRateLimit.findFirstOrThrow({ where: { key: { startsWith: "deploy-ip:" } } });
  await seed(ip.key, 119);
  const ipBurst = await Promise.all([ci({}, b.secret), ci({})]);
  expect(ipBurst.filter(({ status }) => status === 429)).toHaveLength(1);
  const denied = await ci({ label: "IP capped" }, b.secret).expect(429);
  expect(denied.body.code).toBe("TOO_MANY_REQUESTS");
  expect(denied.headers["retry-after"]).toBe("900");
  expect(await prisma.deployment.count()).toBe(0);
});

it("redacts unexpected token errors and secret-bearing unknown input keys", async () => {
  const t = await site();
  const { secret } = data(await t.create().expect(201));
  const invalid = await ci({ label: "Invalid", [secret]: true }, secret).expect(400);
  expect(JSON.stringify(invalid.body)).not.toContain(secret);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = vi.spyOn(prisma.deployToken, "findMany").mockRejectedValueOnce(new Error(`Raw authorization: ${secret}`));
  const ciFailure = vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error(`Raw authorization: ${secret}`));
  try {
    const res = await t.owner.as("get", t.tokenPath).expect(500);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(JSON.stringify((await ci({ label: "Fail" }, secret).expect(500)).body)).not.toContain(secret);
    expect(spy.mock.calls).toEqual([
      ["Unexpected deploy token API error"], ["Unexpected deploy token API error"],
    ]);
  } finally {
    ciFailure.mockRestore();
    failure.mockRestore();
    spy.mockRestore();
  }
});
