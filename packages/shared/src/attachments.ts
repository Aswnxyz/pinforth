import { z } from "zod";

export const ATTACHMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_VIDEO_MAX_BYTES = 50 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 10;
export const WIDGET_ATTACHMENT_MAX_COUNT = 3;
export const ATTACHMENT_PENDING_TTL_SECONDS = 86400;
export const ATTACHMENT_LINK_TTL_SECONDS = 300;
export const attachmentContentTypeSchema = z.enum([
  "image/jpeg", "image/png", "image/webp", "application/pdf", "video/mp4", "video/webm",
]);
export const attachmentIdsSchema = z.array(z.string().uuid().transform(id => id.toLowerCase())).max(10)
  .refine(ids => new Set(ids).size === ids.length, "Attachment IDs must be unique");
export const uploadFieldsSchema = z.object({
  clientUploadId: z.string().trim().min(1).max(128),
  purpose: z.enum(["ISSUE", "VERIFICATION", "APPROVAL_EVIDENCE"]),
  issueNumber: z.coerce.number().int().positive().optional(),
  approvalRequestId: z.uuid().transform(id => id.toLowerCase()).optional(),
}).strict().refine(v => v.purpose !== "VERIFICATION" || v.issueNumber !== undefined, {
  message: "Verification uploads require issueNumber", path: ["issueNumber"],
}).refine(v => (v.purpose === "APPROVAL_EVIDENCE") === (v.approvalRequestId !== undefined), {
  message: "Only approval evidence requires approvalRequestId", path: ["approvalRequestId"],
}).refine(v => v.purpose !== "APPROVAL_EVIDENCE" || v.issueNumber === undefined, {
  message: "Approval evidence is scoped to a request", path: ["issueNumber"],
});
export const attachmentSchema = z.object({
  id: z.string().uuid(), projectId: z.string().uuid(),
  issueId: z.string().uuid().nullable(), verificationId: z.string().uuid().nullable(),
  approvalRequestId: z.uuid().optional(),
  contentType: attachmentContentTypeSchema, size: z.number().int().positive(),
  originalFilename: z.string(), width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(), hasThumbnail: z.boolean(),
  clientUploadId: z.string(), createdAt: z.string().datetime(), expiresAt: z.string().datetime().nullable(),
});
export const attachmentDetailsSchema = attachmentSchema.extend({
  fileUrl: z.string(), thumbnailUrl: z.string().nullable(), linksExpireAt: z.string().datetime(),
});
export type Attachment = z.infer<typeof attachmentSchema>;
export type AttachmentDetails = z.infer<typeof attachmentDetailsSchema>;
export type UploadFields = z.infer<typeof uploadFieldsSchema>;
