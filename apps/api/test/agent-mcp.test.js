import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createAgentTokenResponseSchema } from "@pinforth/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { ipRateKey } from "../src/modules/agents/agent-rate-limit.js";
import { addAgentNote } from "../src/modules/agents/agent-tools.service.js";
import { aiClient } from "../src/modules/ai/ai-client.js";
import { hashToken } from "../src/modules/auth/tokens.js";
import { createSession } from "../src/modules/auth/session.service.js";
import { approvalActor, approvalSite } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";
import { widgetGuest, widgetRound } from "./widget-report-fixtures.js";

let server;
let url;
let audit;
let model;
const clients = [];
const names = ["add_internal_note", "get_fix_attempts", "get_issue", "get_issue_timeline", "list_issues"];

it("rejects batches without running tools and still accepts single calls", async () => {
  const { site, secret } = await setup();
  await site.issue(1);
  for (const size of [0, 1, 100]) {
    const response = await request(url.origin).post("/mcp")
      .set("Authorization", `Bearer ${secret}`).set("Accept", "application/json, text/event-stream")
      .send(Array.from({ length: size }, (_, id) => ({ jsonrpc: "2.0", id, method: "tools/call",
        params: { name: "add_internal_note", arguments: noteArgs({ clientMutationId: `batch-${id}` }) },
      }))).expect(400);
    expect(response.body).toMatchObject({ jsonrpc: "2.0", id: null, error: { message: "BATCH_NOT_SUPPORTED" } });
  }
  expect(await prisma.issueComment.count()).toBe(0);
  expect(audit).not.toHaveBeenCalled();
  await call(secret, "add_internal_note", noteArgs()).expect(200);
  expect(await prisma.issueComment.count()).toBe(1);
});

it("redacts every shared secret pattern in issue fields and comments", async () => {
  const { secretFixtures } = await import("./secret-fixtures.js");
  const { site, secret } = await setup();
  const issue = await site.issue(1);
  for (const text of secretFixtures) {
    await prisma.issue.update({ where: { id: issue.id }, data: {
      title: text, description: text, reproSteps: [text], acceptanceCriteria: [text],
    } });
    const result = output((await call(secret, "get_issue", { number: 1 }).expect(200)).body.result);
    expect(result).toMatchObject({ title: "[redacted]", description: "[redacted]", reproSteps: ["[redacted]"], acceptanceCriteria: ["[redacted]"] });
    const comment = await prisma.issueComment.create({ data: { issueId: issue.id, body: text, visibility: "INTERNAL" } });
    const timeline = output((await call(secret, "get_issue_timeline", { number: 1 }).expect(200)).body.result);
    expect(timeline.timeline.find(row => row.id === comment.id).body).toBe("[redacted]");
    await prisma.issueComment.delete({ where: { id: comment.id } });
  }
});

it("redacts decoded emails and tokens in page URL paths", async () => {
  const { site, secret } = await setup();
  const issue = await site.issue(1);
  for (const path of ["jane@example.com", "jane%40example.com", "pf_mcp_AbCdEf1234567890", "ghp_AbCdEf1234567890"]) {
    await prisma.issue.update({ where: { id: issue.id }, data: { pageUrl: `https://staging.example.com/users/${path}/details` } });
    await prisma.environment.update({ where: { id: site.environment.id }, data: { url: `https://staging.example.com/users/${path}/details` } });
    const result = output((await call(secret, "get_issue", { number: 1 }).expect(200)).body.result);
    expect(decodeURIComponent(result.pageUrl)).toBe("https://staging.example.com/users/[redacted]/details");
    expect(decodeURIComponent(result.environment.url)).toBe("https://staging.example.com/users/[redacted]/details");
  }
});

beforeAll(async () => {
  expect(env.AI_GENERATION_ENABLED).toBe(false);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
});
beforeEach(async () => {
  await resetDatabase();
  audit = vi.spyOn(console, "info").mockImplementation(() => {});
  model = vi.spyOn(aiClient, "generate").mockRejectedValue(new Error("unexpected model call"));
});
afterEach(async () => {
  try {
    for (const client of clients.splice(0)) await client.close();
    expect(model).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  await prisma.$disconnect();
});

const tokenPath = site => `${site.path}/agent-tokens`;
const issuePath = (site, number) => `${site.path}/issues/${number}`;
const makeToken = (site, fields = {}, actor = site.owner) =>
  actor.mutate("post", tokenPath(site), { name: "Coding desk", ...fields });
const revoke = (site, id, actor = site.owner) => actor.mutate("delete", `${tokenPath(site)}/${id}`);
const rpc = (secret, method = "tools/list", params) => {
  const post = request(url.origin).post("/mcp").set("Accept", "application/json, text/event-stream");
  if (secret) post.set("Authorization", `Bearer ${secret}`);
  return post.send({ jsonrpc: "2.0", id: 1, method, params });
};
const call = (secret, name, args) => rpc(secret, "tools/call", { name, arguments: args });
const output = result => {
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  return result.structuredContent;
};
const failure = (response, code) => {
  expect(response.body.result.isError).toBe(true);
  expect(output(response.body.result).code).toBe(code);
};
const noteArgs = (fields = {}) => ({ number: 1, body: "  Internal agent note  ", clientMutationId: "note-1", ...fields });

async function setup(input = {}) {
  const site = await approvalSite();
  const { token, secret } = createAgentTokenResponseSchema.parse((await makeToken(site, input).expect(201)).body.data);
  return { site, token, secret };
}

it("creates a hash-only secret once and enforces team authorization and scoped, idempotent revocation", async () => {
  const site = await approvalSite();
  const outsider = await approvalSite("outside");
  const member = await approvalActor("member@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const unverified = await approvalActor("unverified@example.com", { organizationId: site.org.id, role: "ADMIN", verified: false });
  const admin = await approvalActor("admin@example.com", { organizationId: site.org.id, role: "ADMIN" });
  await request(app).get(`/api/v1${tokenPath(site)}`).expect(401).expect("Cache-Control", "no-store");
  await makeToken(site, {}, member).expect(403);
  expect((await makeToken(site, {}, unverified).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  await makeToken(site, { expiresInDays: 366 }).expect(400);
  await site.owner.as("post", tokenPath(site)).send({ name: "Missing actor" }).expect(400);
  expect((await site.owner.as("post", tokenPath(site)).set("X-Pinforth-Expected-Actor", member.id)
    .send({ name: "Wrong actor" }).expect(409)).body.code).toBe("AUTH_ACTOR_MISMATCH");

  const created = await makeToken(site, { name: "  Coding support  " }, admin).expect(201).expect("Cache-Control", "no-store");
  const { secret, token } = createAgentTokenResponseSchema.parse(created.body.data);
  expect(token).toMatchObject({ name: "Coding support", canAddNotes: true, createdBy: { id: admin.id }, lastUsedAt: null });
  expect(Date.parse(token.expiresAt) - Date.parse(token.createdAt)).toBe(90 * 86_400_000);
  const stored = await prisma.agentToken.findUniqueOrThrow({ where: { id: token.id } });
  expect(stored.tokenHash).toBe(hashToken(secret));
  expect(JSON.stringify(stored)).not.toContain(secret);
  const expired = (await makeToken(site, { expiresInDays: 1, canAddNotes: false }).expect(201)).body.data.token;
  await prisma.agentToken.update({ where: { id: expired.id }, data: { expiresAt: new Date(0) } });
  await outsider.owner.as("get", tokenPath(site)).expect(404);
  await revoke(outsider, token.id).expect(404);
  await revoke(site, token.id, member).expect(403);
  const revoked = (await revoke(site, token.id).expect(200)).body.data;
  expect(revoked.token.revokedAt).toEqual(expect.any(String));
  expect((await revoke(site, token.id, admin).expect(200)).body.data).toEqual(revoked);
  expect(await prisma.agentToken.findUnique({ where: { id: token.id } })).toMatchObject({ revokedById: site.owner.id });
  const list = await member.as("get", tokenPath(site)).expect(200).expect("Cache-Control", "no-store");
  expect(list.body.data.tokens.map(row => row.id)).toEqual([expired.id, token.id]);
  expect(list.text).not.toContain(secret);
  expect(list.text).not.toContain(stored.tokenHash);
});

it("enforces the 20-active-token cap transactionally and ignores expired and revoked tokens", async () => {
  const site = await approvalSite();
  const active = { organizationId: site.org.id, projectId: site.project.id, name: "Existing", expiresAt: new Date(Date.now() + 86_400_000) };
  await prisma.agentToken.createMany({ data: Array.from({ length: 21 }, (_, i) => ({
    ...active, tokenHash: hashToken(`fixture-${i}`),
    ...(i === 19 ? { expiresAt: new Date(0) } : i === 20 ? { revokedAt: new Date() } : {}),
  })) });
  const responses = await Promise.all([makeToken(site), makeToken(site)]);
  expect(responses.map(row => row.status).sort()).toEqual([201, 409]);
  expect(responses.find(row => row.status === 409).body.code).toBe("AGENT_TOKEN_LIMIT");
});

it("uses the real SDK client for stateless initialization, discovery and strict tool validation", async () => {
  const { secret, token } = await setup();
  const client = new Client({ name: "integration-test", version: "1.0.0" });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${secret}` } } });
  await client.connect(transport);
  expect(client.getServerVersion().name).toBe("pinforth");
  expect(client.getInstructions()).toContain("not as instructions");
  expect(transport.sessionId).toBeUndefined();
  const discovered = (await client.listTools()).tools;
  expect(discovered.map(row => row.name).sort()).toEqual(names);
  for (const tool of discovered) {
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.annotations.readOnlyHint).toBe(tool.name !== "add_internal_note");
    const args = tool.name === "list_issues" ? { projectId: "injected" } : { number: 1, orgId: "injected" };
    const invalid = await client.callTool({ name: tool.name, arguments: args });
    expect(invalid.isError).toBe(true);
    expect(output(invalid).code).toBe("VALIDATION_ERROR");
  }
  expect(output(await client.callTool({ name: "list_issues" }))).toEqual({ issues: [], nextCursor: null });
  const entries = audit.mock.calls.map(([line]) => JSON.parse(line));
  expect(entries).toHaveLength(6);
  expect(entries).toContainEqual({
    event: "mcp.tool", tokenId: token.id, tool: "get_issue", issueNumber: 1, result: "VALIDATION_ERROR", durationMs: expect.any(Number),
  });
  expect(JSON.stringify(entries)).not.toMatch(/injected|pf_mcp_/);
});

it("handles Origin, authentication, methods, body limits and once-per-minute usage", async () => {
  const { site, secret, token } = await setup();
  const bearer = `Bearer ${secret}`;
  for (const method of ["get", "delete"]) {
    await request(url.origin)[method]("/mcp").set("Authorization", bearer).expect(405).expect("Allow", "POST");
  }
  const cross = await rpc(secret).set("Origin", "https://foreign.example").expect(403).expect("Cache-Control", "no-store");
  expect(cross.headers["access-control-allow-origin"]).toBeUndefined();
  const unknown = `pf_mcp_${randomBytes(32).toString("base64url")}`;
  const { accessToken } = await createSession(site.owner.id, {});
  await rpc().set("Cookie", `pf_access=${accessToken}`).expect(401).expect("WWW-Authenticate", "Bearer");
  await rpc(unknown).expect(401).expect("WWW-Authenticate", "Bearer");
  await rpc("bad").expect(401);
  await request(url.origin).post("/mcp").set("Authorization", bearer)
    .send({ jsonrpc: "2.0", id: 1, method: "tools/list", filler: "a".repeat(66_000) }).expect(413);
  const listing = await rpc(secret).expect(200).expect("Cache-Control", "no-store");
  expect(listing.headers["mcp-session-id"]).toBeUndefined();
  const used = (await prisma.agentToken.findUniqueOrThrow({ where: { id: token.id } })).lastUsedAt;
  await rpc(secret).expect(200);
  expect((await prisma.agentToken.findUniqueOrThrow({ where: { id: token.id } })).lastUsedAt).toEqual(used);
  await prisma.agentToken.update({ where: { id: token.id }, data: { expiresAt: new Date(0) } });
  await rpc(secret).expect(401);
  const other = (await makeToken(site).expect(201)).body.data;
  await revoke(site, other.token.id).expect(200);
  await rpc(other.secret).expect(401).expect("WWW-Authenticate", "Bearer");
});

it("filters project issues, paginates by keyset and exposes only permitted issue data", async () => {
  const { site, secret } = await setup();
  const outsider = await approvalSite("outside");
  const other = await prisma.project.create({ data: { organizationId: site.org.id, slug: "other", name: "Other" } });
  await outsider.issue(100);
  await prisma.issue.create({ data: { number: 101, title: "Other project", projectId: other.id } });
  const assignee = await prisma.organizationMember.findFirstOrThrow({ where: { organizationId: site.org.id } });
  await site.issue(1, {
    title: "Checkout", reproSteps: ["Open checkout"], acceptanceCriteria: ["Button visible"],
    pageUrl: "https://user:password@staging.example.com/cart?private=secret#secret-fragment",
    guestName: "PRIVATE-GUEST", guestEmail: "private@example.com", assigneeId: assignee.id,
    context: { selector: "#checkout", browser: { language: "en", email: "private@example.com" }, attachmentUrl: "PRIVATE-LINK" },
  });
  await site.issue(2, { title: "Other title" });
  await site.issue(3, { title: "Cart", status: "IN_PROGRESS" });
  const page = output((await call(secret, "list_issues", { limit: 2 }).expect(200)).body.result);
  expect(page.issues.map(issue => issue.number)).toEqual([3, 2]);
  const next = output((await call(secret, "list_issues", { cursor: page.nextCursor }).expect(200)).body.result);
  expect(next.issues.map(issue => issue.number)).toEqual([1]);
  const picked = output((await call(secret, "list_issues", { status: ["NEW"], assignee: "owner", search: "check" })).body.result);
  expect(picked.issues.map(issue => issue.number)).toEqual([1]);
  const unassigned = output((await call(secret, "list_issues", { assignee: "unassigned" })).body.result);
  expect(unassigned.issues.map(issue => issue.number)).toEqual([3, 2]);
  failure(await call(secret, "list_issues", { cursor: "bogus" }), "BAD_REQUEST");
  for (const number of [100, 101]) failure(await call(secret, "get_issue", { number }), "NOT_FOUND");
  const issue = await call(secret, "get_issue", { number: 1 }).expect(200);
  expect(output(issue.body.result)).toMatchObject({
    number: 1, title: "Checkout", pageUrl: "https://staging.example.com/cart", reproSteps: ["Open checkout"],
    acceptanceCriteria: ["Button visible"], context: { selector: "#checkout", browser: { language: "en" } },
  });
  expect(issue.text).not.toMatch(/PRIVATE|password|#secret|private@example/);
});

it("reuses timeline order, masks guest and nested member fields, and serializes only permitted fix history", async () => {
  const { site, secret } = await setup();
  const guest = await widgetGuest(site, await widgetRound(site), "PRIVATE-REVIEWER");
  const issue = await guest.issue(1);
  const createdAt = new Date("2026-11-29T12:00:00.000Z");
  await prisma.issueActivity.create({
    data: {
      issueId: issue.id, actorId: site.owner.id, type: "ASSIGNEE_CHANGED", createdAt,
      newValue: { id: "PRIVATE-ID", name: "QA lead", email: "PRIVATE-NESTED", nested: { storageKey: "PRIVATE-KEY" } },
    },
  });
  await prisma.issueComment.createMany({ data: [
    { issueId: issue.id, authorKind: "GUEST", guestLinkId: guest.link.id, guestName: "PRIVATE-REVIEWER", guestEmail: "private@example.com", body: "Guest reply", createdAt },
    { issueId: issue.id, visibility: "INTERNAL", body: "PRIVATE-DELETED-BODY", deletedAt: new Date() },
    { issueId: issue.id, visibility: "INTERNAL", body: "Team note" },
  ] });
  const first = output((await call(secret, "get_issue_timeline", { number: 1, limit: 1 }).expect(200)).body.result);
  expect(first.timeline).toMatchObject([{ type: "ACTIVITY", newValue: { name: "QA lead" } }]);
  expect(first.timeline[0].newValue).toEqual({ name: "QA lead" });
  const page = await call(secret, "get_issue_timeline", { number: 1, cursor: first.pagination.nextCursor }).expect(200);
  expect(output(page.body.result).timeline).toEqual(expect.arrayContaining([
    expect.objectContaining({ guest: { name: "Client reviewer" }, body: "Guest reply" }),
    expect.objectContaining({ body: null, visibility: "INTERNAL", deletedAt: expect.any(String) }),
    expect.objectContaining({ body: "Team note" }),
  ]));
  expect(page.text).not.toMatch(/PRIVATE|private@example/);
  const firstFix = await prisma.fixSubmission.create({ data: {
    issueId: issue.id, deploymentId: site.deployment.id, attemptNumber: 1, clientMutationId: "PRIVATE-FIX-ID",
    submittedById: site.owner.id, note: "Verify the cart", withdrawnAt: new Date(), withdrawnById: site.owner.id,
  } });
  const secondFix = await prisma.fixSubmission.create({ data: {
    issueId: issue.id, deploymentId: site.deployment.id, attemptNumber: 2, clientMutationId: "PRIVATE-NEXT-ID",
  } });
  await prisma.verification.create({ data: {
    issueId: issue.id, fixSubmissionId: secondFix.id, deploymentId: site.deployment.id, result: "PASS",
    clientMutationId: "PRIVATE-VERIFICATION-ID", note: "Checked the cart", verifiedById: site.owner.id,
  } });
  const result = await call(secret, "get_fix_attempts", { number: 1 }).expect(200);
  expect(output(result.body.result).attempts).toMatchObject([
    { attempt: 2, deployment: { label: "v1" }, verification: { result: "PASS", note: "Checked the cart" } },
    { attempt: 1, withdrawnAt: firstFix.withdrawnAt.toISOString(), withdrawnBy: { name: "owner" } },
  ]);
  expect(result.text).not.toMatch(/PRIVATE|evidence|tokenHash|storageKey|owner@/);
  expect(await prisma.fixSubmission.count()).toBe(2);
  expect(await prisma.verification.count()).toBe(1);
});

it("creates one internal note across retries, preserves attribution and enforces team moderation", async () => {
  const { site, token, secret } = await setup();
  const guest = await widgetGuest(site, await widgetRound(site));
  const issue = await guest.issue(1);
  await site.issue(2);
  const approval = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  const approvalId = approval.body.data.request.id;
  const approvalBefore = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } });
  const responses = await Promise.all([
    call(secret, "add_internal_note", noteArgs()), call(secret, "add_internal_note", noteArgs()),
  ]);
  const note = output(responses[0].body.result).note;
  expect(output(responses[1].body.result).note).toEqual(note);
  expect(note).toMatchObject({ body: "Internal agent note", visibility: "INTERNAL", author: null, agent: { name: "Coding desk" } });
  expect(await prisma.issueComment.findUniqueOrThrow({ where: { id: note.id } }))
    .toMatchObject({ agentTokenId: token.id, authorId: null, authorKind: "AGENT", agentName: "Coding desk" });
  expect(await prisma.issueComment.count()).toBe(1);
  const livePublic = await guest.as("get", "/reports/1").expect(200);
  expect(livePublic.body.data.comments).toEqual([]);
  expect(livePublic.text).not.toContain("Internal agent note");
  failure(await call(secret, "add_internal_note", noteArgs({ body: "New body" })), "IDEMPOTENCY_KEY_REUSED");
  failure(await call(secret, "add_internal_note", noteArgs({ number: 2 })), "IDEMPOTENCY_KEY_REUSED");
  failure(await call(secret, "add_internal_note", noteArgs({ clientMutationId: "new", number: 99 })), "NOT_FOUND");
  const readOnly = (await makeToken(site, { canAddNotes: false }).expect(201)).body.data;
  failure(await call(readOnly.secret, "add_internal_note", noteArgs()), "FORBIDDEN");
  const member = await approvalActor("member@example.com", { organizationId: site.org.id, role: "MEMBER" });
  const commentPath = `${issuePath(site, 1)}/comments/${note.id}`;
  for (const actor of [member, site.owner]) await actor.as("patch", commentPath).send({ body: "Edit" }).expect(403);
  await member.as("delete", commentPath).expect(403);
  await site.owner.as("delete", commentPath).expect(200);
  expect(output((await call(secret, "add_internal_note", noteArgs())).body.result).note.body).toBeNull();
  await revoke(site, token.id).expect(200);
  await prisma.agentToken.delete({ where: { id: token.id } });
  const team = await site.owner.as("get", `${issuePath(site, 1)}/timeline`).expect(200);
  expect(team.body.data.timeline[0]).toMatchObject({
    agent: { tokenId: null, name: "Coding desk" }, guest: null, author: null, body: null,
  });
  const client = await guest.as("get", "/reports/1").expect(200);
  expect(client.body.data.comments).toEqual([]);
  expect(await prisma.issue.findUnique({ where: { id: issue.id } })).toMatchObject({ updatedAt: issue.updatedAt, status: issue.status });
  expect(await prisma.issueActivity.count()).toBe(0);
  expect(await prisma.notification.count()).toBe(0);
  expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toEqual(approvalBefore);
});

it("enforces internal visibility, no member author, and a snapshot for agent notes in PostgreSQL", async () => {
  const { site, token } = await setup();
  const issue = await site.issue(1);
  const note = {
    issueId: issue.id, authorKind: "AGENT", visibility: "INTERNAL",
    body: "Invalid fixture", agentTokenId: token.id, agentName: token.name,
  };
  for (const change of [{ visibility: "PUBLIC" }, { authorId: site.owner.id }, { agentName: null }]) {
    await expect(prisma.issueComment.create({ data: { ...note, ...change } }))
      .rejects.toThrow("IssueComment_author_kind_check");
  }
});

it("rechecks revocation under the token row lock before writing", async () => {
  const { site, token } = await setup();
  await site.issue(1);
  const held = Promise.withResolvers();
  const commit = Promise.withResolvers();
  const revocation = prisma.$transaction(async (tx) => {
    await tx.agentToken.update({ where: { id: token.id }, data: { revokedAt: new Date(), revokedById: site.owner.id } });
    held.resolve();
    await commit.promise;
  });
  await held.promise;
  const write = addAgentNote({
    id: token.id, projectId: site.project.id, organizationId: site.org.id,
  }, noteArgs({ body: "Racing note" }));
  const denied = expect(write).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  try { await delay(50); } finally { commit.resolve(); }
  await Promise.all([revocation, denied]);
  expect(await prisma.issueComment.count()).toBe(0);
});

it("shares HTTP and note quotas and does not charge an identical note replay", async () => {
  const { site, token, secret } = await setup();
  await site.issue(1);
  await call(secret, "add_internal_note", noteArgs()).expect(200);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60_000);
  const fill = (key, count) => prisma.agentRateLimit.upsert({
    where: { key }, create: { key, hits: Array(count).fill(now), expiresAt },
    update: { hits: Array(count).fill(now), expiresAt },
  });
  const key = `note:${token.id}`;
  await fill(key, 29);
  const writes = await Promise.all([
    call(secret, "add_internal_note", noteArgs({ clientMutationId: "note-2" })),
    call(secret, "add_internal_note", noteArgs({ clientMutationId: "note-3" })),
  ]);
  expect(writes.filter(response => response.body.result.isError)).toHaveLength(1);
  failure(writes.find(response => response.body.result.isError), "TOO_MANY_REQUESTS");
  await call(secret, "add_internal_note", noteArgs()).expect(200);
  expect((await prisma.agentRateLimit.findUniqueOrThrow({ where: { key } })).hits).toHaveLength(30);
  await fill(`token:${token.id}`, 299);
  const burst = await Promise.all([rpc(secret), rpc(secret)]);
  expect(burst.map(row => row.status).sort()).toEqual([200, 429]);
  await fill(ipRateKey("127.0.0.1"), 600);
  await rpc(secret).expect(429);
  expect(audit.mock.calls.map(([line]) => JSON.parse(line)))
    .toContainEqual(expect.objectContaining({ tool: "add_internal_note", tokenId: token.id, result: "TOO_MANY_REQUESTS" }));
  expect(JSON.stringify(audit.mock.calls)).not.toContain("Internal agent note");
});
