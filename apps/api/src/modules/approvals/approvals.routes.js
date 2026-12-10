import {
  approvalLinkEmailOptionsSchema,
  createApprovalRequestSchema,
  emptyApprovalMutationSchema,
  listApprovalRequestsQuerySchema,
  readinessQuerySchema,
} from "@pinforth/shared";
import { Router } from "express";
import { z } from "zod";
import { notFound, unauthorized } from "../../lib/errors.js";
import { getAuth } from "../../middleware/require-auth.js";
import { getEnvironment, requireEnvironment } from "../../middleware/require-environment.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { getMembership, requireMembershipRole } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { requireVerifiedEmail } from "../../middleware/require-verified-email.js";
import { clientIp, limiter } from "../auth/rate-limit.js";
import { hashToken } from "../auth/tokens.js";
import {
  changeOpenApproval,
  countOpenApprovals,
  createApprovalRequest,
  findApprovalToken,
  getApprovalRequest,
  getPublicApproval,
  listApprovalRequests,
  recordPublicDecision,
} from "./approvals.service.js";
import { deliverApprovalLink } from "./approval-link-email.service.js";
import { getReadiness } from "./readiness.service.js";

export const teamApprovalRoutes = Router({ mergeParams: true });
export const publicApprovalRoutes = Router();
const canManage = [requireMembershipRole("OWNER", "ADMIN"), requireVerifiedEmail, requireExpectedActor];
const idSchema = z.uuid();

function parseRequestId(req) {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) throw notFound("Approval request not found");
  return id.data.toLowerCase();
}

export async function approvalCountHandler(req, res) {
  const awaitingApprovalCount = await countOpenApprovals(getMembership(req).organizationId);
  res.json({ success: true, data: { awaitingApprovalCount } });
}

export const readinessHandlers = [requireEnvironment, async (req, res) => {
  const { deploymentId } = readinessQuerySchema.parse(req.query);
  const data = await getReadiness(getProject(req).id, getEnvironment(req).id, deploymentId);
  res.json({ success: true, data });
}];

teamApprovalRoutes.get("/", async (req, res) => {
  const query = listApprovalRequestsQuerySchema.parse(req.query);
  const data = await listApprovalRequests(getProject(req).id, query);
  res.json({ success: true, data });
});

teamApprovalRoutes.post("/", canManage, async (req, res) => {
  const input = createApprovalRequestSchema.parse(req.body);
  const project = getProject(req);
  const data = await createApprovalRequest(project, getAuth(req).userId, input);
  const linkEmail = await deliverApprovalLink(project.organizationId, data, input.emailLink);
  res.status(data.link ? 201 : 200).json({ success: true, data: { ...data, linkEmail } });
});

teamApprovalRoutes.get("/:id", async (req, res) => {
  const data = await getApprovalRequest(getProject(req).id, parseRequestId(req));
  res.json({ success: true, data });
});

teamApprovalRoutes.post("/:id/withdraw", canManage, async (req, res) => {
  const id = parseRequestId(req);
  emptyApprovalMutationSchema.parse(req.body);
  const data = await changeOpenApproval(getProject(req), getAuth(req).userId, id, "withdraw");
  res.json({ success: true, data });
});

teamApprovalRoutes.post("/:id/link", canManage, async (req, res) => {
  const id = parseRequestId(req);
  const { emailLink } = approvalLinkEmailOptionsSchema.parse(req.body);
  const project = getProject(req);
  const data = await changeOpenApproval(project, getAuth(req).userId, id, "link");
  const linkEmail = await deliverApprovalLink(project.organizationId, data, emailLink);
  res.json({ success: true, data: { ...data, linkEmail } });
});

const windowMs = 15 * 60 * 1000;
const readIpLimit = limiter({ windowMs, limit: 90, keyGenerator: clientIp });
const decisionIpLimit = limiter({ windowMs, limit: 30, keyGenerator: clientIp });
// Allocate token limiter keys only for known requests. Rotation keeps the
// request's limit and random invalid tokens only consume the IP budget.
const readTokenLimit = limiter({ windowMs, limit: 45, keyGenerator: (req) => req.approval.id });
const decisionTokenLimit = limiter({ windowMs, limit: 15, keyGenerator: (req) => req.approval.id });

async function requireApprovalToken(req, _res, next) {
  const match = /^Bearer (pf_ap_[A-Za-z0-9_-]{43})$/i.exec(req.get("authorization") ?? "");
  if (!match) throw unauthorized("Invalid approval token");
  const tokenHash = hashToken(match[1]);
  req.approval = { id: await findApprovalToken(tokenHash), tokenHash };
  next();
}

publicApprovalRoutes.get("/current", readIpLimit, requireApprovalToken, readTokenLimit, async (req, res) => {
  const { id, tokenHash } = req.approval;
  const data = await getPublicApproval(id, tokenHash);
  res.json({ success: true, data });
});

publicApprovalRoutes.post("/current/decision", decisionIpLimit, requireApprovalToken, decisionTokenLimit, async (req, res) => {
  const { id, tokenHash } = req.approval;
  const { created, ...data } = await recordPublicDecision(id, tokenHash, req.body, {
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.status(created ? 201 : 200).json({ success: true, data });
});
