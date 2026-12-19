import { z } from "zod";
import {
  createApprovalRequestSchema,
  frozenApprovalSnapshotSchema,
  type ApprovalDecisionResult,
  type ApprovalRequestStatus,
  type FrozenApprovalSnapshot,
  type PublicApprovalReceipt,
} from "./approvals.js";
import type { ApprovalLinkEmailStatus } from "./notifications.js";

/** docs/contracts/release-signoff-v1.md */

const noNullCharacter = (value: string) => !value.includes("\0");
const text = (max: number) => z.string().trim().min(1).max(max).refine(noNullCharacter);
const optionalText = (max: number) =>
  z.string().trim().max(max).refine(noNullCharacter).nullish().transform((value) => value || null);
const uuid = z.uuid().transform((value) => value.toLowerCase());
const email = z.string().trim().toLowerCase().max(320).pipe(z.email());
const clientMutationId = z.string().trim().min(1).max(128).refine(noNullCharacter);

export const MAX_CHECKLIST_ITEMS = 50;
export const MAX_APPROVERS = 5;

// Checklist ------------------------------------------------------------------

export const createChecklistItemSchema = z.strictObject({
  title: text(200),
  description: optionalText(1000),
  required: z.boolean().default(true),
  visibleToClient: z.boolean().default(true),
});
export const updateChecklistItemSchema = z.strictObject({
  title: text(200).optional(),
  description: optionalText(1000).optional(),
  required: z.boolean().optional(),
  visibleToClient: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, "Change at least one field");
export const orderChecklistSchema = z.strictObject({
  itemIds: z.array(uuid).min(1).max(MAX_CHECKLIST_ITEMS)
    .refine((ids) => new Set(ids).size === ids.length, "Each item appears once"),
});
export const setChecklistCheckSchema = z.strictObject({
  checked: z.boolean(),
  note: optionalText(1000),
});
export const copyChecklistSchema = z.strictObject({ fromDeploymentId: uuid });

export type CreateChecklistItemInput = z.input<typeof createChecklistItemSchema>;
export type UpdateChecklistItemInput = z.input<typeof updateChecklistItemSchema>;
export type SetChecklistCheckInput = z.input<typeof setChecklistCheckSchema>;

export interface ChecklistItem {
  id: string;
  title: string;
  description: string | null;
  required: boolean;
  visibleToClient: boolean;
  position: number;
  archivedAt: string | null;
}

export interface ChecklistCheck {
  id: string;
  checkedBy: { id: string; name: string | null } | null;
  checkedAt: string;
  note: string | null;
  copiedFrom: { id: string; label: string } | null;
}

export interface ChecklistEntry {
  item: ChecklistItem;
  check: ChecklistCheck | null;
}

export interface DeploymentChecklistResponse {
  deploymentId: string;
  entries: ChecklistEntry[];
}

/** Added to readiness. `totalBlockers` = blocking issues + missing required items. */
export interface ReadinessChecklist {
  entries: { item: Pick<ChecklistItem, "id" | "title" | "required" | "visibleToClient">; checked: boolean }[];
  total: number;
  checked: number;
  missingRequired: number;
}

// Frozen client copy, version 2 ---------------------------------------------------

export const frozenApprovalSnapshotV2Schema = frozenApprovalSnapshotSchema.extend({
  version: z.literal(2),
  checklist: z.array(z.strictObject({ title: z.string(), done: z.boolean() })),
});
export type FrozenApprovalSnapshotV2 = z.infer<typeof frozenApprovalSnapshotV2Schema>;

/** Old requests keep version 1; readers accept both. */
export const anyFrozenApprovalSnapshotSchema = z.discriminatedUnion("version", [
  frozenApprovalSnapshotSchema,
  frozenApprovalSnapshotV2Schema,
]);
export type AnyFrozenApprovalSnapshot = FrozenApprovalSnapshot | FrozenApprovalSnapshotV2;

// Approvers --------------------------------------------------------------------

export const approverInputSchema = z.strictObject({ name: text(160), email });
export const approversSchema = z.array(approverInputSchema).min(1).max(MAX_APPROVERS)
  .refine((list) => new Set(list.map((approver) => approver.email)).size === list.length, {
    message: "Each approver needs a different email address",
  });
export type ApproverInput = z.input<typeof approverInputSchema>;

export const createMultipleApproverRequestSchema = createApprovalRequestSchema
  .omit({ approverName: true, approverEmail: true }).extend({ approvers: approversSchema });
export type CreateMultipleApproverRequestInput = z.input<typeof createMultipleApproverRequestSchema>;

export const decisionSourceSchema = z.enum(["APPROVER_LINK", "TEAM_ON_BEHALF"]);
export const onBehalfMethodSchema = z.enum(["EMAIL", "CALL", "MEETING", "OTHER"]);
export type DecisionSource = z.infer<typeof decisionSourceSchema>;
export type OnBehalfMethod = z.infer<typeof onBehalfMethodSchema>;

export const onBehalfMethodLabels = {
  EMAIL: "Email",
  CALL: "Phone or video call",
  MEETING: "Meeting",
  OTHER: "Other",
} as const satisfies Record<OnBehalfMethod, string>;

export interface ApproverSummary {
  id: string;
  position: number;
  name: string;
  email: string;
  expiresAt: string;
  decision: { decision: ApprovalDecisionResult; createdAt: string } | null;
  decisionSource: DecisionSource | null;
  recordedByName?: string;
  method?: OnBehalfMethod;
  recordedById?: string | null;
  evidenceNote?: string;
  evidenceIds?: string[];
}

export interface ApprovalProgress {
  approved: number;
  total: number;
}

export interface ApprovalLinkEntry {
  approverId: string;
  link: string;
  linkEmail: ApprovalLinkEmailStatus | null;
}

/** What one approver sees of the others: no emails, notes or times. */
export interface PublicApproverProgress {
  name: string;
  isYou: boolean;
  decision: ApprovalDecisionResult | null;
  onBehalf: boolean;
}

export type PublicCurrentApprovalV2Response =
  | { status: "WITHDRAWN" | "SUPERSEDED" }
  | {
      status: ApprovalRequestStatus;
      expiresAt: string;
      snapshot: AnyFrozenApprovalSnapshot;
      decision: PublicApprovalReceipt | null;
      approvers: PublicApproverProgress[];
    };

// Decision recorded on the client's behalf ---------------------------------------

export const onBehalfDecisionSchema = z.strictObject({
  decision: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
  method: z.string().transform((value) => value.toUpperCase()).pipe(onBehalfMethodSchema),
  evidenceNote: text(2000),
  note: optionalText(5000),
  evidenceIds: z.array(uuid).max(5).default([])
    .refine((ids) => new Set(ids).size === ids.length, "Each file appears once")
    .transform((ids) => [...ids].sort()),
  clientMutationId,
}).refine((input) => input.decision !== "CHANGES_REQUESTED" || input.note !== null, {
  path: ["note"],
  message: "A note for the client is required when recording requested changes",
});
export type OnBehalfDecisionInput = z.input<typeof onBehalfDecisionSchema>;

export interface OnBehalfDecisionResponse {
  approverId: string;
  status: ApprovalRequestStatus;
  approverEmail: ApprovalLinkEmailStatus;
}
