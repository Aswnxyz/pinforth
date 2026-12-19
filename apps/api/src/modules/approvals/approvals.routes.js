import {
  keyedReplaceApprovalLinkSchema,
  replaceApprovalLinkSchema,
  createApprovalRequestSchema,
  createMultipleApproverRequestSchema,
  emptyApprovalMutationSchema,
  listApprovalRequestsQuerySchema,
  onBehalfDecisionSchema,
  readinessQuerySchema,
} from "@pinforth/shared";
import { setTimeout as delay } from "node:timers/promises";
import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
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
  getPublicSignoff,
  getTeamSignoff,
  listApprovalRequests,
  recordDecisionOnBehalf,
  recordPublicDecision,
} from "./approvals.service.js";
import { deliverApprovalLinks } from "./approval-link-email.service.js";
import { deliverOnBehalfNotice } from "./approval-on-behalf-email.service.js";
import { getReadiness } from "./readiness.service.js";
import { renderSignoffPdf, sendSignoffPdf } from "./signoff-pdf.js";

export const teamApprovalRoutes = Router({ mergeParams: true });
export const publicApprovalRoutes = Router();
const canManage = [requireMembershipRole("OWNER", "ADMIN"), requireVerifiedEmail, requireExpectedActor];
const teamSignoffLimit = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => getAuth(req).userId,
});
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
  const schema = req.body && typeof req.body === "object" && Object.hasOwn(req.body, "approvers")
    ? createMultipleApproverRequestSchema : createApprovalRequestSchema;
  const input = schema.parse(req.body);
  const project = getProject(req);
  const { request, links: issued } = await createApprovalRequest(project, getAuth(req).userId, input, req.body);
  const links = await deliverApprovalLinks(request.id, issued);
  const single = links.length === 1 ? links[0] : null;
  res.status(links.length ? 201 : 200).json({
    success: true, data: { request, links, link: single?.link ?? null, linkEmail: single?.linkEmail ?? null },
  });
});

teamApprovalRoutes.get("/:id/signoff.pdf", teamSignoffLimit, async (req, res) => {
  const row = await getTeamSignoff(getProject(req).id, parseRequestId(req));
  sendSignoffPdf(res, await renderSignoffPdf(row));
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

async function replaceAfterDelivery(project, actorId, id, options) {
  const deadline = performance.now() + 12_000;
  for (;;) {
    try {
      return await changeOpenApproval(project, actorId, id, "link", options);
    } catch (error) {
      if (error.code !== "APPROVAL_LINK_DELIVERY_IN_PROGRESS" || performance.now() >= deadline) throw error;
      // Wait outside the database transaction. An interrupted send can outlive this HTTP wait.
      await delay(100);
    }
  }
}

async function replaceLink(req, res) {
  const id = parseRequestId(req);
  const schema = env.APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY ? keyedReplaceApprovalLinkSchema : replaceApprovalLinkSchema;
  const { emailLink, clientMutationId } = schema.parse(req.body);
  const project = getProject(req);
  const parsed = idSchema.optional().safeParse(req.params.approverId);
  if (!parsed.success) throw notFound("Approver not found");
  const { request, replayed, link, issued } = await replaceAfterDelivery(
    project, getAuth(req).userId, id, { approverId: parsed.data?.toLowerCase(), clientMutationId, emailLink },
  );
  const [delivery] = await deliverApprovalLinks(id, issued ? [issued] : []);
  res.json({ success: true, data: { request, replayed, link, linkEmail: delivery?.linkEmail ?? null } });
}

teamApprovalRoutes.post("/:id/link", canManage, replaceLink);
teamApprovalRoutes.post("/:id/approvers/:approverId/link", canManage, replaceLink);

teamApprovalRoutes.post("/:id/approvers/:approverId/decision-on-behalf", canManage, async (req, res) => {
  const approvalRequestId = parseRequestId(req);
  const parsed = idSchema.safeParse(req.params.approverId);
  if (!parsed.success) throw notFound("Approver not found");
  const approverId = parsed.data.toLowerCase();
  const input = onBehalfDecisionSchema.parse(req.body);
  const { created, decisionId, status } = await recordDecisionOnBehalf(
    getProject(req), getAuth(req).userId, approvalRequestId, approverId, input,
  );
  const approverEmail = await deliverOnBehalfNotice(decisionId);
  res.status(created ? 201 : 200).json({ success: true, data: { approverId, status, approverEmail } });
});

const windowMs = 15 * 60 * 1000;
const readIpLimit = limiter({ windowMs, limit: 90, keyGenerator: clientIp });
const decisionIpLimit = limiter({ windowMs, limit: 30, keyGenerator: clientIp });
// Allocate limiter keys only for known approvers. Rotating a token keeps the
// approver's limit and random invalid tokens only consume the IP budget.
const readTokenLimit = limiter({ windowMs, limit: 45, keyGenerator: (req) => req.approval.id });
const decisionTokenLimit = limiter({ windowMs, limit: 15, keyGenerator: (req) => req.approval.id });

async function requireApprovalToken(req, _res, next) {
  const match = /^Bearer (pf_ap_[A-Za-z0-9_-]{43})$/i.exec(req.get("authorization") ?? "");
  if (!match) throw unauthorized("Invalid approval token");
  const tokenHash = hashToken(match[1]);
  req.approval = { ...await findApprovalToken(tokenHash), tokenHash };
  next();
}

publicApprovalRoutes.get("/current", readIpLimit, requireApprovalToken, readTokenLimit, async (req, res) => {
  const data = await getPublicApproval(req.approval);
  res.json({ success: true, data });
});

publicApprovalRoutes.get("/current/signoff.pdf", readIpLimit, requireApprovalToken, readTokenLimit, async (req, res) => {
  const row = await getPublicSignoff(req.approval);
  sendSignoffPdf(res, await renderSignoffPdf(row));
});

publicApprovalRoutes.post("/current/decision", decisionIpLimit, requireApprovalToken, decisionTokenLimit, async (req, res) => {
  const { created, ...data } = await recordPublicDecision(req.approval, req.body, {
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.status(created ? 201 : 200).json({ success: true, data });
});
