import { Router } from "express";
import { z } from "zod";
import { uploadFieldsSchema } from "@pinforth/shared";
import { pipeline } from "node:stream/promises";
import { getAuth, requireAuth } from "../../middleware/require-auth.js";
import { getMembership } from "../../middleware/require-org-role.js";
import { getProject } from "../../middleware/require-project.js";
import { requireExpectedActor } from "../../middleware/require-expected-actor.js";
import { requireVerifiedEmail } from "../../middleware/require-verified-email.js";
import { clientIp, limiter } from "../auth/rate-limit.js";
import { processFile, readMultipart } from "./files.js";
import { attachmentDetails, findUploadIssue, removeAttachment, resolveDelivery, uploadAttachment } from "./attachments.service.js";

export const uploadIpLimiter = limiter({ windowMs: 15 * 60 * 1000, limit: 120, keyGenerator: clientIp });
export const uploadIdentityLimiter = limiter({ windowMs: 15 * 60 * 1000, limit: 30,
  keyGenerator: req => `${req.auth?.userId ?? req.widgetSession?.guestLinkId}:${req.project?.id ?? req.widgetSession?.guestLink.reviewRound.projectId}` });
export const uploadGuestSessionLimiter = limiter({ windowMs: 15 * 60 * 1000, limit: 15,
  keyGenerator: req => req.widgetSession.id });

let activeUploads = 0;
// Bound total per-process memory in addition to the per-request byte limit.
export function uploadCapacity(handler) {
  return async (req, res, next) => {
    if (activeUploads >= 4) {
      res.set("Retry-After", "5");
      res.status(503).json({ success: false, code: "UPLOAD_BUSY", message: "Uploads are busy; retry shortly" });
      return;
    }
    activeUploads++;
    try {
      // Own the slot until the entire pipeline settles. HTTP close/finish can
      // precede completion of image processing or an in-flight storage write.
      await handler(req, res, next);
    } finally {
      activeUploads--;
    }
  };
}

const router = Router({ mergeParams: true });
router.post("/uploads", requireExpectedActor, requireVerifiedEmail, uploadIpLimiter, uploadIdentityLimiter, uploadCapacity(async (req, res) => {
  const input = await readMultipart(req);
  const fields = uploadFieldsSchema.parse(input.fields);
  const projectId = getProject(req).id;
  const intendedIssueId = fields.issueNumber ? await findUploadIssue(projectId, fields.issueNumber) : null;
  const file = await processFile(input);
  const result = await uploadAttachment({ organizationId: getMembership(req).organizationId, projectId,
    uploaderId: getAuth(req).userId, intendedIssueId,
    ...(fields.approvalRequestId ? { approvalRequestId: fields.approvalRequestId } : {}),
  }, fields, file, input.bytes);
  res.status(result.created ? 201 : 200).json({ success: true, data: { attachment: result.attachment } });
}));
router.post("/issues/:number/attachments", requireExpectedActor, requireVerifiedEmail, uploadIpLimiter, uploadIdentityLimiter, uploadCapacity(async (req, res) => {
  const number = z.coerce.number().int().positive().parse(req.params.number);
  const projectId = getProject(req).id;
  const intendedIssueId = await findUploadIssue(projectId, number);
  const input = await readMultipart(req);
  const fields = uploadFieldsSchema.parse({ ...input.fields, purpose: "ISSUE", issueNumber: number });
  // Direct uploads accept only clientUploadId; server owns purpose and target.
  z.object({ clientUploadId: z.string() }).strict().parse(input.fields);
  const file = await processFile(input);
  const result = await uploadAttachment({ organizationId: getMembership(req).organizationId, projectId,
    uploaderId: getAuth(req).userId, intendedIssueId }, fields, file, input.bytes, true);
  res.status(result.created ? 201 : 200).json({ success: true, data: { attachment: result.attachment } });
}));
router.get("/attachments/:id", async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const attachment = await attachmentDetails(getProject(req).id, id, getAuth(req).userId);
  res.set("Cache-Control", "no-store").json({ success: true, data: { attachment } });
});
router.delete("/issues/:number/attachments/:id", requireExpectedActor, async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const number = z.coerce.number().int().positive().parse(req.params.number);
  const data = await removeAttachment(getProject(req).id, number, id, getAuth(req).userId, getMembership(req).role);
  res.json({ success: true, data });
});
export default router;

export const deliveryRouter = Router();
deliveryRouter.get("/:token", async (req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const { row, body, thumbnail } = await resolveDelivery(req.params.token, async () => {
    await requireAuth(req, res, () => {});
    return getAuth(req).userId;
  });
  res.set({
    "Content-Type": thumbnail ? "image/webp" : row.contentType,
    "Content-Disposition": `attachment; filename="${thumbnail ? "thumbnail.webp" : row.originalFilename}"`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "cross-origin",
  });
  try { await pipeline(body, res); } catch (err) { next(err); }
});
