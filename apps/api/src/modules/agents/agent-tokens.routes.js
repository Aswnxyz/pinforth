import { Router } from "express";
import { z } from "zod";
import {
  agentTokenListResponseSchema, createAgentTokenResponseSchema, createAgentTokenSchema, revokeAgentTokenResponseSchema,
} from "@pinforth/shared";
import { notFound } from "../../lib/errors.js";
import { getAuth } from "../../middleware/require-auth.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { requireMembershipRole } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { createAgentToken, listAgentTokens, revokeAgentToken } from "./agent-tokens.service.js";

export const agentTokenRoutes = Router({ mergeParams: true });
const manager = requireMembershipRole("OWNER", "ADMIN");
const tokenIdSchema = z.uuid();

function scope(req) {
  const project = getProject(req);
  return { organizationId: project.organizationId, projectId: project.id };
}

agentTokenRoutes.get("/", async (req, res) => {
  const data = agentTokenListResponseSchema.parse(await listAgentTokens(scope(req)));
  res.json({ success: true, data });
});

agentTokenRoutes.post("/", manager, requireExpectedActor, async (req, res) => {
  const input = createAgentTokenSchema.parse(req.body);
  const data = createAgentTokenResponseSchema.parse(await createAgentToken(scope(req), getAuth(req).userId, input));
  res.status(201).json({ success: true, data });
});

agentTokenRoutes.delete("/:id", manager, requireExpectedActor, async (req, res) => {
  const id = tokenIdSchema.safeParse(req.params.id);
  if (!id.success) throw notFound("Agent token not found");
  const data = revokeAgentTokenResponseSchema.parse(await revokeAgentToken(scope(req), getAuth(req).userId, id.data));
  res.json({ success: true, data });
});
