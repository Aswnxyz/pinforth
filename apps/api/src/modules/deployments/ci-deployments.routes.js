import { createHash } from "node:crypto";
import express from "express";
import { AppError } from "../../lib/errors.js";
import { cleanupExpiredApiRateLimits, consumeApiAllowance } from "../../lib/api-rate-limit.js";
import { prisma } from "../../lib/prisma.js";
import { notFoundHandler } from "../../middleware/error-handler.js";
import { authenticateDeployToken, recordDeploymentWithToken, touchDeployToken } from "./deploy-tokens.service.js";
import { createDeploymentSchema } from "./deployments.schemas.js";

export const ciDeploymentRoutes = express.Router();
const windowSeconds = 15 * 60;

ciDeploymentRoutes.use((req, res, next) => {
  res.locals.sensitiveDeployToken = true;
  res.set("Cache-Control", "no-store");
  if (req.get("Origin") !== undefined) {
    throw new AppError(403, "ORIGIN_NOT_ALLOWED", "Deployments recorded by CI cannot include an Origin header");
  }
  next();
});

async function authorize(req, res, next) {
  await cleanupExpiredApiRateLimits();
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  const ipHash = createHash("sha256").update(ip).digest("hex");
  await consumeApiAllowance(prisma, `deploy-ip:${ipHash}`, 120, windowSeconds);
  const tokenId = await authenticateDeployToken(req.get("Authorization"));
  await consumeApiAllowance(prisma, `deploy-token:${tokenId}`, 60, windowSeconds);
  await touchDeployToken(tokenId);
  res.locals.deployTokenId = tokenId;
  next();
}

ciDeploymentRoutes.post("/", authorize, express.json({ limit: "64kb" }), async (req, res) => {
  const input = createDeploymentSchema.parse(req.body);
  const { deployment, created } = await recordDeploymentWithToken(res.locals.deployTokenId, input);
  res.status(created ? 201 : 200).json({ success: true, data: { deployment } });
});

ciDeploymentRoutes.use(notFoundHandler);
ciDeploymentRoutes.use((err, _req, res, next) => {
  if (err instanceof AppError && err.status === 401) res.set("WWW-Authenticate", "Bearer");
  if (err instanceof AppError && err.status === 429) res.set("Retry-After", String(windowSeconds));
  next(err);
});
