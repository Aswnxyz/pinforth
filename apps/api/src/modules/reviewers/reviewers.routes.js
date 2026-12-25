import { Router } from "express";
import { z } from "zod";
import { createReviewerSchema, reviewerInviteResultSchema, reviewerListSchema, reviewerSummarySchema } from "@pinforth/shared";
import { notFound } from "../../lib/errors.js";
import { getAuth } from "../../middleware/require-auth.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { requireMembershipRole } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { inviteReviewer, listReviewers, removeReviewer, resendReviewerInvite, signOutReviewer } from "./reviewers.service.js";

// Mounted under /organizations/:orgId/projects/:projectSlug/reviewers with
// requireAuth and requireProject applied. Every member reads; managers write.
export const reviewerRoutes = Router({ mergeParams: true });
const canManage = requireMembershipRole("OWNER", "ADMIN");
const reviewerIdSchema = z.uuid();

const scope = (req) => ({ projectId: getProject(req).id });

function reviewerId(req) {
  const id = reviewerIdSchema.safeParse(req.params.id);
  if (!id.success) throw notFound("Client not found");
  return id.data;
}

reviewerRoutes.get("/", async (req, res) => {
  const data = reviewerListSchema.parse({ reviewers: await listReviewers(scope(req).projectId) });
  res.status(200).json({ success: true, data });
});

reviewerRoutes.post("/", canManage, requireExpectedActor, async (req, res) => {
  const input = createReviewerSchema.parse(req.body);
  const data = reviewerInviteResultSchema.parse(await inviteReviewer(scope(req), getAuth(req).userId, input));
  res.status(201).json({ success: true, data });
});

reviewerRoutes.post("/:id/invite", canManage, requireExpectedActor, async (req, res) => {
  const data = reviewerInviteResultSchema.parse(await resendReviewerInvite(scope(req), getAuth(req).userId, reviewerId(req)));
  res.status(200).json({ success: true, data });
});

reviewerRoutes.post("/:id/sign-out", canManage, requireExpectedActor, async (req, res) => {
  const { reviewer } = await signOutReviewer(scope(req), reviewerId(req));
  res.status(200).json({ success: true, data: { reviewer: reviewerSummarySchema.parse(reviewer) } });
});

reviewerRoutes.delete("/:id", canManage, requireExpectedActor, async (req, res) => {
  await removeReviewer(scope(req), reviewerId(req));
  res.status(204).end();
});
