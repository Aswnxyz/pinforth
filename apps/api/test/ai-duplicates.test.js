import request from "supertest";
import { aiDuplicatesResponseSchema, aiSettingsResponseSchema, issueDuplicateRelationshipsSchema, similarIssuesResponseSchema } from "@pinforth/shared";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { aiClient } from "../src/modules/ai/ai-client.js";
import { approvalActor, approvalSite, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";
import { widgetGuest, widgetRound } from "./widget-report-fixtures.js";

const title = "Checkout button overlap";
const description = "The cart bar covers the checkout button on narrow screens.";
const match = (number, verdict = "SAME_PROBLEM") => ({ number, verdict, reason: "The cart bar overlaps checkout." });
const reply = (matches) => ({
  model: "openai/gpt-oss-120b", output: { matches }, usage: { inputTokens: 90, outputTokens: 20 },
});

beforeEach(async () => {
  env.AI_GENERATION_ENABLED = true;
  await resetDatabase();
  vi.spyOn(aiClient, "isAvailable").mockReturnValue(true);
  vi.spyOn(aiClient, "estimateTokens").mockReturnValue(500);
  vi.spyOn(aiClient, "generate").mockResolvedValue(reply([]));
});
afterEach(() => {
  env.AI_GENERATION_ENABLED = false;
  vi.restoreAllMocks();
});
afterAll(() => prisma.$disconnect());

const path = (site, number) => `${site.path}/issues/${number}`;
const analyze = (site, key = "duplicate-check", actor = site.owner, number = 1) =>
  actor.mutate("post", `${path(site, number)}/ai/duplicates`, { clientMutationId: key });
const aiData = response => aiDuplicatesResponseSchema.parse(response.body.data);
const close = (site, number, duplicateOfNumber) => site.owner.as("patch", path(site, number))
  .send({ status: "CLOSED", closeReason: "DUPLICATE", duplicateOfNumber });
const teamIssue = async (site, number) => (await site.owner.as("get", path(site, number)).expect(200)).body.data.issue;
const closedActivities = (issueId) => prisma.issueActivity.findMany({ where: { issueId, type: "ISSUE_CLOSED" } });
const enable = (site, limit = 300) => prisma.organization.update({
  where: { id: site.org.id }, data: { aiEnabled: true, aiMonthlyLimit: limit },
});

async function otherProject(site) {
  const project = await prisma.project.create({
    data: { organizationId: site.org.id, name: "Other project", slug: "other-project" },
  });
  await prisma.issue.create({ data: { projectId: project.id, number: 99, title, description } });
  return project;
}

it.each([
  { label: "the global opt-in is off", flag: false, nodeEnv: "test" },
  { label: "production is frozen despite opt-in", flag: true, nodeEnv: "production" },
])("blocks both generation endpoints when $label", async ({ flag, nodeEnv }) => {
  const site = await approvalSite();
  await site.issue(1, { title, description });
  await site.issue(2, { title, description });
  const settings = `/organizations/${site.org.id}/ai-settings`;
  const issue = path(site, 1);
  const initialNodeEnv = env.NODE_ENV;
  env.AI_GENERATION_ENABLED = flag;
  env.NODE_ENV = nodeEnv;
  try {
    const patched = await site.owner.mutate("patch", settings, { enabled: true }).expect(200);
    expect(aiSettingsResponseSchema.parse(patched.body.data)).toMatchObject({ enabled: true, available: false });
    const read = await site.owner.as("get", settings).expect(200).expect("Cache-Control", "no-store");
    expect(read.body.data).toMatchObject({ enabled: true, available: false, usedThisMonth: 0 });

    for (const kind of ["write-up", "duplicates"]) {
      await request(app).post(`/api/v1${issue}/ai/${kind}`).send({ clientMutationId: "blocked" }).expect(401);
      await site.owner.as("post", `${issue}/ai/${kind}`).send({ clientMutationId: "blocked" }).expect(400);
      const rejected = await site.owner.mutate("post", `${issue}/ai/${kind}`, { clientMutationId: "blocked" }).expect(503);
      expect(rejected.body).toMatchObject({ code: "AI_UNAVAILABLE", details: { reason: "RELEASE_DISABLED" } });
    }

    await site.owner.as("patch", issue).send({ reproSteps: ["Open checkout"] }).expect(200);
    const similar = await site.owner.as("get", `${issue}/similar`).expect(200);
    expect(similarIssuesResponseSchema.parse(similar.body.data).issues).toMatchObject([{ number: 2 }]);
    expect(aiClient.isAvailable).not.toHaveBeenCalled();
    expect(aiClient.estimateTokens).not.toHaveBeenCalled();
    expect(aiClient.generate).not.toHaveBeenCalled();
    expect(await prisma.aiSuggestion.count()).toBe(0);
    expect(await prisma.aiProviderUsage.count()).toBe(0);
  } finally {
    env.NODE_ENV = initialNodeEnv;
  }
});

it("ranks project-scoped results by title, description, then issue number without AI", async () => {
  const site = await approvalSite();
  const outsider = await approvalSite("outside");
  const member = await approvalActor("reader@example.com", { organizationId: site.org.id, role: "MEMBER", verified: false });
  const yesterday = new Date(Date.now() - 86_400_000);
  const old = new Date(Date.now() - 91 * 86_400_000);
  aiClient.isAvailable.mockReturnValue(false);
  await otherProject(site);
  await outsider.issue(100, { title, description });
  await site.issue(1, { title, description });
  await site.issue(2, { title, description: null });
  await site.issue(3, { title, description, status: "CLOSED", closeReason: "OTHER", closedAt: yesterday });
  await site.issue(4, { title, description });
  await site.issue(5, { title: "Checkout button overlaps", description });
  await site.issue(6, { title, description, status: "CLOSED", closeReason: "OTHER", closedAt: old });
  await site.issue(7, { title, description, status: "CLOSED", closeReason: "OTHER", closedAt: null });
  await site.issue(8, { title: "button distinct menu", description });
  await site.issue(9, { title: "XYZ" });
  await site.issue(10, { title, description, status: "CLOSED", closedAt: new Date(Date.now() + 86_400_000) });
  const url = `${path(site, 1)}/similar`;
  await request(app).get(`/api/v1${url}`).expect(401);
  await outsider.owner.as("get", url).expect(404);
  await member.as("get", `${path(site, 99)}/similar`).expect(404);
  await member.as("get", `${path(site, 2147483648)}/similar`).expect(404);
  const response = await member.as("get", url).expect(200).expect("Cache-Control", "no-store");
  const issues = similarIssuesResponseSchema.parse(response.body.data).issues;
  expect(issues.map(issue => issue.number)).toEqual([3, 4, 2, 5]);
  expect(issues[0]).toEqual({ number: 3, title, status: "CLOSED", closeReason: "OTHER", score: 1 });
  expect(issues[3].score).toBeGreaterThanOrEqual(0.3);
  expect(aiClient.isAvailable).not.toHaveBeenCalled();
  expect(aiClient.generate).not.toHaveBeenCalled();
  expect(await prisma.aiSuggestion.count()).toBe(0);
  expect(await prisma.aiProviderUsage.count()).toBe(0);
});

it("caps similar results and AI candidate input at their respective limits and filters the verdicts", async () => {
  const site = await approvalSite();
  const issue = await site.issue(1, { title, reproSteps: ["Private source step"] });
  const outsider = await approvalSite("outside");
  await outsider.issue(100, { title });
  await otherProject(site);
  await enable(site);
  for (let number = 2; number <= 19; number++) {
    await site.issue(number, {
      title, description: "https://secret.example/cart?key=private reviewer@example.com " + "x".repeat(1200),
      guestName: "Private guest", guestEmail: "private-guest@example.com", reproSteps: ["Private candidate step"],
    });
  }
  await prisma.issueComment.create({ data: { issueId: issue.id, body: "Private comment", visibility: "INTERNAL" } });
  aiClient.generate.mockResolvedValueOnce(reply([
    match(2), match(2, "DIFFERENT"), match(3), match(999), match(19),
  ]));
  const similar = await site.owner.as("get", `${path(site, 1)}/similar`).expect(200);
  expect(similarIssuesResponseSchema.parse(similar.body.data).issues.map(row => row.number))
    .toEqual(Array.from({ length: 10 }, (_, i) => i + 2));

  const result = aiData(await analyze(site).expect(201));
  expect(result.suggestion).toMatchObject({
    id: expect.any(String), kind: "DUPLICATES", status: "READY", output: { matches: [match(3)] },
  });
  const input = aiClient.generate.mock.calls[0][0].input;
  expect(input.candidates.map(row => row.number)).toEqual(Array.from({ length: 15 }, (_, i) => i + 2));
  expect(input.candidates[0].description).toHaveLength(1000);
  expect(JSON.stringify(input)).not.toMatch(/secret\.example|reviewer@example\.com|private-guest|Private guest|Private comment|Private (source|candidate) step/);
  expect(await prisma.aiSuggestion.findUniqueOrThrow({ where: { id: result.suggestion.id } }))
    .toMatchObject({ input, output: { matches: [match(3)] }, inputTokens: 90, outputTokens: 20 });
  expect(await prisma.issue.count({ where: { projectId: site.project.id, OR: [
    { status: "CLOSED" }, { duplicateOfId: { not: null } },
  ] } })).toBe(0);
  expect(await prisma.issueActivity.count()).toBe(0);

  await prisma.issue.updateMany({
    where: { projectId: site.project.id, number: { gt: 1 } }, data: { title: "XYZ" },
  });
  expect(aiData(await analyze(site).expect(200))).toEqual(result);
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
  const writeUp = await site.owner.mutate("post", `${path(site, 1)}/ai/write-up`, { clientMutationId: "duplicate-check" }).expect(409);
  expect(writeUp.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  expect((await analyze(site, "duplicate-check", site.owner, 2).expect(409)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
});

it("uses the lower AI threshold and handles no candidates before quota reservation", async () => {
  const site = await approvalSite();
  await site.issue(1, { title });
  await site.issue(2, { title: "XYZ" });
  await enable(site, 0);
  const noCandidates = await analyze(site).expect(200);
  expect(aiData(noCandidates)).toEqual({ suggestion: null, reason: "NO_CANDIDATES" });
  expect(await prisma.aiSuggestion.count()).toBe(0);
  expect(await prisma.aiProviderUsage.count()).toBe(0);
  expect(aiClient.generate).not.toHaveBeenCalled();

  await site.issue(3, { title: "button distinct menu" });
  const limited = await analyze(site).expect(429);
  expect(limited.body.code).toBe("AI_LIMIT_REACHED");
  await enable(site);
  expect(aiData(await analyze(site).expect(201)).suggestion.status).toBe("READY");
  expect(aiClient.generate.mock.calls[0][0].input.candidates.map(row => row.number)).toEqual([3]);
});

it("reuses an in-flight duplicate analysis even when its candidates are edited", async () => {
  const site = await approvalSite();
  await site.issue(1, { title });
  const candidate = await site.issue(2, { title });
  await enable(site);
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  aiClient.generate.mockImplementationOnce(() => {
    started.resolve();
    return complete.promise;
  });
  const first = analyze(site).then(response => response);
  await Promise.race([started.promise, first.then(response => {
    throw new Error(`Duplicate analysis completed before reaching the fake model (${response.status})`);
  })]);
  try {
    await prisma.issue.update({ where: { id: candidate.id }, data: { title: "XYZ" } });
    expect((await analyze(site).expect(409)).body.code).toBe("AI_REQUEST_IN_PROGRESS");
  } finally {
    complete.resolve(reply([match(2)]));
  }
  const generated = await first;
  expect(generated.status).toBe(201);
  expect(aiData(await analyze(site).expect(200))).toEqual(aiData(generated));
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("applies the write-up authorization, provider failure and rate-limit behavior to duplicate analysis", async () => {
  const site = await approvalSite();
  const outside = await approvalSite("outside");
  const member = await approvalActor("unverified@example.com", { organizationId: site.org.id, role: "MEMBER", verified: false });
  await site.issue(1, { title });
  await site.issue(2, { title });
  await request(app).post(`/api/v1${path(site, 1)}/ai/duplicates`).send({ clientMutationId: "key" }).expect(401);
  await analyze(site, "foreign", outside.owner).expect(404);
  await analyze(site, "unverified", member).expect(403);
  await analyze(site, "missing-issue", site.owner, 100).expect(404);
  const wrongActor = await site.owner.as("post", `${path(site, 1)}/ai/duplicates`)
    .set("X-Pinforth-Expected-Actor", member.id).send({ clientMutationId: "wrong" }).expect(409);
  expect(wrongActor.body.code).toBe("AUTH_ACTOR_MISMATCH");
  expect((await analyze(site).expect(403)).body.code).toBe("AI_DISABLED");
  await enable(site);
  aiClient.isAvailable.mockReturnValueOnce(false);
  expect((await analyze(site).expect(503)).body.details.reason).toBe("NO_CREDENTIALS");
  aiClient.generate.mockResolvedValueOnce({ failure: "RATE_LIMITED", retryAfterMs: 60_000 });
  const throttled = await analyze(site).expect(503);
  expect(throttled.body.details).toMatchObject({ reason: "RATE_LIMITED", retryAt: expect.any(String) });
  expect(aiData(await analyze(site).expect(200)).suggestion.errorCode).toBe("RATE_LIMITED");
  expect((await analyze(site, "new").expect(503)).body.details.reason).toBe("RATE_LIMITED");
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("rejects an overlong reason through the existing model validation and preserves the failed replay", async () => {
  const site = await approvalSite();
  await site.issue(1, { title });
  await site.issue(2, { title });
  await enable(site);
  aiClient.generate.mockResolvedValueOnce(reply([{ ...match(2), reason: "x".repeat(301) }]));
  expect((await analyze(site).expect(503)).body.details.reason).toBe("INVALID_OUTPUT");
  expect(aiData(await analyze(site).expect(200)).suggestion).toMatchObject({ status: "FAILED", output: null });
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("closes a duplicate, returns its reverse relationship, and keeps historical activity after reopening or target deletion", async () => {
  const site = await approvalSite();
  const source = await site.issue(1);
  const target = await site.issue(2);
  await site.issue(3);
  const initial = (await close(site, 1, 2).expect(200)).body.data.issue;
  expect(initial).toMatchObject({ status: "CLOSED", closeReason: "DUPLICATE", duplicateOfNumber: 2 });
  expect((await close(site, 1, 2).expect(200)).body.data.issue.closedAt).toBe(initial.closedAt);
  expect((await close(site, 1).expect(200)).body.data.issue.duplicateOfNumber).toBe(2);
  expect((await close(site, 1, 3).expect(409)).body.code).toBe("INVALID_TRANSITION");
  expect((await teamIssue(site, 2)).duplicates).toEqual({ issues: [{ number: 1, title: source.title }], hasMore: false });
  expect(await closedActivities(source.id)).toMatchObject([
    { actorId: site.owner.id, newValue: { closeReason: "DUPLICATE", duplicateOfNumber: 2 } },
  ]);
  const reopened = await site.owner.as("patch", path(site, 1)).send({ status: "IN_PROGRESS" }).expect(200);
  expect(reopened.body.data.issue.duplicateOfNumber).toBeNull();
  expect((await teamIssue(site, 2)).duplicates.issues).toEqual([]);
  expect(await closedActivities(source.id)).toHaveLength(1);

  await close(site, 1, 2).expect(200);
  await site.owner.as("delete", path(site, 2)).expect(200);
  expect(await prisma.issue.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({
    status: "CLOSED", closeReason: "DUPLICATE", duplicateOfId: null,
  });
  expect(await prisma.issue.findUnique({ where: { id: target.id } })).toBeNull();
  expect((await teamIssue(site, 1)).duplicateOfNumber).toBeNull();
  expect((await closedActivities(source.id)).map(row => row.newValue.duplicateOfNumber)).toEqual([2, 2]);
});

it("validates duplicate numbers, preserves targetless closures and the verified issue rule", async () => {
  const site = await approvalSite();
  const source = await site.issue(1);
  await site.issue(2, { status: "VERIFIED" });
  await site.issue(3);
  await otherProject(site);
  for (const number of [0, -1, 2.5, "2", null, 2147483648, 1, 99, 1000]) {
    expect((await close(site, 1, number).expect(400)).body.code).toBe("VALIDATION_ERROR");
  }
  for (const fields of [{ duplicateOfNumber: 2 }, { status: "CLOSED", closeReason: "OTHER", duplicateOfNumber: 2 }]) {
    await site.owner.as("patch", path(site, 1)).send(fields).expect(400);
  }
  expect((await close(site, 2, 3).expect(409)).body.code).toBe("INVALID_TRANSITION");
  expect((await close(site, 1).expect(200)).body.data.issue.duplicateOfNumber).toBeNull();
  expect((await close(site, 1, 2).expect(409)).body.code).toBe("INVALID_TRANSITION");
  expect(await closedActivities(source.id)).toMatchObject([{ newValue: { duplicateOfNumber: null } }]);
});

it("rejects indirect cycles and serializes concurrent closures that would create a cycle", async () => {
  const site = await approvalSite();
  for (let number = 1; number <= 5; number++) await site.issue(number);
  await close(site, 1, 2).expect(200);
  await close(site, 2, 3).expect(200);
  expect((await close(site, 3, 1).expect(400)).body.code).toBe("VALIDATION_ERROR");
  const race = await Promise.all([close(site, 4, 5), close(site, 5, 4)]);
  expect(race.map(response => response.status).sort()).toEqual([200, 400]);
  expect(race.find(response => response.status === 400).body.code).toBe("VALIDATION_ERROR");
  expect(await prisma.issue.count({ where: { number: { in: [4, 5] }, duplicateOfId: { not: null } } })).toBe(1);
});

it("bounds reverse links to 20 and keeps the relationship out of guest and approval responses", async () => {
  const site = await approvalSite();
  const guest = await widgetGuest(site, await widgetRound(site));
  const target = await guest.issue(1);
  const source = await guest.issue(2);
  await close(site, source.number, target.number).expect(200);
  await prisma.issue.createMany({ data: Array.from({ length: 21 }, (_, index) => ({
    projectId: site.project.id, number: index + 3, title: `Duplicate ${index + 3}`,
    status: "CLOSED", closeReason: "DUPLICATE", duplicateOfId: target.id,
  })) });
  const detail = await teamIssue(site, 1);
  const relationships = issueDuplicateRelationshipsSchema.parse({
    duplicateOfNumber: detail.duplicateOfNumber, duplicates: detail.duplicates,
  });
  expect(relationships.duplicates.hasMore).toBe(true);
  expect(relationships.duplicates.issues.map(row => row.number)).toEqual(Array.from({ length: 20 }, (_, i) => 23 - i));
  const approval = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  for (const response of [
    await guest.as("get", "/reports").expect(200),
    await guest.as("get", "/reports/1").expect(200),
    await guest.as("get", "/reports/2").expect(200),
    await publicApproval("get", tokenFrom(approval)).expect(200),
  ]) expect(response.text).not.toMatch(/duplicateOf|hasMoreDuplicates|"duplicates":/);
});

it("rolls back closure and its reverse relationship when writing history fails", async () => {
  const site = await approvalSite();
  const source = await site.issue(1);
  await site.issue(2);
  await prisma.$executeRawUnsafe(`
    CREATE FUNCTION fail_duplicate_activity() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'forced test failure'; END;
    $$ LANGUAGE plpgsql
  `);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER fail_duplicate_activity BEFORE INSERT ON "IssueActivity"
      FOR EACH ROW WHEN (NEW.type = 'ISSUE_CLOSED') EXECUTE FUNCTION fail_duplicate_activity()
    `);
    await close(site, 1, 2).expect(500);
    expect(await prisma.issue.findUniqueOrThrow({ where: { id: source.id } }))
      .toMatchObject({ status: "NEW", duplicateOfId: null, closedAt: null, updatedAt: source.updatedAt });
    expect((await teamIssue(site, 2)).duplicates.issues).toEqual([]);
    expect(await closedActivities(source.id)).toEqual([]);
  } finally {
    log.mockRestore();
    await prisma.$executeRawUnsafe("DROP FUNCTION fail_duplicate_activity() CASCADE");
  }
});
