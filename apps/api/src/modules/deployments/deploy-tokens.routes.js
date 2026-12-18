import { Router } from "express";
import { z } from "zod";
import {
  createDeployTokenResponseSchema, createDeployTokenSchema, deployTokenListResponseSchema, revokeDeployTokenResponseSchema,
} from "@pinforth/shared";
import { notFound } from "../../lib/errors.js";
import { getAuth } from "../../middleware/require-auth.js";
import { getEnvironment, requireEnvironment } from "../../middleware/require-environment.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { getMembership, requireMembershipRole } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { createDeployToken, listDeployTokens, revokeDeployToken } from "./deploy-tokens.service.js";

export const deployTokenRoutes = Router({ mergeParams: true });
const canManage = requireMembershipRole("OWNER", "ADMIN");
const tokenIdSchema = z.uuid();

function scope(req) {
  return {
    organizationId: getMembership(req).organizationId,
    projectId: getProject(req).id,
    environmentId: getEnvironment(req).id,
  };
}

function serializeToken(token) {
  return {
    ...token,
    createdAt: token.createdAt.toISOString(),
    expiresAt: token.expiresAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    revokedAt: token.revokedAt?.toISOString() ?? null,
  };
}

deployTokenRoutes.use(requireEnvironment);

deployTokenRoutes.post("/", canManage, requireExpectedActor, async (req, res) => {
  const input = createDeployTokenSchema.parse(req.body);
  const { token, secret } = await createDeployToken(scope(req), getAuth(req).userId, input);
  const data = createDeployTokenResponseSchema.parse({ token: serializeToken(token), secret });
  res.status(201).json({ success: true, data });
});

deployTokenRoutes.get("/", async (req, res) => {
  const { tokens } = await listDeployTokens(scope(req));
  const data = deployTokenListResponseSchema.parse({ tokens: tokens.map(serializeToken) });
  res.status(200).json({ success: true, data });
});

deployTokenRoutes.delete("/:id", canManage, requireExpectedActor, async (req, res) => {
  const id = tokenIdSchema.safeParse(req.params.id);
  if (!id.success) throw notFound("Deploy token not found");
  const { token } = await revokeDeployToken(scope(req), getAuth(req).userId, id.data);
  const data = revokeDeployTokenResponseSchema.parse({ token: serializeToken(token) });
  res.status(200).json({ success: true, data });
});
