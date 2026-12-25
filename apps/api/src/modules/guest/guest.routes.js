import { Router } from "express";
import {
  guestExchangeSchema, reviewerHandoffResultSchema, reviewerHandoffSchema, reviewerLandingSchema,
  reviewerLinkRequestSchema, reviewerOpenSchema,
} from "@pinforth/shared";
import { clientIp, limiter } from "../auth/rate-limit.js";
import { openReviewerInvite, reviewerHandoff } from "../reviewers/reviewer-access.js";
import { requestReviewerLinks } from "../reviewers/reviewers.service.js";
import { exchangeGuestToken } from "./guest.service.js";

const router = Router();

const guestExchangeLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: clientIp,
});

router.post("/reviews/exchange", guestExchangeLimiter, async (req, res) => {
  const input = guestExchangeSchema.parse(req.body);

  const result = await exchangeGuestToken(input.token);

  res.status(200).json({ success: true, data: result });
});

// Invited clients (client-experience-v1 §3.3). A 401 means the link no longer works.
router.post("/reviewers/open", guestExchangeLimiter, async (req, res) => {
  const { token } = reviewerOpenSchema.parse(req.body);
  const data = reviewerLandingSchema.parse(await openReviewerInvite(token));
  res.status(200).json({ success: true, data });
});

router.post("/reviewers/handoff", guestExchangeLimiter, async (req, res) => {
  const { token, environmentId, path } = reviewerHandoffSchema.parse(req.body);
  const data = reviewerHandoffResultSchema.parse(await reviewerHandoff(token, environmentId, path));
  res.status(200).json({ success: true, data });
});

const linkRequestLimiter = limiter({ windowMs: 60 * 60 * 1000, limit: 20, keyGenerator: clientIp });

// Always the same answer, sent before any lookup, so it never reveals whether an email is invited.
router.post("/reviewers/link-request", linkRequestLimiter, async (req, res) => {
  const { email } = reviewerLinkRequestSchema.parse(req.body);
  requestReviewerLinks(email);
  res.status(202).json({ success: true, data: { sent: true } });
});

export default router;
