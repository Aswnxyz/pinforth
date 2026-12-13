import { Router } from "express";
import { z } from "zod";
import {
  aiDuplicatesResponseSchema, aiRequestSchema, aiSuggestionListResponseSchema, aiSuggestionResponseSchema, applyWriteUpSchema,
  listAiSuggestionsQuerySchema,
} from "@pinforth/shared";
import { notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { getAuth } from "../../middleware/require-auth.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { getMembership } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { parseIssueNumber } from "../issues/issues.schemas.js";
import { decideAiSuggestion, executeAiSuggestion, findAiIssueId, listAiSuggestions, readAiSuggestion } from "./ai-suggestions.service.js";

export const aiIssueRoutes = Router({ mergeParams: true });
const suggestionIdParam = z.uuid();
const dismissBody = z.strictObject({}).optional();

function issueScope(req) {
  return {
    organizationId: getMembership(req).organizationId,
    projectId: getProject(req).id,
    number: parseIssueNumber(req.params.number),
  };
}

function decisionScope(req) {
  const parsed = suggestionIdParam.safeParse(req.params.id);
  if (!parsed.success) throw notFound("Suggestion not found");
  return { ...issueScope(req), suggestionId: parsed.data, actorId: getAuth(req).userId };
}

function sendSuggestion(res, suggestion, status = 200) {
  res.status(status).json({ success: true, data: aiSuggestionResponseSchema.parse({ suggestion }) });
}

aiIssueRoutes.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

async function generateSuggestion(req, kind) {
  const scope = issueScope(req);
  const input = aiRequestSchema.parse(req.body);
  return executeAiSuggestion({
    ...scope, ...input,
    issueId: await findAiIssueId(prisma, scope),
    actorId: getAuth(req).userId,
    expectedActorId: req.get("X-Pinforth-Expected-Actor"),
    kind,
  });
}

aiIssueRoutes.post("/write-up", requireExpectedActor, async (req, res) => {
  const result = await generateSuggestion(req, "WRITE_UP");
  sendSuggestion(res, result.suggestion, result.created ? 201 : 200);
});

aiIssueRoutes.post("/duplicates", requireExpectedActor, async (req, res) => {
  const { created, ...data } = await generateSuggestion(req, "DUPLICATES");
  res.status(created ? 201 : 200).json({ success: true, data: aiDuplicatesResponseSchema.parse(data) });
});

aiIssueRoutes.get("/suggestions", async (req, res) => {
  const { kind } = listAiSuggestionsQuerySchema.parse(req.query);
  const suggestions = await listAiSuggestions(issueScope(req), kind);
  res.json({ success: true, data: aiSuggestionListResponseSchema.parse({ suggestions }) });
});

aiIssueRoutes.get("/suggestions/:id", async (req, res) => {
  const scope = decisionScope(req);
  sendSuggestion(res, await readAiSuggestion(scope, scope.suggestionId));
});

aiIssueRoutes.post("/suggestions/:id/apply", requireExpectedActor, async (req, res) => {
  const { fields } = applyWriteUpSchema.parse(req.body);
  sendSuggestion(res, await decideAiSuggestion(decisionScope(req), "APPLIED", fields));
});

aiIssueRoutes.post("/suggestions/:id/dismiss", requireExpectedActor, async (req, res) => {
  dismissBody.parse(req.body);
  sendSuggestion(res, await decideAiSuggestion(decisionScope(req), "DISMISSED"));
});
