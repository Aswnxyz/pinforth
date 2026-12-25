import { Router, json } from "express";
import {
  clientReportQuerySchema, clientReportsQuerySchema, createClientReplySchema,
  createWidgetIssueSchema, uploadFieldsSchema, widgetExchangeSchema, widgetSeenSchema,
} from "@pinforth/shared";
import { consumeApiAllowance } from "../../lib/api-rate-limit.js";
import { prisma } from "../../lib/prisma.js";
import { notFound, unauthorized } from "../../lib/errors.js";
import { clientIp, limiter } from "../auth/rate-limit.js";
import {
  authenticateWidgetSession, createWidgetIssue, exchangeWidgetHandoff, recordWidgetSeen, reviewPaused, signOutWidgetSession,
} from "./widget.service.js";
import { createWidgetReply, getWidgetReport, listWidgetReports } from "./widget-reports.service.js";
import { z } from "zod";
import { readMultipart, processFile } from "../attachments/files.js";
import { releasePendingUpload, uploadAttachment } from "../attachments/attachments.service.js";
import { uploadIpLimiter, uploadIdentityLimiter, uploadGuestSessionLimiter, uploadCapacity } from "../attachments/attachments.routes.js";

const router = Router();

// Widget-specific CORS preflight and headers
router.use((req, res, next) => {
  const origin = req.get("origin");
  if (origin) {
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Idempotency-Key"
    );
    res.setHeader("Access-Control-Max-Age", "86400");
    res.status(204).end();
    return;
  }

  next();
});

router.use("/reports", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  res.locals.sensitiveWidgetReport = true;
  next();
});

// Enforce strict 64KB payload limit for widget submissions
router.use(json({ limit: "64kb" }));

const widgetExchangeLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: clientIp,
});

const widgetIssueLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyGenerator: clientIp,
});

function getBearerToken(req) {
  const authHeader = req.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  return authHeader.slice(7).trim();
}

const reportWindow = 15 * 60 * 1000;
const reportIpLimit = limiter({ windowMs: reportWindow, limit: 300, keyGenerator: clientIp });
const replyIpLimit = limiter({ windowMs: reportWindow, limit: 60, keyGenerator: clientIp });
// A client moves between hidden links as rounds change, so their own id is the key.
const reportGuestKey = req => req.widgetSession.reviewerId ? `reviewer:${req.widgetSession.reviewerId}` : req.widgetSession.guestLinkId;
const reportLinkLimit = limiter({ windowMs: reportWindow, limit: 150, keyGenerator: reportGuestKey });
const replyLinkLimit = limiter({ windowMs: reportWindow, limit: 20, keyGenerator: reportGuestKey });
const reportNumber = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(2147483647));

async function requireWidgetSession(req, _res, next) {
  req.widgetSession = await authenticateWidgetSession(getBearerToken(req), req.get("origin"));
  next();
}

// Reading works while a client's reviews are paused; adding to a report doesn't.
function requireOpenReview(req, _res, next) {
  if (req.widgetSession.reviewPaused) return next(reviewPaused());
  next();
}

router.get("/reports", reportIpLimit, requireWidgetSession, reportLinkLimit, async (req, res) => {
  const data = await listWidgetReports(req.widgetSession, clientReportsQuerySchema.parse(req.query));
  res.json({ success: true, data });
});

router.get("/reports/:number", reportIpLimit, requireWidgetSession, reportLinkLimit, async (req, res) => {
  const number = reportNumber.parse(req.params.number);
  const data = await getWidgetReport(req.widgetSession, number, clientReportQuerySchema.parse(req.query));
  res.json({ success: true, data });
});

router.post("/reports/:number/comments", replyIpLimit, requireWidgetSession, replyLinkLimit, async (req, res) => {
  const number = reportNumber.parse(req.params.number);
  const input = createClientReplySchema.parse(req.body);
  const { created, comment } = await createWidgetReply(getBearerToken(req), req.get("origin"), number, input);
  res.status(created ? 201 : 200).json({ success: true, data: { comment } });
});

router.post("/sessions/exchange", widgetExchangeLimiter, async (req, res) => {
  const input = widgetExchangeSchema.parse(req.body);
  const origin = req.get("origin");

  const result = await exchangeWidgetHandoff(input.handoffCode, origin, {
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });

  const { allowedOrigin: _ignored, ...data } = result;

  res.status(200).json({ success: true, data });
});

router.post("/uploads", uploadIpLimiter, requireWidgetSession, requireOpenReview, uploadIdentityLimiter, uploadGuestSessionLimiter, uploadCapacity(async (req, res) => {
  const input = await readMultipart(req, true);
  z.object({ clientUploadId: z.string() }).strict().parse(input.fields);
  const fields = uploadFieldsSchema.parse({ ...input.fields, purpose: "ISSUE" });
  const file = await processFile(input, true);
  const session = req.widgetSession;
  const round = session.guestLink.reviewRound;
  const result = await uploadAttachment({ organizationId: round.project.organizationId, projectId: round.projectId,
    guestSessionId: session.id, guestLinkId: session.guestLinkId, environmentId: round.environmentId,
    reviewRoundId: round.id }, fields, file, input.bytes, false,
    tx => authenticateWidgetSession(getBearerToken(req), req.get("origin"), tx, true));
  res.status(result.created ? 201 : 200).json({ success: true, data: { attachment: result.attachment } });
}));

// Frees a removed image's slot; addressed by the widget's own id, which it has
// even when the upload's answer never arrived.
router.delete("/uploads/:clientUploadId", uploadIpLimiter, requireWidgetSession, uploadGuestSessionLimiter, async (req, res) => {
  const clientUploadId = z.string().trim().min(1).max(128).parse(req.params.clientUploadId);
  const session = req.widgetSession;
  const data = await releasePendingUpload({ projectId: session.guestLink.reviewRound.projectId, guestSessionId: session.id }, clientUploadId);
  res.json({ success: true, data });
});

router.post("/issues", widgetIssueLimiter, async (req, res) => {
  const token = getBearerToken(req);
  if (!token) {
    throw unauthorized("Bearer session token is required");
  }

  const input = createWidgetIssueSchema.parse(req.body);
  const origin = req.get("origin");

  const result = await createWidgetIssue(token, origin, input);

  const statusCode = result.isDuplicate ? 200 : 201;

  res.status(statusCode).json({
    success: true,
    data: { issue: result.issue },
  });
});

// Install check: always 204, so it never tells a site anything; over the limit it just doesn't write.
router.post("/seen", async (req, res) => {
  const input = widgetSeenSchema.safeParse(req.body ?? {});
  try {
    await consumeApiAllowance(prisma, `widget-seen:${clientIp(req)}`, 120, 3600);
    if (input.success) await recordWidgetSeen(req.get("origin"), input.data.version);
  } catch {
    // Over the limit, or a write that failed: the widget ignores the answer either way.
  }
  res.status(204).end();
});

router.delete("/sessions/current", async (req, res) => {
  await signOutWidgetSession(getBearerToken(req));
  res.status(204).end();
});

router.use((_req, _res, next) => {
  next(notFound("Widget route not found"));
});

// Router-level error middleware to handle widget error responses and origin rejection
router.use((err, req, res, next) => {
  // If the request was rejected due to an unauthorized staging origin,
  // ensure Access-Control-Allow-Origin is stripped so the browser rejects cross-origin access.
  if (err?.status === 403 && err?.message === "Origin not allowed for this environment") {
    res.removeHeader("Access-Control-Allow-Origin");
  }
  next(err);
});

export default router;
