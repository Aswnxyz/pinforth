import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { readAiSettings } from "../src/modules/ai/ai-workspace.js";
import { createAiSuggestionRunner, listAiSuggestions, readAiSuggestion, decideAiSuggestion } from "../src/modules/ai/ai-suggestions.service.js";
import { approvalActor, approvalSite } from "./approval-fixtures.js";
import { resetDatabase } from "./reset-database.js";

beforeEach(async () => { env.AI_GENERATION_ENABLED = true; await resetDatabase(); });
afterEach(() => { env.AI_GENERATION_ENABLED = false; vi.restoreAllMocks(); });
afterAll(() => prisma.$disconnect());

it.each(["issue", "project"])("retains monthly and member usage after deleting a %s and hides orphaned suggestions", async deletion => {
  const site = await approvalSite();
  // Use a deletable project without unrelated environment/deployment restrictions.
  site.project = await prisma.project.create({ data: { organizationId: site.org.id, name: "Reviewed", slug: "reviewed" } });
  const issue = await prisma.issue.create({ data: { projectId: site.project.id, title: "Report", number: 1 } });
  let now = new Date();
  await prisma.organization.update({ where: { id: site.org.id }, data: { aiEnabled: true, aiMonthlyLimit: 20 } });
  const states = ["RUNNING", "READY", "FAILED", "APPLIED", "DISMISSED"];
  await prisma.aiSuggestion.createMany({ data: Array.from({ length: 20 }, (_, index) => ({
    organizationId: site.org.id, projectId: site.project.id, issueId: issue.id, requestedById: site.owner.id,
    kind: "WRITE_UP", provider: "anthropic", status: states[index % states.length],
    clientMutationId: "spent-" + index, input: {}, inputHash: "a".repeat(64), createdAt: now,
  })) });
  const before = await prisma.aiSuggestion.findMany({ orderBy: { id: "asc" } });
  const memberCount = () => prisma.aiSuggestion.count({ where: {
    organizationId: site.org.id, requestedById: site.owner.id,
    createdAt: { gt: new Date(now.getTime() - 15 * 60_000), lte: now },
  } });
  expect((await readAiSettings(site.org.id)).usedThisMonth).toBe(20);
  expect(await memberCount()).toBe(20);
  await prisma[deletion].delete({ where: { id: deletion === "issue" ? issue.id : site.project.id } });
  expect(await prisma.aiSuggestion.findMany({ orderBy: { id: "asc" } }))
    .toEqual(before.map(row => ({ ...row, issueId: null, projectId: deletion === "project" ? null : site.project.id })));
  expect((await readAiSettings(site.org.id)).usedThisMonth).toBe(20);
  expect(await memberCount()).toBe(20);
  const oldScope = { organizationId: site.org.id, projectId: site.project.id, number: 1 };
  await expect(listAiSuggestions(oldScope)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(readAiSuggestion(oldScope, before[0].id)).rejects.toMatchObject({ code: "NOT_FOUND" });

  const project = deletion === "issue" ? site.project : await prisma.project.create({
    data: { organizationId: site.org.id, name: "Replacement", slug: site.project.slug },
  });
  const replacement = await prisma.issue.create({ data: { projectId: project.id, title: "New report", number: 1 } });
  const scope = { ...oldScope, projectId: project.id };
  expect(await listAiSuggestions(scope)).toEqual([]);
  await expect(readAiSuggestion(scope, before[0].id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(decideAiSuggestion({ ...scope, actorId: site.owner.id, suggestionId: before[0].id }, "DISMISSED"))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
  const client = { provider: "anthropic", isAvailable: vi.fn(async () => true), generate: vi.fn(async () => ({
    failure: null, usage: { inputTokens: 10, outputTokens: 5 }, output: { title: "Check layout", type: "BUG", reproSteps: [],
      acceptanceCriteria: [], clarifyingQuestions: [], confidence: "LOW" },
  })) };
  const run = createAiSuggestionRunner({ client, clock: async () => now });
  const args = { ...scope, issueId: replacement.id, actorId: site.owner.id, expectedActorId: site.owner.id,
    kind: "WRITE_UP", clientMutationId: "after-deletion" };
  await expect(run(args)).rejects.toMatchObject({ code: "AI_LIMIT_REACHED" });
  await prisma.organization.update({ where: { id: site.org.id }, data: { aiMonthlyLimit: 300 } });
  if (deletion === "issue") {
    await expect(run(args)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(client.generate).not.toHaveBeenCalled();
  } else {
    // The member limit is per project, and a replacement project starts with its own.
    await expect(run({ ...args, clientMutationId: "replacement-project" })).resolves.toMatchObject({ created: true });
    expect(client.generate).toHaveBeenCalledTimes(1);
  }
  const earlierCalls = client.generate.mock.calls.length;
  const otherMember = await approvalActor("other@example.com", { organizationId: site.org.id, role: "MEMBER" });
  await expect(run({ ...args, actorId: otherMember.id, expectedActorId: otherMember.id }))
    .resolves.toMatchObject({ created: true });
  const outside = await approvalSite("outside");
  await prisma.organizationMember.create({ data: { organizationId: outside.org.id, userId: site.owner.id } });
  await prisma.organization.update({ where: { id: outside.org.id }, data: { aiEnabled: true } });
  const outsideIssue = await outside.issue(1);
  await expect(run({ ...args, organizationId: outside.org.id, projectId: outside.project.id, issueId: outsideIssue.id }))
    .resolves.toMatchObject({ created: true });
  now = new Date(now.getTime() + 15 * 60_000);
  await expect(run(args)).resolves.toMatchObject({ created: true });
  expect(client.generate).toHaveBeenCalledTimes(earlierCalls + 3);
});

it("returns NOT_FOUND and keeps the usage when the issue is deleted while the model runs", async () => {
  const site = await approvalSite();
  site.project = await prisma.project.create({ data: { organizationId: site.org.id, name: "Reviewed", slug: "reviewed" } });
  const issue = await prisma.issue.create({ data: { projectId: site.project.id, title: "Report", number: 1 } });
  await prisma.organization.update({ where: { id: site.org.id }, data: { aiEnabled: true } });
  const client = { provider: "anthropic", isAvailable: vi.fn(async () => true), generate: vi.fn(async () => {
    await prisma.issue.delete({ where: { id: issue.id } });
    return { failure: null, usage: { inputTokens: 10, outputTokens: 5 }, output: { title: "Check layout", type: "BUG",
      reproSteps: [], acceptanceCriteria: [], clarifyingQuestions: [], confidence: "LOW" } };
  }) };
  const run = createAiSuggestionRunner({ client });
  await expect(run({ organizationId: site.org.id, projectId: site.project.id, issueId: issue.id, actorId: site.owner.id,
    expectedActorId: site.owner.id, kind: "WRITE_UP", clientMutationId: "deleted-mid-call" }))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
  const kept = await prisma.aiSuggestion.findFirst();
  expect(kept).toMatchObject({ issueId: null, projectId: site.project.id });
  expect(kept.status).not.toBe("RUNNING");
  expect((await readAiSettings(site.org.id)).usedThisMonth).toBe(1);
});
