import { z } from "zod";

export const notificationKindSchema = z.enum(["APPROVAL_DECIDED", "GUEST_FEEDBACK", "GUEST_REPLY"]);
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export const notificationKinds = notificationKindSchema.options;

export const notificationKindLabels = {
  APPROVAL_DECIDED: "A client approves a release or requests changes",
  GUEST_FEEDBACK: "A client sends new feedback",
  GUEST_REPLY: "A client replies to an issue",
} as const satisfies Record<NotificationKind, string>;

export type NotificationSettings = Record<NotificationKind, boolean>;

export const updateNotificationSettingsSchema = z
  .strictObject({
    APPROVAL_DECIDED: z.boolean().optional(),
    GUEST_FEEDBACK: z.boolean().optional(),
    GUEST_REPLY: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "Change at least one setting");

export type UpdateNotificationSettingsInput = z.input<typeof updateNotificationSettingsSchema>;

export interface NotificationSettingsResponse {
  settings: NotificationSettings;
}

export const notificationSettingsResponseSchema = z.strictObject({
  settings: z.record(notificationKindSchema, z.boolean()),
}) satisfies z.ZodType<NotificationSettingsResponse>;

export const approvalLinkEmailOptionsSchema = z.strictObject({
  emailLink: z.boolean().default(false),
}).prefault({});

// Outcome of the optional approval-link email; null when not requested or on replay.
export const approvalLinkEmailStatusSchema = z.enum(["SENT", "FAILED", "RATE_LIMITED"]);
export type ApprovalLinkEmailStatus = z.infer<typeof approvalLinkEmailStatusSchema>;
