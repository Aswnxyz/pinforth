import {
  onBehalfMethodSchema,
  publicApprovalDecisionSchema,
  type AnyFrozenApprovalSnapshot,
  type ApprovalDecisionResult,
  type PublicApproverProgress,
  type PublicApprovalDecisionInput,
  type PublicApprovalReceipt,
} from "@pinforth/shared";
import { API_BASE_URL } from "@/lib/auth/api";
import { isSnapshot } from "./api";

/**
 * The client's side of an approval (docs/contracts/approvals-v1.md, "Public
 * API"). The link's token is the only credential: it goes in the
 * Authorization header, cookies are never sent and a 401 never refreshes a
 * Pinforth session.
 */

export type { PublicApprovalDecisionInput, PublicApprovalReceipt, PublicApproverProgress };

type RequestStatus = "OPEN" | ApprovalDecisionResult;

export type CurrentApproval =
  | { status: "WITHDRAWN" }
  | { status: "SUPERSEDED" }
  | {
      status: RequestStatus;
      expiresAt: string;
      snapshot: AnyFrozenApprovalSnapshot;
      decision: PublicApprovalReceipt | null;
      multipleApprovers?: boolean;
      /** Everyone asked to approve, names and decisions only; present when there is more than one. */
      approvers?: PublicApproverProgress[];
    };

type Failure =
  /** Unknown, malformed or replaced by a newer link. */
  | { status: "invalid" }
  | { status: "expired" }
  | { status: "rate-limited"; message: string }
  /** The answer is unknown; a decision may or may not have landed. */
  | { status: "unavailable"; message: string };

export type CurrentOutcome = { status: "success"; data: CurrentApproval } | Failure;

export type DecisionField = "note" | "confirmedName" | "confirmedEmail";

export type DecisionOutcome =
  | { status: "success"; decision: PublicApprovalReceipt; outcome: RequestStatus }
  | Failure
  /** Decided, withdrawn or replaced meanwhile: read it again. */
  | { status: "not-open"; message: string }
  | { status: "email-mismatch"; message: string }
  | { status: "rejected"; message: string; fields?: Partial<Record<DecisionField, string>> }
  | { status: "conflict"; message: string; code: string | null };

const NETWORK_MESSAGE = "We couldn’t reach Pinforth. Check your connection and try again.";
const MALFORMED_MESSAGE = "Pinforth sent an unexpected answer. Please try again in a moment.";

/** Reads `#token=pf_ap_…`; anything not shaped like one is treated as absent. */
export function readApprovalToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token")?.trim();
  return token && /^pf_ap_[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isDecision = (value: unknown): value is ApprovalDecisionResult =>
  value === "APPROVED" || value === "CHANGES_REQUESTED";
const isRequestStatus = (value: unknown): value is RequestStatus => value === "OPEN" || isDecision(value);

function readReceipt(value: unknown): PublicApprovalReceipt | null {
  if (!isRecord(value)) return null;
  const { decision, note, confirmedName, createdAt } = value;
  if (!isDecision(decision) || (note !== null && typeof note !== "string") ||
    typeof confirmedName !== "string" || typeof createdAt !== "string") return null;
  const receipt = { decision, note, confirmedName, createdAt };
  if (value.source === undefined) return receipt;
  // A decision the team recorded for the client must never read as the client's own click.
  const method = onBehalfMethodSchema.safeParse(value.method);
  if (value.source !== "TEAM_ON_BEHALF" || !method.success || typeof value.recordedByName !== "string") return null;
  return { ...receipt, source: "TEAM_ON_BEHALF", method: method.data, recordedByName: value.recordedByName };
}

function readApprovers(value: unknown): PublicApproverProgress[] | null {
  if (!Array.isArray(value)) return null;
  const approvers = value.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.isYou !== "boolean" ||
      (entry.decision !== null && !isDecision(entry.decision)) || typeof entry.onBehalf !== "boolean") return null;
    return { name: entry.name, isYou: entry.isYou, decision: entry.decision, onBehalf: entry.onBehalf };
  });
  return approvers.every((entry) => entry !== null) ? (approvers as PublicApproverProgress[]) : null;
}

function matchesRequestStatus(status: RequestStatus, receipt: PublicApprovalReceipt | null): boolean {
  if (status === "OPEN") return receipt?.decision !== "CHANGES_REQUESTED";
  if (status === "APPROVED") return receipt?.decision === "APPROVED";
  return true;
}

function readCurrent(data: unknown): CurrentApproval | null {
  if (!isRecord(data)) return null;
  if (data.status === "WITHDRAWN" || data.status === "SUPERSEDED") return { status: data.status };
  const { status, expiresAt, snapshot } = data;
  if (!isRequestStatus(status) || typeof expiresAt !== "string" || !isSnapshot(snapshot)) return null;
  const decision = readReceipt(data.decision);
  if ((data.decision !== null && !decision) || !matchesRequestStatus(status, decision)) return null;

  // Older APIs send no progress; a malformed list is treated as an unreadable answer.
  const approvers = data.approvers === undefined ? [] : readApprovers(data.approvers);
  if (!approvers) return null;
  const multipleApprovers = approvers.length > 1;
  return { status, expiresAt, snapshot, decision, ...(multipleApprovers ? { multipleApprovers: true, approvers } : {}) };
}

async function call(token: string, path: string, body?: unknown) {
  try {
    const res = await fetch(`${API_BASE_URL}/api/v1/approvals/current${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: unknown = await res.json().catch(() => null);
    const envelope = isRecord(json) ? json : {};
    return {
      status: res.status,
      data: envelope.data,
      code: typeof envelope.code === "string" ? envelope.code : null,
      message: typeof envelope.message === "string" ? envelope.message : MALFORMED_MESSAGE,
      details: envelope.details,
    };
  } catch {
    return { status: 0, data: undefined, code: null, message: NETWORK_MESSAGE, details: undefined };
  }
}

export type SignoffOutcome =
  | { status: "success"; file: Blob; filename: string }
  /** The request has no final decision yet. */
  | { status: "not-decided" }
  | Failure;

/** The client's copy of the sign-off record, available once the request is decided. */
export async function downloadSignoff(token: string): Promise<SignoffOutcome> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/v1/approvals/current/signoff.pdf`, {
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const name = /filename="([A-Za-z0-9._-]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
      return { status: "success", file: await res.blob(), filename: name ?? "signoff.pdf" };
    }
    if (res.status === 409) return { status: "not-decided" };
    const json: unknown = await res.json().catch(() => null);
    const message = isRecord(json) && typeof json.message === "string" ? json.message : MALFORMED_MESSAGE;
    return failure({ status: res.status, message });
  } catch {
    return { status: "unavailable", message: NETWORK_MESSAGE };
  }
}

function failure(res: { status: number; message: string }): Failure {
  if (res.status === 401) return { status: "invalid" };
  if (res.status === 410) return { status: "expired" };
  if (res.status === 429) return { status: "rate-limited", message: "Too many attempts. Wait a few minutes, then try again." };
  return { status: "unavailable", message: res.status === 0 ? NETWORK_MESSAGE : res.message };
}

export async function getCurrentApproval(token: string): Promise<CurrentOutcome> {
  const res = await call(token, "");
  if (res.status === 200) {
    const data = readCurrent(res.data);
    return data ? { status: "success", data } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  return failure(res);
}

function fieldErrors(details: unknown): Partial<Record<DecisionField, string>> | undefined {
  if (!Array.isArray(details)) return undefined;
  const fields: Partial<Record<DecisionField, string>> = {};
  for (const detail of details) {
    if (!isRecord(detail) || typeof detail.path !== "string" || typeof detail.message !== "string") continue;
    if (detail.path === "note" || detail.path === "confirmedName" || detail.path === "confirmedEmail") {
      fields[detail.path] ??= detail.message;
    }
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** 201 the first time; 200 with the original receipt when the same id is resent. */
export async function recordDecision(token: string, input: PublicApprovalDecisionInput): Promise<DecisionOutcome> {
  const res = await call(token, "/decision", input);
  if (res.status === 200 || res.status === 201) {
    const data = res.data;
    if (isRecord(data) && isRequestStatus(data.status)) {
      const decision = readReceipt(data.decision);
      if (decision && matchesRequestStatus(data.status, decision)) {
        return { status: "success", decision, outcome: data.status };
      }
    }
    return { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 409 && res.code === "APPROVAL_NOT_OPEN") return { status: "not-open", message: res.message };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code };
  if (res.status === 403 && res.code === "APPROVER_EMAIL_MISMATCH") {
    return { status: "email-mismatch", message: "This isn’t the email address the team sent this approval to." };
  }
  if (res.status === 400) {
    const fields = fieldErrors(res.details);
    return { status: "rejected", message: res.message, ...(fields ? { fields } : {}) };
  }
  return failure(res);
}

export interface DecisionValues {
  decision: "APPROVED" | "CHANGES_REQUESTED";
  note: string;
  confirmedName: string;
  confirmedEmail: string;
}

/** Checks the confirmation step and builds what is sent. */
export function prepareDecision(
  values: DecisionValues,
  clientMutationId: string,
): { input: PublicApprovalDecisionInput } | { errors: Partial<Record<DecisionField, string>> } {
  const input: PublicApprovalDecisionInput = { ...values, clientMutationId };
  const parsed = publicApprovalDecisionSchema.safeParse(input);
  if (parsed.success) return { input };

  const failed = new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "")));
  // In form order, so focus lands on the first field shown.
  const errors: Partial<Record<DecisionField, string>> = {};
  if (failed.has("note")) errors.note = values.note.trim() ? "Keep it under 5,000 characters." : "Say what needs to change.";
  if (failed.has("confirmedName")) errors.confirmedName = "Enter your name.";
  if (failed.has("confirmedEmail")) errors.confirmedEmail = "Enter the email address this was sent to.";
  return { errors };
}
