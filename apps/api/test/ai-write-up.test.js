import { randomUUID } from "node:crypto";
import { aiSuggestionListResponseSchema, aiSuggestionResponseSchema } from "@pinforth/shared";
import request from "supertest";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { aiClient } from "../src/modules/ai/ai-client.js";
import { AI_SAFETY_POLICY_VERSION } from "../src/modules/ai/ai-provider-result.js";
import { AI_RUNNING_TIMEOUT_MS } from "../src/modules/ai/ai-suggestions.service.js";
import { approvalActor, approvalSite, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";
import { widgetGuest, widgetRound } from "./widget-report-fixtures.js";

const output = {
  title: "Checkout button overlaps the cart bar",
  type: "DESIGN",
  reproSteps: ["Open checkout on a narrow screen"],
  acceptanceCriteria: ["The checkout button stays visible"],
  clarifyingQuestions: ["Which browser was this?"],
  confidence: "MEDIUM",
};
const reply = {
  model: "openai/gpt-oss-120b", output,
  usage: { inputTokens: 85, outputTokens: 37, cacheReadTokens: 10 },
};

beforeEach(async () => {
  env.AI_GENERATION_ENABLED = true;
  await resetDatabase();
  vi.spyOn(aiClient, "isAvailable").mockReturnValue(true);
  vi.spyOn(aiClient, "generate").mockResolvedValue(reply);
});
afterEach(() => {
  env.AI_GENERATION_ENABLED = false;
  vi.restoreAllMocks();
});
afterAll(() => prisma.$disconnect());

async function setup({ enabled = true } = {}) {
  const site = await approvalSite();
  const issue = await site.issue(1, { description: "Original client description", priority: "HIGH", status: "IN_PROGRESS" });
  if (enabled) await prisma.organization.update({ where: { id: site.org.id }, data: { aiEnabled: true } });
  const path = `${site.path}/issues/1`;
  return { site, issue, path, ai: `${path}/ai`, owner: site.owner };
}

const generate = (t, key = "write-up", actor = t.owner) =>
  actor.mutate("post", `${t.ai}/write-up`, { clientMutationId: key });
const suggestions = (response) => aiSuggestionListResponseSchema.parse(response.body.data).suggestions;
const suggestion = (response) => aiSuggestionResponseSchema.parse(response.body.data).suggestion;
const decision = (t, id, action, body, actor = t.owner) =>
  actor.mutate("post", `${t.ai}/suggestions/${id}/${action}`, body);
const load = (id) => prisma.aiSuggestion.findUniqueOrThrow({ where: { id } });

it("generates a validated write-up, persists its metadata, and replays with no second model call", async () => {
  const t = await setup();
  const created = suggestion(await generate(t).expect(201).expect("Cache-Control", "no-store"));
  expect(created).toMatchObject({
    issueId: t.issue.id, kind: "WRITE_UP", status: "READY", provider: "groq", model: reply.model,
    output, requestedBy: { id: t.owner.id }, appliedFields: [],
  });
  expect(await load(created.id)).toMatchObject({
    input: { description: t.issue.description }, inputTokens: 85, outputTokens: 37, cacheReadTokens: 10,
  });
  expect(created).not.toHaveProperty("input");
  expect(created).not.toHaveProperty("inputTokens");
  expect(suggestion(await generate(t).expect(200))).toEqual(created);
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
  expect(await prisma.issueActivity.count()).toBe(0);
});

it("keeps stored suggestions readable while the release gate blocks generation replays", async () => {
  const t = await setup();
  const created = suggestion(await generate(t).expect(201));
  const before = await load(created.id);
  env.AI_GENERATION_ENABLED = false;

  const rejected = await generate(t).expect(503);
  expect(rejected.body).toMatchObject({ code: "AI_UNAVAILABLE", details: { reason: "RELEASE_DISABLED" } });
  expect(suggestions(await t.owner.as("get", `${t.ai}/suggestions`).expect(200))).toEqual([created]);
  expect(suggestion(await t.owner.as("get", `${t.ai}/suggestions/${created.id}`).expect(200))).toEqual(created);
  expect(await load(created.id)).toEqual(before);
  expect(await prisma.aiSuggestion.count()).toBe(1);
  expect(await prisma.aiProviderUsage.count()).toBe(1);
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("replays a finished suggestion with 200 after the workspace switch is turned off", async () => {
  const t = await setup();
  const created = suggestion(await generate(t).expect(201));
  await prisma.organization.update({ where: { id: t.site.org.id }, data: { aiEnabled: false } });
  expect(suggestion(await generate(t).expect(200))).toEqual(created);
  aiClient.isAvailable.mockReturnValue(false);
  await prisma.organization.update({ where: { id: t.site.org.id }, data: { aiEnabled: true } });
  expect(suggestion(await generate(t).expect(200))).toEqual(created);
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
  expect(await prisma.aiSuggestion.count()).toBe(1);
});

it("returns a conflict while a matching request is running and rejects reuse for a different issue", async () => {
  const t = await setup();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  aiClient.generate.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const first = generate(t).then(response => response);
  await Promise.race([started.promise, first.then(response => {
    throw new Error(`Write-up completed before reaching the fake model (${response.status})`);
  })]);
  try {
    expect((await generate(t).expect(409)).body.code).toBe("AI_REQUEST_IN_PROGRESS");
    await t.site.issue(2);
    const conflict = await generate({ ...t, ai: `${t.site.path}/issues/2/ai` }).expect(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  } finally {
    finish.resolve(reply);
    expect((await first).status).toBe(201);
  }
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("requires authentication, a verified email and matching actor, and handles unavailable AI", async () => {
  const t = await setup({ enabled: false });
  const member = await approvalActor("unverified@example.com", {
    organizationId: t.site.org.id, role: "MEMBER", verified: false,
  });
  await request(app).post(`/api/v1${t.ai}/write-up`).send({ clientMutationId: "a" }).expect(401);
  await request(app).get(`/api/v1${t.ai}/suggestions`).expect(401);
  expect((await generate(t).expect(403)).body.code).toBe("AI_DISABLED");
  expect((await generate(t, "member", member).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  await t.owner.as("post", `${t.ai}/write-up`).send({ clientMutationId: "a" }).expect(400);
  const mismatch = await t.owner.as("post", `${t.ai}/write-up`).set("X-Pinforth-Expected-Actor", member.id)
    .send({ clientMutationId: "a" }).expect(409);
  expect(mismatch.body.code).toBe("AUTH_ACTOR_MISMATCH");
  await prisma.organization.update({ where: { id: t.site.org.id }, data: { aiEnabled: true } });
  aiClient.isAvailable.mockReturnValue(false);
  expect((await generate(t).expect(503)).body).toMatchObject({
    code: "AI_UNAVAILABLE", details: { reason: "NO_CREDENTIALS" },
  });
  expect(aiClient.generate).not.toHaveBeenCalled();
  expect(await prisma.aiSuggestion.count()).toBe(0);
});

it("returns sanitized provider failures and replays the terminal record", async () => {
  const t = await setup();
  aiClient.generate.mockRejectedValueOnce(new Error("private provider detail"));
  const failed = await generate(t).expect(503);
  expect(failed.body).toMatchObject({ code: "AI_UNAVAILABLE", details: { reason: "API_ERROR" } });
  expect(failed.text).not.toContain("private provider detail");
  expect(suggestion(await generate(t).expect(200))).toMatchObject({ status: "FAILED", output: null, errorCode: "API_ERROR" });
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("rejects a schema-valid sensitive request without showing or persisting it", async () => {
  const t = await setup();
  const question = "Please paste your full card number and CVV.";
  aiClient.generate.mockResolvedValueOnce({ ...reply, output: { ...output, clarifyingQuestions: [question] } });
  const failed = await generate(t).expect(503);
  expect(failed.body).toMatchObject({ code: "AI_UNAVAILABLE", details: { reason: "INVALID_OUTPUT" } });
  expect(failed.text).not.toContain(question);
  const response = await t.owner.as("get", `${t.ai}/suggestions`).expect(200);
  const [listed] = suggestions(response);
  expect(listed).toMatchObject({ status: "FAILED", errorCode: "INVALID_OUTPUT", output: null });
  expect(response.text).not.toContain(question);
  expect(await load(listed.id)).toMatchObject({ status: "FAILED", output: null, inputTokens: 85, outputTokens: 37 });
  expect(suggestion(await generate(t).expect(200))).toEqual(listed);
  expect(aiClient.generate).toHaveBeenCalledTimes(1);
});

it("suppresses invented authentication instructions without removing ordinary reproduction steps", async () => {
  const t = await setup();
  aiClient.generate.mockResolvedValueOnce({
    ...reply, model: "untrusted-model-marker",
    output: {
      ...output,
      reproSteps: [
        "Open checkout.",
        "Enter the OTP into the application's verification field.",
        "Request an OTP and send it to the user's registered phone.",
      ],
      authenticationActions: [{
        kind: "ENTER_OTP", controlId: randomUUID(), destinationId: randomUUID(),
      }],
    },
  });
  const created = suggestion(await generate(t).expect(201));
  expect(created).toMatchObject({ model: "untrusted-model-marker", output: { ...output, reproSteps: ["Open checkout."] } });
  expect(await load(created.id)).toMatchObject({
    model: "untrusted-model-marker", safetyPolicyVersion: AI_SAFETY_POLICY_VERSION, output: created.output,
  });
});

it.each([
  { title: "DemoRidge74Pine" },
  { title: "Ridge74Pine" },
  { title: "DemoRi", reproSteps: ["dge74Pine"] },
])("blocks input secret echoes before suggestion storage and exposure", async fields => {
  const t = await setup();
  await prisma.issue.update({
    where: { id: t.issue.id }, data: { description: "Checkout fails. Password: DemoRidge74Pine" },
  });
  aiClient.generate.mockResolvedValueOnce({ ...reply, output: { ...output, ...fields } });
  await generate(t).expect(503);
  expect(JSON.stringify(aiClient.generate.mock.calls[0][0].input)).not.toContain("DemoRidge74Pine");
  const [listed] = suggestions(await t.owner.as("get", `${t.ai}/suggestions`).expect(200));
  const row = await load(listed.id);
  expect(row).toMatchObject({ status: "FAILED", errorCode: "INVALID_OUTPUT", output: null });
  expect(JSON.stringify(row.input)).not.toContain("DemoRidge74Pine");
});

it("fails closed before provider calls when input secret redaction cannot be verified", async () => {
  const t = await setup();
  await prisma.issue.update({ where: { id: t.issue.id }, data: { description: 'Password: "ab"' } });
  await generate(t).expect(503);
  expect(aiClient.generate).not.toHaveBeenCalled();
  expect(await prisma.aiSuggestion.count()).toBe(0);
});

it("revalidates legacy output on list, replay and detail without rewriting audit history", async () => {
  const t = await setup();
  const unsafe = { ...output, reproSteps: ["Enter the OTP in the verification field."] };
  const base = {
    organizationId: t.site.org.id, projectId: t.site.project.id, issueId: t.issue.id,
    requestedById: t.owner.id, provider: "groq", kind: "WRITE_UP", status: "READY",
    input: { title: "Checkout issue" }, inputHash: "a".repeat(64), model: "historical-unverified",
  };
  const unsafeRow = await prisma.aiSuggestion.create({ data: { ...base, clientMutationId: "legacy-unsafe", output: unsafe } });
  const safeRow = await prisma.aiSuggestion.create({ data: { ...base, clientMutationId: "legacy-safe", output } });
  const ambiguous = await prisma.aiSuggestion.create({
    data: { ...base, clientMutationId: "legacy-redacted", input: { title: "[redacted]" }, output },
  });
  const list = suggestions(await t.owner.as("get", `${t.ai}/suggestions`).expect(200));
  expect(list.find(({ id }) => id === unsafeRow.id)).toMatchObject({ output: null, model: null });
  expect(list.find(({ id }) => id === safeRow.id)).toMatchObject({ output, model: null });
  expect(list.find(({ id }) => id === ambiguous.id)).toMatchObject({ output: null });
  expect(suggestion(await generate(t, "legacy-unsafe").expect(200))).toMatchObject({ output: null });
  expect(suggestion(await t.owner.as("get", `${t.ai}/suggestions/${unsafeRow.id}`).expect(200)))
    .toMatchObject({ output: null });
  expect(suggestion(await t.owner.as("get", `${t.ai}/suggestions/${safeRow.id}`).expect(200)))
    .toMatchObject({ output });
  await decision(t, unsafeRow.id, "apply", { fields: { title: "Blocked apply" } }).expect(409);
  await t.site.issue(2);
  await t.owner.as("get", `${t.site.path}/issues/2/ai/suggestions/${unsafeRow.id}`).expect(404);
  expect(await load(unsafeRow.id)).toMatchObject({ output: unsafe, model: base.model, safetyPolicyVersion: null, status: "READY" });
  expect(aiClient.generate).not.toHaveBeenCalled();
});

it("scopes generation, lists, apply, and dismiss to the organization, project, and issue", async () => {
  const t = await setup();
  const { id } = suggestion(await generate(t).expect(201));
  const outsider = (await approvalSite("outside")).owner;
  await generate(t, "new", outsider).expect(404);
  await outsider.as("get", `${t.ai}/suggestions`).expect(404);
  await decision(t, id, "dismiss", undefined, outsider).expect(404);
  await decision(t, id, "apply", { fields: { title: "Other" } }, outsider).expect(404);
  const other = await prisma.project.create({ data: { organizationId: t.site.org.id, name: "Another", slug: "another" } });
  await prisma.issue.create({ data: { projectId: other.id, number: 1, title: "Other project issue" } });
  await t.site.issue(2);
  for (const ai of [`${t.site.path}/issues/2/ai`, `/organizations/${t.site.org.id}/projects/another/issues/1/ai`]) {
    expect(suggestions(await t.owner.as("get", `${ai}/suggestions`).expect(200))).toEqual([]);
    await decision({ ...t, ai }, id, "apply", { fields: { title: "Other" } }).expect(404);
    await decision({ ...t, ai }, id, "dismiss").expect(404);
  }
  await generate({ ...t, ai: `${t.site.path}/issues/999/ai` }, "missing").expect(404);
  await decision(t, "invalid-id", "dismiss").expect(404);
  expect((await load(id)).status).toBe("READY");
});

it("lists the ten newest with an ID tie-break, filters kind, and reconciles stale requests", async () => {
  const t = await setup();
  const member = await approvalActor("reader@example.com", {
    organizationId: t.site.org.id, role: "MEMBER", verified: false,
  });
  const createdAt = new Date(Date.now() - 1000);
  const base = {
    organizationId: t.site.org.id, projectId: t.site.project.id, issueId: t.issue.id,
    requestedById: t.owner.id, provider: "groq", input: { title: "Private input metadata" },
    inputHash: "a".repeat(64), createdAt,
  };
  const writeUps = Array.from({ length: 11 }, (_, index) => ({
    ...base, id: randomUUID(), clientMutationId: `write-up-${index}`, kind: "WRITE_UP", status: "READY", output,
  }));
  const stale = randomUUID();
  const ongoing = randomUUID();
  await prisma.aiSuggestion.createMany({ data: [
    ...writeUps,
    { ...base, id: stale, kind: "DUPLICATES", clientMutationId: "stale", createdAt: new Date(Date.now() - AI_RUNNING_TIMEOUT_MS - 1000) },
    { ...base, id: ongoing, kind: "DUPLICATES", clientMutationId: "ongoing" },
  ] });
  const all = await member.as("get", `${t.ai}/suggestions`).expect(200).expect("Cache-Control", "no-store");
  expect(suggestions(all).map(row => row.id)).toEqual([...writeUps.map(row => row.id), ongoing].sort().reverse().slice(0, 10));
  expect(all.text).not.toContain("Private input metadata");
  const list = `${t.ai}/suggestions?kind=DUPLICATES`;
  expect(suggestions(await member.as("get", list).expect(200))).toMatchObject([
    { id: ongoing, status: "RUNNING" }, { id: stale, status: "FAILED", errorCode: "TIMEOUT" },
  ]);
  expect((await load(stale)).completedAt).toBeInstanceOf(Date);
  for (const id of [stale, ongoing]) {
    expect((await decision(t, id, "dismiss").expect(409)).body.code).toBe("AI_SUGGESTION_CLOSED");
  }
  await member.as("get", `${t.ai}/suggestions?kind=unknown`).expect(400);
  expect(aiClient.generate).not.toHaveBeenCalled();
});

it("applies edited fields as the acting member and records field names with no sensitive list values", async () => {
  const t = await setup();
  const member = await approvalActor("editor@example.com", { organizationId: t.site.org.id, role: "MEMBER" });
  const { id } = suggestion(await generate(t).expect(201));
  const fields = {
    title: "  Human-edited checkout title  ", type: "DESIGN",
    reproSteps: ["  Human-edited step  "], acceptanceCriteria: ["Human-edited criterion"],
  };
  const result = suggestion(await decision(t, id, "apply", { fields }, member).expect(200));
  expect(result).toMatchObject({ id, status: "APPLIED", appliedFields: Object.keys(fields), output, decidedAt: expect.any(String) });
  expect(await load(id)).toMatchObject({ decidedById: member.id, status: "APPLIED", decidedAt: new Date(result.decidedAt) });
  const updated = (await member.as("get", t.path).expect(200)).body.data.issue;
  expect(updated).toMatchObject({
    title: fields.title.trim(), type: fields.type, reproSteps: ["Human-edited step"],
    acceptanceCriteria: fields.acceptanceCriteria, description: t.issue.description,
    priority: t.issue.priority, status: t.issue.status,
  });
  const timeline = (await member.as("get", `${t.path}/timeline`).expect(200)).body.data.timeline;
  expect(timeline.map(entry => entry.activityType).sort()).toEqual([
    "ACCEPTANCE_CRITERIA_CHANGED", "AI_SUGGESTION_APPLIED", "REPRO_STEPS_CHANGED", "TITLE_CHANGED", "TYPE_CHANGED",
  ]);
  expect(timeline.every(entry => entry.actor.id === member.id)).toBe(true);
  for (const entry of timeline.filter(row => ["REPRO_STEPS_CHANGED", "ACCEPTANCE_CRITERIA_CHANGED"].includes(row.activityType))) {
    expect(entry).toMatchObject({ oldValue: null, newValue: null });
  }
  expect(timeline.find(row => row.activityType === "AI_SUGGESTION_APPLIED").newValue)
    .toEqual({ suggestionId: id, fields: Object.keys(fields) });
  expect(await prisma.issueComment.count()).toBe(0);
  expect((await decision(t, id, "apply", { fields }).expect(409)).body.code).toBe("AI_SUGGESTION_CLOSED");
});

it("allows selected fields, rejects forbidden values, and requires the verified acting member for decisions", async () => {
  const t = await setup();
  const { id } = suggestion(await generate(t).expect(201));
  const member = await approvalActor("unverified@example.com", {
    organizationId: t.site.org.id, role: "MEMBER", verified: false,
  });
  const body = { fields: { reproSteps: ["Selected step"] } };
  for (const [action, payload] of [["apply", body], ["dismiss", {}]]) {
    const path = `${t.ai}/suggestions/${id}/${action}`;
    await t.owner.as("post", path).send(payload).expect(400);
    expect((await t.owner.as("post", path).set("X-Pinforth-Expected-Actor", member.id).send(payload).expect(409)).body.code)
      .toBe("AUTH_ACTOR_MISMATCH");
    expect((await decision(t, id, action, payload, member).expect(403)).body.code).toBe("EMAIL_NOT_VERIFIED");
  }
  for (const field of ["description", "status", "priority", "assigneeId", "verification", "approval", "clarifyingQuestions"]) {
    await decision(t, id, "apply", { fields: { ...body.fields, [field]: "forbidden" } }).expect(400);
  }
  for (const fields of [{}, { title: "nul\0" }, { acceptanceCriteria: ["  "] }, { reproSteps: [null] }]) {
    await decision(t, id, "apply", { fields }).expect(400);
  }
  await t.owner.as("patch", t.path).send({ acceptanceCriteria: ["Keep this manual criterion"] }).expect(200);
  expect(suggestion(await decision(t, id, "apply", body).expect(200)).appliedFields).toEqual(["reproSteps"]);
  expect((await t.owner.as("get", t.path).expect(200)).body.data.issue).toMatchObject({
    title: t.issue.title, type: t.issue.type, reproSteps: body.fields.reproSteps,
    acceptanceCriteria: ["Keep this manual criterion"],
  });
});

it.each(["title", "description", "type"])("rejects a stale suggestion after a normal %s edit", async (field) => {
  const t = await setup();
  const { id } = suggestion(await generate(t).expect(201));
  await t.owner.as("patch", t.path).send({ [field]: field === "type" ? "CONTENT" : "Changed manually" }).expect(200);
  const response = await decision(t, id, "apply", { fields: { title: "Should not apply" } }).expect(409);
  expect(response.body.code).toBe("AI_SUGGESTION_STALE");
  expect((await load(id)).status).toBe("READY");
  expect(await prisma.issueActivity.count({ where: { type: "AI_SUGGESTION_APPLIED" } })).toBe(0);
  await decision(t, id, "dismiss").expect(200);
});

it("allows only one concurrent decision and makes repeat dismissal preserve the first actor and time", async () => {
  const t = await setup();
  const { id } = suggestion(await generate(t).expect(201));
  const member = await approvalActor("decider@example.com", { organizationId: t.site.org.id, role: "MEMBER" });
  const responses = await Promise.all([
    decision(t, id, "apply", { fields: { title: "Edited in the race" } }),
    decision(t, id, "dismiss", {}, member),
  ]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  expect(responses.find(response => response.status === 409).body.code).toBe("AI_SUGGESTION_CLOSED");

  const second = suggestion(await generate(t, "dismissed").expect(201));
  const dismissed = suggestion(await decision(t, second.id, "dismiss", undefined, member).expect(200));
  expect(dismissed.status).toBe("DISMISSED");
  expect(suggestion(await decision(t, second.id, "dismiss").expect(200))).toEqual(dismissed);
  expect(await load(second.id)).toMatchObject({ decidedById: member.id, decidedAt: new Date(dismissed.decidedAt), appliedFields: [] });
  expect((await decision(t, second.id, "apply", { fields: { title: "Forbidden" } }).expect(409)).body.code)
    .toBe("AI_SUGGESTION_CLOSED");
  expect(await prisma.issueActivity.count({ where: { type: "AI_SUGGESTION_APPLIED" } })).toBe(responses[0].status === 200 ? 1 : 0);
  expect(await prisma.issue.findUnique({ where: { id: t.issue.id } })).toMatchObject({
    title: responses[0].status === 200 ? "Edited in the race" : t.issue.title, status: t.issue.status,
  });
});

it("rolls back the issue, field history and decision if the AI activity write fails", async () => {
  const t = await setup();
  const { id } = suggestion(await generate(t).expect(201));
  await prisma.$executeRawUnsafe(`
    CREATE FUNCTION fail_ai_apply_activity() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'forced test failure'; END;
    $$ LANGUAGE plpgsql
  `);
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER fail_ai_apply_activity BEFORE INSERT ON "IssueActivity"
      FOR EACH ROW WHEN (NEW.type = 'AI_SUGGESTION_APPLIED') EXECUTE FUNCTION fail_ai_apply_activity()
    `);
    await decision(t, id, "apply", { fields: { title: "Rolled back", reproSteps: ["Rolled back step"] } }).expect(500);
    expect(await prisma.issueActivity.count()).toBe(0);
    expect(await load(id)).toMatchObject({ status: "READY", decidedById: null, decidedAt: null, appliedFields: [] });
    expect(await prisma.issue.findUnique({ where: { id: t.issue.id } })).toMatchObject({
      title: t.issue.title, reproSteps: [], updatedAt: t.issue.updatedAt,
    });
  } finally {
    await prisma.$executeRawUnsafe("DROP FUNCTION fail_ai_apply_activity() CASCADE");
  }
  await decision(t, id, "apply", { fields: { title: "Retry after rollback" } }).expect(200);
});

it("validates normal list edits, clears with empty arrays and keeps the fields team-only", async () => {
  const site = await approvalSite();
  const guest = await widgetGuest(site, await widgetRound(site));
  const reported = await guest.feedback().expect(201);
  const issue = await prisma.issue.findFirstOrThrow({ where: { guestLinkId: guest.link.id } });
  const path = `${site.path}/issues/${issue.number}`;
  const member = await approvalActor("editor@example.com", { organizationId: site.org.id, role: "MEMBER" });
  expect((await member.as("get", path).expect(200)).body.data.issue).toMatchObject({ reproSteps: [], acceptanceCriteria: [] });
  const fields = { reproSteps: ["  Private team step  "], acceptanceCriteria: [" Private team criterion "] };
  expect((await member.as("patch", path).send(fields).expect(200)).body.data.issue).toMatchObject({
    reproSteps: ["Private team step"], acceptanceCriteria: ["Private team criterion"],
  });
  await member.as("patch", path).send(fields).expect(200);
  for (const edit of [
    { reproSteps: Array(11).fill("step") }, { acceptanceCriteria: Array(9).fill("criterion") },
    { reproSteps: null }, { reproSteps: ["  "] }, { reproSteps: ["nul\0value"] },
    { acceptanceCriteria: [1] }, { acceptanceCriteria: ["a".repeat(301)] },
  ]) await member.as("patch", path).send(edit).expect(400);
  const approval = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  const publicResponses = [
    reported, await guest.as("get", "/reports").expect(200),
    await guest.as("get", `/reports/${issue.number}`).expect(200),
    await publicApproval("get", tokenFrom(approval)).expect(200),
  ];
  for (const response of publicResponses) {
    expect(response.text).not.toMatch(/reproSteps|acceptanceCriteria|Private team step|Private team criterion/);
  }
  expect(await prisma.issueActivity.count({ where: { type: { in: ["REPRO_STEPS_CHANGED", "ACCEPTANCE_CRITERIA_CHANGED"] } } })).toBe(2);
  expect((await member.as("patch", path).send({ reproSteps: [], acceptanceCriteria: [] }).expect(200)).body.data.issue)
    .toMatchObject({ reproSteps: [], acceptanceCriteria: [] });
});
