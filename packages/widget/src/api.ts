import { TOKEN_PREFIX, type SessionKind, type WidgetSession } from "./session";

/**
 * The widget's API client. Mirrors `packages/shared/src/widget.ts` and
 * `apps/api/src/modules/widget` (docs/contracts/guest-feedback-v1.md §5).
 *
 * No cookies are ever sent: the session is a bearer token.
 */

/** Milliseconds from tapping Feedback to Send, as the API accepts (`widgetComposeMsSchema`). */
export const COMPOSE_MS_MAX = 3_600_000;

export interface IssueContext {
  selector?: string;
  element?: {
    tagName: string;
    id?: string | null;
    classList?: string[];
    textContent?: string | null;
    xpath?: string | null;
    boundingBox?: { top: number; left: number; width: number; height: number };
  };
  viewport: { width: number; height: number; devicePixelRatio?: number };
  scroll?: { x: number; y: number };
  browser?: { userAgent?: string; language?: string; platform?: string };
  timestamp?: string;
  composeMs?: number;
}

/** One box: the API derives the title, and the team sets type and priority. */
export interface WidgetIssueInput {
  description: string;
  pageUrl: string;
  context: IssueContext;
  clientMutationId: string;
  /** Images uploaded first through `uploadImage`; at most three. */
  attachmentIds?: string[];
}

export type FieldName = "description";

export type ExchangeOutcome =
  | { status: "success"; session: WidgetSession }
  /** Used, expired, revoked: the reviewer has to open their link again. */
  | { status: "denied"; message: string }
  | { status: "closed"; message: string }
  | { status: "unavailable"; message: string };

export type SubmitOutcome =
  | { status: "created"; number: number }
  /** The same report already arrived (a retried request). */
  | { status: "duplicate"; number: number }
  | { status: "rejected"; message: string; code: string | null; fields?: Partial<Record<FieldName, string>> }
  | { status: "ended"; message: string }
  | { status: "closed"; message: string }
  /** REVIEW_PAUSED (no open review on this site) or a reused id for different text. */
  | { status: "conflict"; message: string; code: string | null }
  | { status: "rate-limited"; message: string }
  /** Unknown outcome: retrying with the same `clientMutationId` is safe. */
  | { status: "unavailable"; message: string };

export const NETWORK_MESSAGE =
  "Pinforth couldn’t be reached. Check your connection — or this website may not be the address set up for the review.";
export const MALFORMED_MESSAGE = "Pinforth sent an unexpected response. Please try again.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface Response_ {
  status: number;
  body: Record<string, unknown> | null;
}

async function post(url: string, body: unknown, token?: string): Promise<Response_ | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const json: unknown = await res.json().catch(() => null);
    return { status: res.status, body: isRecord(json) ? json : null };
  } catch {
    // Also what a wrong origin looks like: the API withholds the CORS header.
    return null;
  }
}

const messageOf = (res: Response_, fallback: string) =>
  typeof res.body?.message === "string" ? res.body.message : fallback;

export async function exchangeHandoff(apiBase: string, handoffCode: string): Promise<ExchangeOutcome> {
  const res = await post(`${apiBase}/api/v1/widget/sessions/exchange`, { handoffCode });
  if (!res) return { status: "unavailable", message: NETWORK_MESSAGE };

  if (res.status === 200) {
    const session = readSession(res.body?.data);
    return session ? { status: "success", session } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401 || res.status === 400) {
    return { status: "denied", message: messageOf(res, "This review link has already been used.") };
  }
  if (res.status === 403) return { status: "closed", message: messageOf(res, "This review has ended.") };
  return { status: "unavailable", message: messageOf(res, NETWORK_MESSAGE) };
}

function readSession(data: unknown): WidgetSession | null {
  if (!isRecord(data)) return null;
  const { sessionToken, expiresAt, project, environment, reviewRound, reviewer } = data;
  // Responses from before invited reviewers have no kind: they are guest sessions.
  const kind: SessionKind | null = data.kind === undefined || data.kind === "GUEST" ? "GUEST" : data.kind === "REVIEWER" ? "REVIEWER" : null;
  const round = isRecord(reviewRound) && typeof reviewRound.name === "string" ? reviewRound.name : null;
  if (
    !kind ||
    typeof sessionToken !== "string" ||
    !sessionToken.startsWith(TOKEN_PREFIX[kind]) ||
    typeof expiresAt !== "string" ||
    !isRecord(project) ||
    typeof project.name !== "string" ||
    !isRecord(environment) ||
    typeof environment.name !== "string" ||
    typeof environment.url !== "string" ||
    (kind === "GUEST" && round === null) ||
    !isRecord(reviewer)
  ) {
    return null;
  }

  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    kind,
    token: sessionToken,
    expiresAt,
    projectName: project.name,
    environment: { name: environment.name, url: environment.url },
    roundName: kind === "GUEST" ? round : null,
    reviewer: { name: text(reviewer.name), email: text(reviewer.email) },
  };
}

const FIELDS: readonly FieldName[] = ["description"];

function fieldErrors(details: unknown): Partial<Record<FieldName, string>> | undefined {
  if (!Array.isArray(details)) return undefined;
  const errors: Partial<Record<FieldName, string>> = {};
  for (const detail of details) {
    if (!isRecord(detail) || typeof detail.path !== "string" || typeof detail.message !== "string") continue;
    if ((FIELDS as readonly string[]).includes(detail.path)) errors[detail.path as FieldName] ??= detail.message;
  }
  return Object.keys(errors).length > 0 ? errors : undefined;
}

export async function submitIssue(
  apiBase: string,
  token: string,
  input: WidgetIssueInput,
): Promise<SubmitOutcome> {
  const res = await post(`${apiBase}/api/v1/widget/issues`, input, token);
  if (!res) return { status: "unavailable", message: NETWORK_MESSAGE };

  if (res.status === 200 || res.status === 201) {
    const data = res.body?.data;
    const number = isRecord(data) && isRecord(data.issue) ? data.issue.number : undefined;
    if (!Number.isInteger(number)) return { status: "unavailable", message: MALFORMED_MESSAGE };
    return { status: res.status === 201 ? "created" : "duplicate", number: number as number };
  }

  if (res.status === 401) {
    return { status: "ended", message: messageOf(res, "Your review session has ended.") };
  }
  if (res.status === 403) return { status: "closed", message: messageOf(res, "This review has ended.") };
  if (res.status === 409) {
    return {
      status: "conflict",
      message: messageOf(res, "This report changed while sending."),
      code: typeof res.body?.code === "string" ? res.body.code : null,
    };
  }
  if (res.status === 429) {
    return { status: "rate-limited", message: "Too many reports in a short time. Please wait a few minutes." };
  }
  if (res.status === 400 || res.status === 413) {
    const fields = fieldErrors(res.body?.details);
    return {
      status: "rejected",
      message: messageOf(res, "Pinforth couldn’t accept this report."),
      code: typeof res.body?.code === "string" ? res.body.code : null,
      ...(fields ? { fields } : {}),
    };
  }
  return { status: "unavailable", message: messageOf(res, NETWORK_MESSAGE) };
}

export type UploadOutcome =
  | { status: "uploaded"; id: string }
  /** Not an image the API accepts, too large, or too many held images. */
  | { status: "rejected"; message: string }
  | { status: "ended"; message: string }
  /** Unknown outcome: resending the same file under the same id is safe. */
  | { status: "unavailable"; message: string };

/** Long enough for 10 MB on a slow connection, short enough not to strand a report. */
export const UPLOAD_TIMEOUT_MS = 60_000;

const UPLOAD_REFUSALS: Record<string, string> = {
  INVALID_FILE: "This isn’t a JPEG, PNG or WebP image Pinforth can read.",
  PAYLOAD_TOO_LARGE: "This image is too large (up to 10 MB).",
  ATTACHMENT_LIMIT: "You can add up to three images.",
  INVALID_ATTACHMENT: "This image expired. Remove it and add it again.",
};

/**
 * Uploads one image for the next report (contract: attachments-v1, widget
 * uploads). Multipart, so the browser sets the boundary; never JSON.
 */
export async function uploadImage(
  apiBase: string,
  token: string,
  file: File,
  clientUploadId: string,
  timeoutMs = UPLOAD_TIMEOUT_MS,
): Promise<UploadOutcome> {
  const form = new FormData();
  form.append("clientUploadId", clientUploadId);
  form.append("file", file, file.name);
  // A stalled upload must not hold the report hostage; the same id can be resent.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let res: Response_;
  try {
    const raw = await fetch(`${apiBase}/api/v1/widget/uploads`, {
      method: "POST",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: abort.signal,
    });
    const json: unknown = await raw.json().catch(() => null);
    res = { status: raw.status, body: isRecord(json) ? json : null };
  } catch {
    return {
      status: "unavailable",
      message: abort.signal.aborted ? "The upload took too long. Retry it, or send the report without it." : NETWORK_MESSAGE,
    };
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 200 || res.status === 201) {
    const data = res.body?.data;
    const id = isRecord(data) && isRecord(data.attachment) ? data.attachment.id : undefined;
    return typeof id === "string" ? { status: "uploaded", id } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "ended", message: messageOf(res, "Your review session has ended.") };
  const code = typeof res.body?.code === "string" ? res.body.code : "";
  if (UPLOAD_REFUSALS[code]) return { status: "rejected", message: UPLOAD_REFUSALS[code] };
  if (res.status === 400 || res.status === 403 || res.status === 413) {
    return { status: "rejected", message: messageOf(res, "Pinforth couldn’t accept this image.") };
  }
  // 409 UPLOAD_IN_PROGRESS, 429, 503 UPLOAD_BUSY and outages: worth sending again.
  return { status: "unavailable", message: res.status === 429 ? "Too many uploads. Wait a few minutes, then retry." : messageOf(res, NETWORK_MESSAGE) };
}

export type ReleaseOutcome =
  | { status: "released" }
  | { status: "ended"; message: string }
  /** Still finishing on the server, or unreachable: the slot stays held for now. */
  | { status: "unavailable"; message: string };

/**
 * Frees a removed image's place among the three (contract attachments-v1,
 * widget uploads). Addressed by the widget's own id, so it also works for an
 * upload whose answer never arrived.
 */
export async function releaseImage(apiBase: string, token: string, clientUploadId: string): Promise<ReleaseOutcome> {
  let res: Response_;
  try {
    const raw = await fetch(`${apiBase}/api/v1/widget/uploads/${encodeURIComponent(clientUploadId)}`, {
      method: "DELETE",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}` },
    });
    const json: unknown = await raw.json().catch(() => null);
    res = { status: raw.status, body: isRecord(json) ? json : null };
  } catch {
    return { status: "unavailable", message: "This image couldn’t be removed. Check your connection and try again." };
  }
  if (res.status === 200) return { status: "released" };
  if (res.status === 401) return { status: "ended", message: messageOf(res, "Your review session has ended.") };
  if (res.body?.code === "UPLOAD_IN_PROGRESS") {
    return { status: "unavailable", message: "This image is still finishing. Try removing it again in a moment." };
  }
  return { status: "unavailable", message: "This image couldn’t be removed. Try again." };
}

/** Signs this device out. Failures are ignored: the session is forgotten locally either way. */
export async function signOutSession(apiBase: string, token: string): Promise<void> {
  try {
    await fetch(`${apiBase}/api/v1/widget/sessions/current`, {
      method: "DELETE",
      credentials: "omit",
      keepalive: true,
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // Nothing more to do.
  }
}
