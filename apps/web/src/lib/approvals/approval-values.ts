import {
  approvalClientStates,
  approvalDestinationUrl,
  createApprovalRequestSchema,
  createMultipleApproverRequestSchema,
  MAX_APPROVERS,
  type CreateMultipleApproverRequestInput,
  readinessGroups,
  type AnyFrozenApprovalSnapshot,
  type ApprovalLinkEmailStatus,
  type ApprovalRequestStatus,
  type CreateApprovalRequestInput,
  type FrozenApprovalSnapshot,
  type ReadinessGroup,
} from "@pinforth/shared";
import type { ApprovalField, ApprovalFieldErrors, ReadinessIssue, ReadinessResponse } from "./api";

/** The pure rules behind release readiness and asking a client to approve. */

/** What to say about the optional link email; null when none was asked for. */
export function linkEmailNotice(
  status: ApprovalLinkEmailStatus | null,
  approverEmail: string,
): { ok: boolean; text: string } | null {
  if (status === "SENT") return { ok: true, text: `Emailed to ${approverEmail}. You can also copy it below.` };
  if (status === "FAILED") return { ok: false, text: "We couldn’t send the email. Copy the link below and send it yourself." };
  if (status === "RATE_LIMITED") {
    return { ok: false, text: "The email limit for this request or workspace was reached, so no email was sent. Copy the link below instead." };
  }
  return null;
}

export const READINESS_GROUP_LABELS: Record<ReadinessGroup, { title: string; hint: string }> = {
  VERIFIED_ON_DEPLOYMENT: { title: "Verified on this version", hint: "Passed a retest on this exact deployment." },
  NEEDS_REVERIFICATION: {
    title: "Retest required on this version",
    hint: "A passing test on another deployment does not verify this version.",
  },
  AWAITING_VERIFICATION: { title: "Fix submitted; retest required", hint: "The fix is ready for a retest. Testing has not started yet." },
  UNRESOLVED: { title: "Not fixed yet", hint: "New or in progress." },
  CLOSED_WITHOUT_RESOLUTION: { title: "Closed without a fix", hint: "Won’t fix, duplicate, not a bug or other." },
};

export type ClientState = FrozenApprovalSnapshot["issues"][number]["state"];

/** What the client reads for each state: plain words, no QA vocabulary. */
export const CLIENT_STATE_LABELS: Record<ClientState, string> = {
  VERIFIED: "Fixed and checked",
  NEEDS_RETEST: "Retest needed on this version",
  WAITING_FOR_RETEST: "Fix submitted; retest needed",
  OPEN: "Still being worked on",
  CLOSED: "Not changing",
};

export const CLIENT_STATE_TONES: Record<ClientState, string> = {
  VERIFIED: "border-status-qa-verified/40 bg-status-qa-verified/10 text-status-qa-verified-foreground",
  NEEDS_RETEST: "border-status-qa-pending/40 bg-status-qa-pending-bg text-status-qa-pending-foreground",
  WAITING_FOR_RETEST: "border-status-qa-pending/40 bg-status-qa-pending-bg text-status-qa-pending-foreground",
  OPEN: "border-status-in-progress/40 bg-status-in-progress/10 text-status-in-progress-foreground",
  CLOSED: "border-border bg-surface-muted text-muted-foreground",
};

export const REQUEST_STATUS_LABELS: Record<ApprovalRequestStatus, string> = {
  OPEN: "Waiting for the client",
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  WITHDRAWN: "Withdrawn",
  SUPERSEDED: "Replaced",
};

export const REQUEST_STATUS_TONES: Record<ApprovalRequestStatus, string> = {
  OPEN: "border-status-qa-pending/40 bg-status-qa-pending-bg text-status-qa-pending-foreground",
  APPROVED: "border-status-qa-verified/40 bg-status-qa-verified/10 text-status-qa-verified-foreground",
  CHANGES_REQUESTED: "border-status-blocked/40 bg-status-blocked/10 text-status-blocked-foreground",
  WITHDRAWN: "border-border bg-surface-muted text-muted-foreground",
  SUPERSEDED: "border-border bg-surface-muted text-muted-foreground",
};

/** Issues the request covers: those on the environment, in the API's group order. */
export function scopedIssues(readiness: ReadinessResponse): ReadinessIssue[] {
  return readinessGroups.flatMap((group) => readiness.groups[group]);
}

/**
 * The provisional client copy, built the way the API freezes it (contract
 * "Frontend handover"). The returned `request.snapshot` is the real one.
 */
export function previewSnapshot(
  readiness: ReadinessResponse,
  projectName: string,
  message: string,
  hidden: ReadonlySet<string>,
): AnyFrozenApprovalSnapshot {
  const { environment, deployment } = readiness;
  const common: Omit<FrozenApprovalSnapshot, "version"> = {
    projectName,
    environmentName: environment.name,
    deployment: {
      label: deployment.label,
      url: approvalDestinationUrl(deployment.url ?? environment.url),
      recordedAt: deployment.createdAt,
    },
    message: message.trim() || null,
    issues: readinessGroups.flatMap((group) =>
      readiness.groups[group]
        .filter((issue) => !hidden.has(issue.id))
        .map(({ number, title }) => ({ number, title, state: approvalClientStates[group] })),
    ),
    hasBlockers: (readiness.totalBlockers ?? readiness.totalBlockingIssues) > 0,
    createdAt: readiness.calculatedAt,
  };
  if (!readiness.checklist) return { ...common, version: 1 };
  return {
    ...common,
    version: 2,
    checklist: readiness.checklist.entries
      .filter(({ item }) => item.visibleToClient)
      .map(({ item, checked }) => ({ title: item.title, done: checked })),
  };
}

export interface RequestValues {
  message: string;
  acknowledged: boolean;
  blockerNote: string;
  hiddenIssueIds: ReadonlySet<string>;
  approverName: string;
  approverEmail: string;
  /** Email the one-time link to the approver as well as showing it once. */
  emailLink: boolean;
  /** Approvers after the first; empty keeps the original single-approver request. */
  moreApprovers: { name: string; email: string }[];
}

export const EMPTY_REQUEST_VALUES: RequestValues = {
  message: "",
  acknowledged: false,
  blockerNote: "",
  hiddenIssueIds: new Set(),
  approverName: "",
  approverEmail: "",
  emailLink: false,
  moreApprovers: [],
};

export type RequestErrors = ApprovalFieldErrors & { acknowledged?: string; moreApprovers?: string };
export type RequestInput = CreateApprovalRequestInput | CreateMultipleApproverRequestInput;

/** Checks the form and builds what is sent; blockers need a tick and an internal note. */
export function prepareRequest(
  values: RequestValues,
  target: { environmentId: string; deploymentId: string; blocking: number; supersedeRequestId: string | null },
  clientMutationId: string,
): { input: RequestInput } | { errors: RequestErrors } {
  const errors: RequestErrors = {};
  const hasBlockers = target.blocking > 0;
  if (hasBlockers && !values.acknowledged) errors.acknowledged = "Confirm you want to send it with blockers open.";
  if (hasBlockers && !values.blockerNote.trim()) errors.blockerNote = "Say why it can go to the client with blockers open.";

  const input: CreateApprovalRequestInput = {
    environmentId: target.environmentId,
    deploymentId: target.deploymentId,
    message: values.message,
    blockersAcknowledged: hasBlockers && values.acknowledged,
    blockerNote: hasBlockers ? values.blockerNote : null,
    hiddenIssueIds: [...values.hiddenIssueIds].sort(),
    approverName: values.approverName,
    approverEmail: values.approverEmail,
    clientMutationId,
    supersedeRequestId: target.supersedeRequestId,
    emailLink: values.emailLink,
  };

  const parsed = createApprovalRequestSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "") as ApprovalField;
      if (field === "approverName") errors.approverName ??= "Enter the approver’s name (up to 160 characters).";
      else if (field === "approverEmail") errors.approverEmail ??= "Enter a valid email address.";
      else if (field === "message" || field === "blockerNote") errors[field] ??= "Keep it under 5,000 characters.";
    }
  }
  if (Object.keys(errors).length > 0) return { errors };
  if (values.moreApprovers.length === 0) return { input };

  // Several approvers use the `approvers` list instead of the single-approver fields.
  const { approverName, approverEmail, ...shared } = input;
  const approvers = [{ name: approverName, email: approverEmail }, ...values.moreApprovers];
  const multiple: CreateMultipleApproverRequestInput = { ...shared, approvers };
  const emails = approvers.map(({ email }) => email.trim().toLowerCase());
  if (approvers.length > MAX_APPROVERS) return { errors: { moreApprovers: `Up to ${MAX_APPROVERS} approvers.` } };
  if (new Set(emails).size !== emails.length) return { errors: { moreApprovers: "Each approver needs a different email address." } };
  if (!createMultipleApproverRequestSchema.safeParse(multiple).success) {
    return { errors: { moreApprovers: "Enter a name and a valid email address for every approver." } };
  }
  return { input: multiple };
}

/** Same request and same id: what was sent stays what is resent. */
export function sameRequest(a: RequestInput, b: RequestInput): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const isExpired = (expiresAt: string, now = Date.now()) => Date.parse(expiresAt) <= now;

export const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export const UNCONFIRMED_REQUEST_MESSAGE =
  "We couldn’t confirm the request was created. Send it again: it won’t be created twice.";
export const UNCONFIRMED_LINK_MESSAGE =
  "We couldn’t confirm a new link was made. If it was, the previous link no longer works. Make a new link to get one you can share.";
export const ACTOR_CHANGED_MESSAGE =
  "The signed-in account changed. Sign in with the original account, then check your session before sending again.";
