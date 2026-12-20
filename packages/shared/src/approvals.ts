import { z } from "zod";
import { approvalLinkEmailOptionsSchema, type ApprovalLinkEmailStatus } from "./notifications.js";
import type { IssueCloseReason, IssuePriority, IssueStatus } from "./issues.js";
import type {
  AnyFrozenApprovalSnapshot, ApprovalLinkEntry, ApprovalProgress, ApproverSummary, OnBehalfMethod,
  PublicCurrentApprovalV2Response, ReadinessChecklist,
} from "./release-signoff.js";
import type { VerificationResult } from "./verification.js";

export const approvalRequestStatusSchema = z.enum([
  "OPEN", "APPROVED", "CHANGES_REQUESTED", "WITHDRAWN", "SUPERSEDED",
]);
export const approvalDecisionResultSchema = z.enum(["APPROVED", "CHANGES_REQUESTED"]);
export const readinessGroupSchema = z.enum([
  "VERIFIED_ON_DEPLOYMENT", "NEEDS_REVERIFICATION", "AWAITING_VERIFICATION",
  "UNRESOLVED", "CLOSED_WITHOUT_RESOLUTION",
]);
export const readinessGroups = readinessGroupSchema.options;
export type ApprovalRequestStatus = z.infer<typeof approvalRequestStatusSchema>;
export type ApprovalDecisionResult = z.infer<typeof approvalDecisionResultSchema>;
export type ReadinessGroup = z.infer<typeof readinessGroupSchema>;

export const approvalClientStates = {
  VERIFIED_ON_DEPLOYMENT: "VERIFIED",
  NEEDS_REVERIFICATION: "NEEDS_RETEST",
  AWAITING_VERIFICATION: "WAITING_FOR_RETEST",
  UNRESOLVED: "OPEN",
  CLOSED_WITHOUT_RESOLUTION: "CLOSED",
} as const satisfies Record<ReadinessGroup, string>;

const uuid = z.uuid().transform((value) => value.toLowerCase());
const noNullCharacter = (value: string) => !value.includes("\0");
const note = z.string().trim().max(5000).refine(noNullCharacter).nullish().transform((value) => value || null);
const name = z.string().trim().min(1).max(160).refine(noNullCharacter);
const email = z.string().trim().toLowerCase().max(320).pipe(z.email());
const clientMutationId = z.string().trim().min(1).max(128).refine(noNullCharacter);

export const keyedReplaceApprovalLinkSchema = approvalLinkEmailOptionsSchema.unwrap().extend({ clientMutationId });
export const replaceApprovalLinkSchema = keyedReplaceApprovalLinkSchema.partial({ clientMutationId: true }).prefault({});
export type KeyedReplaceApprovalLinkInput = z.input<typeof keyedReplaceApprovalLinkSchema>;

export const readinessQuerySchema = z.strictObject({ deploymentId: uuid });
export const createApprovalRequestSchema = z.strictObject({
  environmentId: uuid,
  deploymentId: uuid,
  message: note,
  blockersAcknowledged: z.boolean().default(false),
  blockerNote: note,
  hiddenIssueIds: z.array(uuid).default([]).transform((ids) => [...new Set(ids)].sort()),
  approverName: name,
  approverEmail: email,
  clientMutationId,
  supersedeRequestId: uuid.nullish().transform((value) => value ?? null),
  ...approvalLinkEmailOptionsSchema.unwrap().shape,
});
export const listApprovalRequestsQuerySchema = z.strictObject({
  environmentId: uuid.optional(),
  status: approvalRequestStatusSchema.optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100))
    .optional().transform((value) => value ?? 25),
  cursor: z.string().min(1).max(128).optional(),
});
export const emptyApprovalMutationSchema = z.strictObject({}).optional();
export const publicApprovalDecisionSchema = z.strictObject({
  decision: approvalDecisionResultSchema,
  note,
  confirmedName: name,
  confirmedEmail: email,
  clientMutationId,
}).refine((input) => input.decision !== "CHANGES_REQUESTED" || input.note !== null, {
  path: ["note"],
  message: "A note is required when requesting changes",
});
export type CreateApprovalRequestInput = z.input<typeof createApprovalRequestSchema>;
export type ListApprovalRequestsQuery = z.input<typeof listApprovalRequestsQuerySchema>;
export type PublicApprovalDecisionInput = z.input<typeof publicApprovalDecisionSchema>;

export const frozenApprovalSnapshotSchema = z.strictObject({
  version: z.literal(1),
  projectName: z.string(),
  environmentName: z.string(),
  deployment: z.strictObject({
    label: z.string(),
    url: z.url().refine((value) => approvalDestinationUrl(value) === value).nullable(),
    recordedAt: z.iso.datetime(),
  }),
  message: z.string().nullable(),
  issues: z.array(z.strictObject({
    number: z.number().int().positive(),
    title: z.string(),
    state: z.enum(["VERIFIED", "NEEDS_RETEST", "WAITING_FOR_RETEST", "OPEN", "CLOSED"]),
  })),
  hasBlockers: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type FrozenApprovalSnapshot = z.infer<typeof frozenApprovalSnapshotSchema>;

export function approvalDestinationUrl(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  url.search = "";
  url.hash = "";
  return url.href;
}

export interface ReadinessEnvironment {
  id: string;
  name: string;
  slug: string;
  url: string;
}

export interface ReadinessDeployment {
  id: string;
  environmentId: string;
  label: string;
  url: string | null;
  createdAt: string;
}

export interface ReadinessIssueReference {
  id: string;
  number: number;
  environmentId: string | null;
}

export interface ReadinessIssue extends ReadinessIssueReference {
  title: string;
  status: IssueStatus;
  priority: IssuePriority;
  closeReason: IssueCloseReason | null;
  group: ReadinessGroup;
  blocking: boolean;
  latestAttempt: {
    id: string;
    attemptNumber: number;
    deploymentId: string;
    withdrawnAt: string | null;
    verification: { id: string; result: VerificationResult; deploymentId: string } | null;
  } | null;
}

interface ReadinessBase {
  environment: ReadinessEnvironment;
  deployment: ReadinessDeployment;
  latestDeployment: ReadinessDeployment;
  hasNewerDeployment: boolean;
  groups: Record<ReadinessGroup, ReadinessIssue[]>;
  counts: Record<ReadinessGroup, number>;
  unscopedIssues: ReadinessIssue[];
  totalBlockingIssues: number;
  blockingIssues: ReadinessIssueReference[];
  calculatedAt: string;
}

export type ReadinessResponse = ReadinessBase & (
  | { checklist?: never; totalBlockers?: never }
  | { checklist: ReadinessChecklist; totalBlockers: number }
);

export interface ApprovalDecisionSummary {
  decision: ApprovalDecisionResult;
  createdAt: string;
}

export interface PublicApprovalReceipt extends ApprovalDecisionSummary {
  note: string | null;
  confirmedName: string;
  source?: "TEAM_ON_BEHALF";
  recordedByName?: string;
  method?: OnBehalfMethod;
}

export interface TeamApprovalDecision extends PublicApprovalReceipt {
  id: string;
  approvalRequestId: string;
  confirmedEmail: string;
  clientMutationId: string;
  recordedById?: string | null;
  evidenceNote?: string;
  evidenceIds?: string[];
}

export interface ApprovalRequestSummary {
  id: string;
  projectId: string;
  status: ApprovalRequestStatus;
  environment: ReadinessEnvironment;
  deployment: ReadinessDeployment;
  approverName: string;
  approverEmail: string;
  approvers?: ApproverSummary[];
  approvalProgress?: ApprovalProgress;
  expiresAt: string;
  createdAt: string;
  decision: ApprovalDecisionSummary | null;
}

export interface ApprovalRequestDetail extends ApprovalRequestSummary {
  message: string | null;
  blockersAcknowledged: boolean;
  blockerNote: string | null;
  hiddenIssueIds: string[];
  snapshot: AnyFrozenApprovalSnapshot;
  createdById: string | null;
  withdrawnAt: string | null;
  withdrawnById: string | null;
  supersededAt: string | null;
  supersededByRequestId: string | null;
  supersededById: string | null;
  linkRotations: { id: string; approverId?: string; rotatedById: string | null; createdAt: string; expiresAt: string }[];
  decision: TeamApprovalDecision | null;
}

export interface ApprovalRequestListResponse {
  requests: ApprovalRequestSummary[];
  nextCursor: string | null;
}

export interface ApprovalRequestDetailResponse {
  request: ApprovalRequestDetail;
  comparison: {
    changedIssues: { before: ReadinessIssue; current: ReadinessIssue }[];
    newIssues: ReadinessIssue[];
    removedIssues: ReadinessIssue[];
    latestDeployment: ReadinessDeployment;
    hasNewerDeployment: boolean;
    checklistChanged?: boolean;
  };
}

export interface ApprovalLinkResponse {
  replayed?: boolean;
  request: ApprovalRequestDetail;
  link: string | null;
  linkEmail: ApprovalLinkEmailStatus | null;
}

export interface CreateApprovalResponse extends ApprovalLinkResponse {
  links: ApprovalLinkEntry[];
}

export interface WithdrawApprovalResponse {
  request: ApprovalRequestDetail;
}

export interface ApprovalCountResponse {
  awaitingApprovalCount: number;
}

export type PublicCurrentApprovalResponse =
  | PublicCurrentApprovalV2Response
  | { status: "WITHDRAWN" | "SUPERSEDED" }
  | { status: "OPEN"; expiresAt: string; snapshot: AnyFrozenApprovalSnapshot; decision: null }
  | { status: ApprovalDecisionResult; expiresAt: string; snapshot: AnyFrozenApprovalSnapshot; decision: PublicApprovalReceipt };

export interface PublicApprovalDecisionResponse {
  status: "OPEN" | ApprovalDecisionResult;
  decision: PublicApprovalReceipt;
}
