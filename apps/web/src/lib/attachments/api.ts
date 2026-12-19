import { attachmentDetailsSchema, attachmentSchema, type Attachment, type AttachmentDetails } from "@pinforth/shared";
import { API_BASE_URL, apiFetch, refreshSession, type ApiResult } from "@/lib/auth/api";

/**
 * Issue files and verification evidence: docs/contracts/attachments-v1.md.
 * Every upload carries a `clientUploadId`; resending the same bytes under it
 * returns the original file instead of a second one.
 */
export type { Attachment, AttachmentDetails };

export type UploadOutcome =
  | { status: "success"; attachment: Attachment }
  /** INVALID_FILE, INVALID_MULTIPART, INVALID_ATTACHMENT, VALIDATION_ERROR, PAYLOAD_TOO_LARGE. */
  | { status: "rejected"; message: string; code: string | null }
  /** ATTACHMENT_LIMIT, IDEMPOTENCY_KEY_REUSED, AUTH_ACTOR_MISMATCH. */
  | { status: "conflict"; message: string; code: string | null }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string; code: string | null }
  | { status: "not-found" }
  /** Unknown, or worth resending with the same id: busy, rate limited, in progress, offline. */
  | { status: "retry"; message: string; code: string | null; afterMs: number };

export type AttachmentOutcome<Data> =
  | { status: "success"; data: Data }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string; code: string | null }
  | { status: "not-found" }
  | { status: "conflict"; message: string; code: string | null }
  | { status: "unavailable"; message: string };

const MALFORMED_MESSAGE = "Pinforth sent an unexpected answer. Please try again.";
const NETWORK_MESSAGE = "The upload didn’t finish. Check your connection and try again.";

export const isAttachment = (value: unknown): value is Attachment => attachmentSchema.safeParse(value).success;
export const isAttachmentList = (value: unknown): value is Attachment[] =>
  Array.isArray(value) && value.every(isAttachment);
const isDetails = (value: unknown): value is AttachmentDetails => attachmentDetailsSchema.safeParse(value).success;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const projectPath = (orgId: string, projectSlug: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectSlug)}`;

type RawResponse = { status: number; body: unknown };

// The API doesn't expose Retry-After to other origins, so busy uploads wait a fixed time.
const BUSY_RETRY_MS = 5000;

/** XHR, because fetch can't report upload progress. */
function post(path: string, form: FormData, actorId: string, onProgress: (fraction: number) => void): Promise<RawResponse> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE_URL}${path}`);
    xhr.withCredentials = true;
    xhr.responseType = "text";
    xhr.setRequestHeader("X-Pinforth-Expected-Actor", actorId);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      let body: unknown = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      resolve({ status: xhr.status, body });
    };
    xhr.onerror = () => resolve({ status: 0, body: null });
    xhr.onabort = () => resolve({ status: 0, body: null });
    xhr.send(form);
  });
}

function mapUpload(res: RawResponse): UploadOutcome {
  const envelope = isRecord(res.body) ? res.body : {};
  const code = typeof envelope.code === "string" ? envelope.code : null;
  const message = typeof envelope.message === "string" ? envelope.message : MALFORMED_MESSAGE;
  if (res.status === 200 || res.status === 201) {
    const attachment = isRecord(envelope.data) ? envelope.data.attachment : undefined;
    return isAttachment(attachment)
      ? { status: "success", attachment }
      : { status: "retry", message: MALFORMED_MESSAGE, code: null, afterMs: 0 };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message, code };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 409 && code === "UPLOAD_IN_PROGRESS") return { status: "retry", message, code, afterMs: 3000 };
  if (res.status === 409) return { status: "conflict", message, code };
  if (res.status === 400 || res.status === 413) return { status: "rejected", message, code };
  if (res.status === 429) return { status: "retry", message: "Too many uploads. Wait a few minutes, then retry.", code, afterMs: 0 };
  const afterMs = code === "UPLOAD_BUSY" ? BUSY_RETRY_MS : 0;
  return { status: "retry", message: res.status === 0 ? NETWORK_MESSAGE : message, code, afterMs };
}

async function upload(path: string, fields: Record<string, string>, file: File, actorId: string, onProgress: (fraction: number) => void) {
  const build = () => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append("file", file, file.name);
    return form;
  };
  let res = await post(path, build(), actorId, onProgress);
  // An expired access token: refresh once and resend the same bytes and id.
  if (res.status === 401 && (await refreshSession()) === "refreshed") res = await post(path, build(), actorId, onProgress);
  return mapUpload(res);
}

/** Adds a file straight onto an existing issue. */
export function uploadIssueFile(
  orgId: string, projectSlug: string, number: number, file: File, clientUploadId: string, actorId: string,
  onProgress: (fraction: number) => void,
) {
  return upload(`${projectPath(orgId, projectSlug)}/issues/${number}/attachments`, { clientUploadId }, file, actorId, onProgress);
}

/**
 * Holds a file for the next write: a new issue, evidence for a test of issue
 * `issueNumber`, or evidence for a decision recorded on an approver's behalf.
 */
export function uploadPendingFile(
  orgId: string, projectSlug: string,
  target: { purpose: "ISSUE" } | { purpose: "VERIFICATION"; issueNumber: number } | { purpose: "APPROVAL_EVIDENCE"; approvalRequestId: string },
  file: File, clientUploadId: string, actorId: string, onProgress: (fraction: number) => void,
) {
  const fields: Record<string, string> = { clientUploadId, purpose: target.purpose };
  if (target.purpose === "VERIFICATION") fields.issueNumber = String(target.issueNumber);
  if (target.purpose === "APPROVAL_EVIDENCE") fields.approvalRequestId = target.approvalRequestId;
  return upload(`${projectPath(orgId, projectSlug)}/uploads`, fields, file, actorId, onProgress);
}

function mapOutcome<Data>(res: ApiResult<unknown>, pick: (data: unknown) => unknown, isData: (value: unknown) => value is Data): AttachmentOutcome<Data> {
  if (res.ok) {
    const data = pick(res.data);
    return isData(data) ? { status: "success", data } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message: res.message, code: res.code ?? null };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code ?? null };
  return { status: "unavailable", message: res.message };
}

/** Details plus signed links that stop working after five minutes. */
export async function getAttachmentDetails(orgId: string, projectSlug: string, id: string) {
  const res = await apiFetch(`${projectPath(orgId, projectSlug)}/attachments/${encodeURIComponent(id)}`, { method: "GET" });
  return mapOutcome(res, (data) => (isRecord(data) ? data.attachment : undefined), isDetails);
}

export async function removeIssueFile(orgId: string, projectSlug: string, number: number, id: string, actorId: string) {
  const res = await apiFetch(`${projectPath(orgId, projectSlug)}/issues/${number}/attachments/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "X-Pinforth-Expected-Actor": actorId },
  });
  return mapOutcome(res, (data) => data, (data): data is { deleted: true } => isRecord(data) && data.deleted === true);
}
