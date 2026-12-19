import {
  approvalLinkEmailStatusSchema,
  approvalRequestStatusSchema,
  anyFrozenApprovalSnapshotSchema,
  MAX_CHECKLIST_ITEMS,
  MAX_APPROVERS,
  decisionSourceSchema,
  readinessGroups,
  type ApprovalCountResponse,
  type ApprovalLinkResponse,
  type KeyedReplaceApprovalLinkInput,
  type ApprovalRequestDetail,
  type ApproverSummary,
  type ApprovalRequestDetailResponse,
  type ApprovalRequestListResponse,
  type ApprovalRequestSummary,
  type CreateApprovalRequestInput,
  type CreateApprovalResponse,
  type CreateMultipleApproverRequestInput,
  type OnBehalfDecisionInput,
  type OnBehalfDecisionResponse,
  type AnyFrozenApprovalSnapshot,
  type ListApprovalRequestsQuery,
  type ReadinessDeployment,
  type ReadinessChecklist,
  type ReadinessIssue,
  type ReadinessResponse,
} from "@pinforth/shared";
import { z } from "zod";
import { API_BASE_URL, apiFetch, refreshSession, type ApiResult } from "@/lib/auth/api";
import { CLOSE_REASONS, ISSUE_PRIORITIES, ISSUE_STATUSES } from "@/lib/issues/api";

/**
 * Release readiness and approval requests for the team:
 * docs/contracts/approvals-v1.md. Every write sends the signed-in user's id
 * in `X-Pinforth-Expected-Actor`, and a retry resends the original one.
 */
export type {
  ApprovalRequestDetail,
  ApprovalRequestDetailResponse,
  ApprovalRequestSummary,
  CreateApprovalRequestInput,
  ReadinessDeployment,
  ReadinessIssue,
  ReadinessResponse,
};
export type ApprovalComparison = ApprovalRequestDetailResponse["comparison"];

export const APPROVAL_FIELDS = ["message", "blockerNote", "approverName", "approverEmail", "hiddenIssueIds"] as const;
export type ApprovalField = (typeof APPROVAL_FIELDS)[number];
export type ApprovalFieldErrors = Partial<Record<ApprovalField, string>>;

export type ApprovalApiOutcome<Data> =
  | { status: "success"; data: Data; created: boolean }
  | { status: "rejected"; message: string; fields?: ApprovalFieldErrors }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string; code: string | null }
  | { status: "not-found"; message: string }
  /** APPROVAL_ALREADY_OPEN, APPROVAL_BLOCKERS_UNACKNOWLEDGED, APPROVAL_NOT_OPEN, AUTH_ACTOR_MISMATCH, … */
  | { status: "conflict"; message: string; code: string | null }
  /** The request may or may not have landed. */
  | { status: "unavailable"; message: string };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null => value === null || isString(value);
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const isOneOf = <T extends string>(options: readonly T[]) => (value: unknown): value is T =>
  isString(value) && (options as readonly string[]).includes(value);
const isListOf = <T>(guard: (value: unknown) => value is T) => (value: unknown): value is T[] =>
  Array.isArray(value) && value.every(guard);

const isStatus = isOneOf(ISSUE_STATUSES);
const isPriority = isOneOf(ISSUE_PRIORITIES);
const isCloseReason = isOneOf(CLOSE_REASONS);
const isGroup = isOneOf(readinessGroups);
const isRequestStatus = isOneOf(approvalRequestStatusSchema.options);
const isDecision = isOneOf(["APPROVED", "CHANGES_REQUESTED"] as const);

const isEnvironment = (value: unknown): value is ReadinessResponse["environment"] =>
  isRecord(value) && isString(value.id) && isString(value.name) && isString(value.slug) && isString(value.url);

export const isReadinessDeployment = (value: unknown): value is ReadinessDeployment =>
  isRecord(value) && isString(value.id) && isString(value.environmentId) && isString(value.label) &&
  isNullableString(value.url) && isString(value.createdAt);

function isLatestAttempt(value: unknown): value is ReadinessIssue["latestAttempt"] {
  if (value === null) return true;
  if (!isRecord(value) || !isString(value.id) || !isCount(value.attemptNumber) ||
    !isString(value.deploymentId) || !isNullableString(value.withdrawnAt)) return false;
  const verification = value.verification;
  return verification === null || (isRecord(verification) && isString(verification.id) &&
    (verification.result === "PASS" || verification.result === "FAIL") && isString(verification.deploymentId));
}

export const isReadinessIssue = (value: unknown): value is ReadinessIssue =>
  isRecord(value) && isString(value.id) && isCount(value.number) && isNullableString(value.environmentId) &&
  isString(value.title) && isStatus(value.status) && isPriority(value.priority) &&
  (value.closeReason === null || isCloseReason(value.closeReason)) && isGroup(value.group) &&
  typeof value.blocking === "boolean" && isLatestAttempt(value.latestAttempt);

const isIssueList = isListOf(isReadinessIssue);
const isReference = (value: unknown) =>
  isRecord(value) && isString(value.id) && isCount(value.number) && isNullableString(value.environmentId);

const checklistItemId = z.uuid();
const isChecklistEntry = (value: unknown): value is ReadinessChecklist["entries"][number] => {
  if (!isRecord(value) || !isRecord(value.item)) return false;
  const { id, title, required, visibleToClient } = value.item;
  return checklistItemId.safeParse(id).success && isString(title) &&
    title.trim().length > 0 && title.length <= 200 && !title.includes("\0") && typeof required === "boolean" &&
    typeof visibleToClient === "boolean" && typeof value.checked === "boolean";
};
const isChecklistEntryList = isListOf(isChecklistEntry);

function isReadinessChecklist(value: unknown): value is ReadinessChecklist {
  if (!isRecord(value) || !isChecklistEntryList(value.entries)) return false;
  const { entries } = value;
  return entries.length <= MAX_CHECKLIST_ITEMS && value.total === entries.length &&
    new Set(entries.map(({ item }) => item.id.toLowerCase())).size === entries.length &&
    value.checked === entries.filter((entry) => entry.checked).length &&
    value.missingRequired === entries.filter(({ item, checked }) => item.required && !checked).length;
}

function isReadiness(value: unknown): value is ReadinessResponse {
  if (!isRecord(value) || !isRecord(value.groups) || !isRecord(value.counts)) return false;
  const { groups, counts } = value;
  return isEnvironment(value.environment) && isReadinessDeployment(value.deployment) &&
    isReadinessDeployment(value.latestDeployment) && typeof value.hasNewerDeployment === "boolean" &&
    readinessGroups.every((group) => isIssueList(groups[group]) && isCount(counts[group])) &&
    isIssueList(value.unscopedIssues) && isCount(value.totalBlockingIssues) &&
    Array.isArray(value.blockingIssues) && value.blockingIssues.every(isReference) && isString(value.calculatedAt) &&
    (("checklist" in value || "totalBlockers" in value)
      ? isReadinessChecklist(value.checklist) &&
        Number.isSafeInteger(value.totalBlockers) &&
        value.totalBlockers === value.totalBlockingIssues + value.checklist.missingRequired
      : true);
}

export const isSnapshot = (value: unknown): value is AnyFrozenApprovalSnapshot =>
  anyFrozenApprovalSnapshotSchema.safeParse(value).success;

const approverId = z.uuid();
const approverEmail = z.email();
const approvalTimestamp = z.iso.datetime({ offset: true });
const isDecisionSummary = (value: unknown) => isRecord(value) &&
  isDecision(value.decision) && approvalTimestamp.safeParse(value.createdAt).success;
const isApproverEntry = (value: unknown): value is ApproverSummary =>
  isRecord(value) && approverId.safeParse(value.id).success &&
  isCount(value.position) && value.position < MAX_APPROVERS &&
  isString(value.name) && value.name.trim().length > 0 &&
  approverEmail.safeParse(value.email).success && approvalTimestamp.safeParse(value.expiresAt).success &&
  (value.decision === null || isDecisionSummary(value.decision)) &&
  (value.decisionSource === null || decisionSourceSchema.safeParse(value.decisionSource).success);
const isApproverList = isListOf(isApproverEntry);

function isSummary(value: unknown): value is ApprovalRequestSummary {
  if (!isRecord(value)) return false;
  const decision = value.decision;
  return isString(value.id) && isString(value.projectId) && isRequestStatus(value.status) &&
    isEnvironment(value.environment) && isReadinessDeployment(value.deployment) &&
    isString(value.approverName) && isString(value.approverEmail) && isString(value.expiresAt) &&
    isString(value.createdAt) &&
    (!("approvers" in value) || isApproverList(value.approvers)) &&
    (decision === null || (isRecord(decision) && isDecision(decision.decision) && isString(decision.createdAt)));
}

const isRotation = (value: unknown): value is ApprovalRequestDetail["linkRotations"][number] =>
  isRecord(value) && isString(value.id) && isNullableString(value.rotatedById) &&
  isString(value.createdAt) && isString(value.expiresAt);

function isDetail(value: unknown): value is ApprovalRequestDetail {
  if (!isRecord(value)) return false;
  const row = value;
  if (!isSummary(value)) return false;
  const decision = row.decision;
  return isNullableString(row.message) && typeof row.blockersAcknowledged === "boolean" &&
    isNullableString(row.blockerNote) && isListOf(isString)(row.hiddenIssueIds) && isSnapshot(row.snapshot) &&
    isNullableString(row.createdById) && isNullableString(row.withdrawnAt) && isNullableString(row.withdrawnById) &&
    isNullableString(row.supersededAt) && isNullableString(row.supersededByRequestId) &&
    isNullableString(row.supersededById) && isListOf(isRotation)(row.linkRotations) &&
    (decision === null || (isRecord(decision) && isString(decision.id) &&
      isString(decision.approvalRequestId) && isDecision(decision.decision) && isNullableString(decision.note) &&
      isString(decision.confirmedName) && isString(decision.confirmedEmail) &&
      isString(decision.createdAt) && isString(decision.clientMutationId)));
}

const isComparison = (value: unknown): value is ApprovalComparison =>
  isRecord(value) && Array.isArray(value.changedIssues) &&
  value.changedIssues.every((row) => isRecord(row) && isReadinessIssue(row.before) && isReadinessIssue(row.current)) &&
  isIssueList(value.newIssues) && isIssueList(value.removedIssues) &&
  isReadinessDeployment(value.latestDeployment) && typeof value.hasNewerDeployment === "boolean" &&
  (!("checklistChanged" in value) || typeof value.checklistChanged === "boolean");

const isDetailResponse = (value: unknown): value is ApprovalRequestDetailResponse =>
  isRecord(value) && isDetail(value.request) && isComparison(value.comparison);
// APIs before link emails omitted linkEmail; it reads as "not requested".
const isLinkEmail = (value: unknown) =>
  value === undefined || value === null || approvalLinkEmailStatusSchema.safeParse(value).success;
const isLinkResponse = (value: unknown): value is ApprovalLinkResponse =>
  isRecord(value) && isDetail(value.request) && isNullableString(value.link) && isLinkEmail(value.linkEmail) &&
  (value.replayed === undefined || (typeof value.replayed === "boolean" && (!value.replayed || value.link === null)));
const withLinkEmail = <T extends ApprovalLinkResponse>(outcome: ApprovalApiOutcome<T>): ApprovalApiOutcome<T> =>
  outcome.status === "success" ? { ...outcome, data: { ...outcome.data, linkEmail: outcome.data.linkEmail ?? null } } : outcome;
const isLinkEntry = (value: unknown): value is CreateApprovalResponse["links"][number] =>
  isRecord(value) && approverId.safeParse(value.approverId).success && isString(value.link) && isLinkEmail(value.linkEmail);
// APIs before multiple approvers sent no `links`; the single link stands in for it.
const isCreateResponse = (value: unknown): value is CreateApprovalResponse =>
  isLinkResponse(value) && isRecord(value) && (value.links === undefined || isListOf(isLinkEntry)(value.links));
const withLinks = (outcome: ApprovalApiOutcome<CreateApprovalResponse>): ApprovalApiOutcome<CreateApprovalResponse> => {
  if (outcome.status !== "success" || outcome.data.links) return outcome;
  const { request, link, linkEmail } = outcome.data;
  const first = request.approvers?.[0];
  return { ...outcome, data: { ...outcome.data, links: link && first ? [{ approverId: first.id, link, linkEmail: linkEmail ?? null }] : [] } };
};
const isOnBehalfResponse = (value: unknown): value is OnBehalfDecisionResponse =>
  isRecord(value) && approverId.safeParse(value.approverId).success && isRequestStatus(value.status) &&
  approvalLinkEmailStatusSchema.safeParse(value.approverEmail).success;
const isRequestOnly = (value: unknown): value is { request: ApprovalRequestDetail } =>
  isRecord(value) && isDetail(value.request);
const isListResponse = (value: unknown): value is ApprovalRequestListResponse =>
  isRecord(value) && isListOf(isSummary)(value.requests) && isNullableString(value.nextCursor);
const isCountResponse = (value: unknown): value is ApprovalCountResponse =>
  isRecord(value) && isCount(value.awaitingApprovalCount);

function fieldErrorsFrom(details: unknown): ApprovalFieldErrors | undefined {
  if (!Array.isArray(details)) return undefined;
  const fields: ApprovalFieldErrors = {};
  for (const detail of details) {
    if (!isRecord(detail) || !isString(detail.path) || !isString(detail.message)) continue;
    const field = detail.path.split(".")[0];
    if ((APPROVAL_FIELDS as readonly string[]).includes(field)) fields[field as ApprovalField] ??= detail.message;
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

function mapOutcome<Data>(res: ApiResult<unknown>, isData: (value: unknown) => value is Data): ApprovalApiOutcome<Data> {
  if (res.ok) {
    return isData(res.data)
      ? { status: "success", data: res.data, created: res.status === 201 }
      : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message: res.message, code: res.code ?? null };
  if (res.status === 404) return { status: "not-found", message: res.message };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code ?? null };
  if (res.status === 0 || res.status >= 500) return { status: "unavailable", message: res.message };
  const fields = fieldErrorsFrom(res.details);
  return { status: "rejected", message: res.message, ...(fields ? { fields } : {}) };
}

const projectPath = (orgId: string, projectSlug: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectSlug)}`;
const requestsPath = (orgId: string, projectSlug: string) => `${projectPath(orgId, projectSlug)}/approval-requests`;
const actorHeader = (expectedActorId: string) => ({ "X-Pinforth-Expected-Actor": expectedActorId });

export async function getReadiness(orgId: string, projectSlug: string, environmentId: string, deploymentId: string) {
  const query = new URLSearchParams({ deploymentId });
  const res = await apiFetch(
    `${projectPath(orgId, projectSlug)}/environments/${encodeURIComponent(environmentId)}/readiness?${query}`,
    { method: "GET" },
  );
  return mapOutcome(res, isReadiness);
}

export async function listApprovalRequests(orgId: string, projectSlug: string, query: ListApprovalRequestsQuery) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, String(value));
  const res = await apiFetch(`${requestsPath(orgId, projectSlug)}?${params}`, { method: "GET" });
  return mapOutcome(res, isListResponse);
}

export async function getApprovalRequest(orgId: string, projectSlug: string, requestId: string) {
  const res = await apiFetch(`${requestsPath(orgId, projectSlug)}/${encodeURIComponent(requestId)}`, { method: "GET" });
  return mapOutcome(res, isDetailResponse);
}

/**
 * 201 with one-time links (one per approver); 200 with no links when the same
 * mutation id already landed. A single approver may use the original shape.
 */
export async function createApprovalRequest(
  orgId: string,
  projectSlug: string,
  input: CreateApprovalRequestInput | CreateMultipleApproverRequestInput,
  expectedActorId: string,
) {
  const res = await apiFetch(requestsPath(orgId, projectSlug), {
    method: "POST",
    headers: actorHeader(expectedActorId),
    body: JSON.stringify(input),
  });
  return withLinks(withLinkEmail(mapOutcome(res, isCreateResponse)));
}

/**
 * Records an approver's decision for them (release-signoff-v1 §5). Owners and
 * admins only; a retry with the same id returns the first answer.
 */
export async function recordDecisionOnBehalf(
  orgId: string,
  projectSlug: string,
  requestId: string,
  approver: string,
  input: OnBehalfDecisionInput,
  expectedActorId: string,
) {
  const res = await apiFetch(
    `${requestsPath(orgId, projectSlug)}/${encodeURIComponent(requestId)}/approvers/${encodeURIComponent(approver)}/decision-on-behalf`,
    { method: "POST", headers: actorHeader(expectedActorId), body: JSON.stringify(input) },
  );
  return mapOutcome(res, isOnBehalfResponse);
}

export type SignoffFile = { status: "success"; file: Blob; filename: string } | { status: "unauthorized" } | { status: "failed"; message: string };

/** The team's copy of a request's sign-off record (PDF), at any status. */
export async function downloadRequestSignoff(orgId: string, projectSlug: string, requestId: string): Promise<SignoffFile> {
  const url = `${API_BASE_URL}${requestsPath(orgId, projectSlug)}/${encodeURIComponent(requestId)}/signoff.pdf`;
  const read = () => fetch(url, { credentials: "include", cache: "no-store" });
  try {
    let res = await read();
    if (res.status === 401 && (await refreshSession()) === "refreshed") res = await read();
    if (res.ok) {
      const name = /filename="([A-Za-z0-9._-]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
      return { status: "success", file: await res.blob(), filename: name ?? "signoff.pdf" };
    }
    if (res.status === 401) return { status: "unauthorized" };
    if (res.status === 429) return { status: "failed", message: "Too many downloads in a short time. Wait a few minutes, then try again." };
    const json: unknown = await res.json().catch(() => null);
    return { status: "failed", message: isRecord(json) && isString(json.message) ? json.message : MALFORMED_MESSAGE };
  } catch {
    return { status: "failed", message: "We couldn’t reach Pinforth. Check your connection and try again." };
  }
}

/** Withdrawing twice answers with the original withdrawal, so a retry is safe. */
export async function withdrawApprovalRequest(orgId: string, projectSlug: string, requestId: string, expectedActorId: string) {
  const res = await apiFetch(`${requestsPath(orgId, projectSlug)}/${encodeURIComponent(requestId)}/withdraw`, {
    method: "POST",
    headers: actorHeader(expectedActorId),
    body: "{}",
  });
  return mapOutcome(res, isRequestOnly);
}

/** The caller owns the mutation key and reuses it for the same replacement intent. */
export async function replaceApprovalLink(
  orgId: string,
  projectSlug: string,
  requestId: string,
  expectedActorId: string,
  input: KeyedReplaceApprovalLinkInput,
  approverId?: string,
) {
  const scope = approverId ? `/approvers/${encodeURIComponent(approverId)}` : "";
  const res = await apiFetch(`${requestsPath(orgId, projectSlug)}/${encodeURIComponent(requestId)}${scope}/link`, {
    method: "POST",
    headers: actorHeader(expectedActorId),
    body: JSON.stringify(input),
  });
  if (!res.ok && ([408, 429].includes(res.status) || res.code === "APPROVAL_LINK_DELIVERY_IN_PROGRESS")) {
    return { status: "unavailable", message: res.message } as const;
  }
  const outcome = withLinkEmail(mapOutcome(res, isLinkResponse));
  if (outcome.status === "success" && !outcome.data.link && !outcome.data.replayed) {
    return { status: "unavailable", message: MALFORMED_MESSAGE } as const;
  }
  return outcome;
}

export async function getApprovalCount(orgId: string) {
  const res = await apiFetch(`/api/v1/organizations/${encodeURIComponent(orgId)}/approval-count`, { method: "GET" });
  return mapOutcome(res, isCountResponse);
}
