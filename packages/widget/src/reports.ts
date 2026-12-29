import { MALFORMED_MESSAGE, NETWORK_MESSAGE } from "./api";

/**
 * "Your reports": the reviewer's own reports, the team's public replies and
 * the reviewer's answers. Mirrors docs/contracts/client-progress-v1.md and
 * `packages/shared/src/client-progress.ts`, which the widget doesn't bundle.
 */

export const PROGRESS_STATES = [
  "RECEIVED", "IN_PROGRESS", "FIX_BEING_CHECKED", "FIXED_AND_CHECKED", "NOT_CHANGING", "CLOSED",
] as const;
export type ProgressState = (typeof PROGRESS_STATES)[number];

export const PROGRESS_LABELS: Record<ProgressState, string> = {
  RECEIVED: "Received",
  IN_PROGRESS: "Being worked on",
  FIX_BEING_CHECKED: "Fixed, being checked",
  FIXED_AND_CHECKED: "Fixed and checked",
  NOT_CHANGING: "Not changing",
  CLOSED: "Closed",
};

export const REASON_LABELS: Record<string, string> = {
  WONT_FIX: "The team decided not to change this",
  DUPLICATE: "Already reported",
  NOT_A_BUG: "Working as intended",
};

export const REPLY_MAX = 10000;

export interface Report {
  number: number;
  title: string;
  pageUrl: string | null;
  progress: { state: ProgressState; reason: string | null };
  createdAt: string;
  publicCommentCount: number;
  lastTeamReplyAt: string | null;
}

export interface ReportComment {
  id: string;
  author: { kind: "TEAM" | "YOU"; name: string | null };
  body: string;
  createdAt: string;
  editedAt: string | null;
}

export interface ReportList {
  reports: Report[];
  counts: Record<ProgressState, number>;
  nextCursor: string | null;
}

export interface ReportDetail {
  report: Report;
  comments: ReportComment[];
  nextCursor: string | null;
}

export type ReadOutcome<T> =
  | { status: "ok"; data: T }
  /** The session or link no longer works. */
  | { status: "ended" }
  /** The review round was closed. */
  | { status: "closed" }
  | { status: "missing" }
  | { status: "unavailable"; message: string };

export type ReplyOutcome =
  | { status: "sent"; comment: ReportComment }
  | { status: "ended" }
  | { status: "closed" }
  | { status: "missing" }
  | { status: "rejected"; message: string }
  /** The reply id was used for different text: send it as a new reply. */
  | { status: "conflict"; message: string }
  | { status: "rate-limited"; message: string }
  /** Unknown outcome: resending the same text under the same id is safe. */
  | { status: "unavailable"; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null => value === null || isString(value);
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

function readReport(value: unknown): Report | null {
  if (!isRecord(value) || !isRecord(value.progress)) return null;
  const { number, title, pageUrl, progress, createdAt, publicCommentCount, lastTeamReplyAt } = value;
  if (
    !Number.isInteger(number) || !isString(title) || !isNullableString(pageUrl) ||
    !(PROGRESS_STATES as readonly unknown[]).includes(progress.state) || !isNullableString(progress.reason) ||
    !isString(createdAt) || !isCount(publicCommentCount) || !isNullableString(lastTeamReplyAt)
  ) {
    return null;
  }
  return {
    number: number as number, title, pageUrl, createdAt, publicCommentCount, lastTeamReplyAt,
    progress: { state: progress.state as ProgressState, reason: progress.reason },
  };
}

function readComment(value: unknown): ReportComment | null {
  if (!isRecord(value) || !isRecord(value.author)) return null;
  const { id, author, body, createdAt, editedAt } = value;
  if (
    !isString(id) || (author.kind !== "TEAM" && author.kind !== "YOU") || !isNullableString(author.name) ||
    !isString(body) || !isString(createdAt) || !isNullableString(editedAt)
  ) {
    return null;
  }
  return { id, author: { kind: author.kind, name: author.name }, body, createdAt, editedAt };
}

/** Every item must read cleanly; a partly understood page is treated as unreadable. */
function readAll<T>(values: unknown, read: (value: unknown) => T | null): T[] | null {
  if (!Array.isArray(values)) return null;
  const items = values.map(read);
  return items.every((item) => item !== null) ? (items as T[]) : null;
}

function readCursor(pagination: unknown): string | null | undefined {
  if (!isRecord(pagination)) return undefined;
  return isNullableString(pagination.nextCursor) ? pagination.nextCursor : undefined;
}

function readList(data: unknown): ReportList | null {
  if (!isRecord(data) || !isRecord(data.counts)) return null;
  const reports = readAll(data.reports, readReport);
  const nextCursor = readCursor(data.pagination);
  const counts = {} as Record<ProgressState, number>;
  for (const state of PROGRESS_STATES) {
    const count = data.counts[state];
    if (!isCount(count)) return null;
    counts[state] = count;
  }
  return reports && nextCursor !== undefined ? { reports, counts, nextCursor } : null;
}

function readDetail(data: unknown): ReportDetail | null {
  if (!isRecord(data)) return null;
  const report = readReport(data.report);
  const comments = readAll(data.comments, readComment);
  const nextCursor = readCursor(data.pagination);
  return report && comments && nextCursor !== undefined ? { report, comments, nextCursor } : null;
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
}

async function call(url: string, token: string, init: { method: string; body?: unknown }): Promise<Answer | null> {
  try {
    const res = await fetch(url, {
      method: init.method,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const json: unknown = await res.json().catch(() => null);
    return { status: res.status, body: isRecord(json) ? json : null };
  } catch {
    return null;
  }
}

const reportsUrl = (apiBase: string) => `${apiBase}/api/v1/widget/reports`;
const withPage = (url: string, cursor: string | null) =>
  cursor ? `${url}?${new URLSearchParams({ cursor })}` : url;

function readFailure(res: Answer | null): Exclude<ReadOutcome<never>, { status: "ok" }> {
  if (!res) return { status: "unavailable", message: NETWORK_MESSAGE };
  if (res.status === 401) return { status: "ended" };
  if (res.status === 403) return { status: "closed" };
  if (res.status === 404) return { status: "missing" };
  if (res.status === 429) return { status: "unavailable", message: "You’ve looked at your reports a lot in a short time. Wait a few minutes, then try again." };
  return { status: "unavailable", message: "Your reports couldn’t be loaded. Try again." };
}

export async function listReports(apiBase: string, token: string, cursor: string | null = null): Promise<ReadOutcome<ReportList>> {
  const res = await call(withPage(reportsUrl(apiBase), cursor), token, { method: "GET" });
  if (res?.status !== 200) return readFailure(res);
  const list = readList(res.body?.data);
  return list ? { status: "ok", data: list } : { status: "unavailable", message: MALFORMED_MESSAGE };
}

export async function getReport(
  apiBase: string,
  token: string,
  number: number,
  cursor: string | null = null,
): Promise<ReadOutcome<ReportDetail>> {
  const res = await call(withPage(`${reportsUrl(apiBase)}/${number}`, cursor), token, { method: "GET" });
  if (res?.status !== 200) return readFailure(res);
  const detail = readDetail(res.body?.data);
  return detail ? { status: "ok", data: detail } : { status: "unavailable", message: MALFORMED_MESSAGE };
}

export async function sendReply(
  apiBase: string,
  token: string,
  number: number,
  input: { body: string; clientMutationId: string },
): Promise<ReplyOutcome> {
  const res = await call(`${reportsUrl(apiBase)}/${number}/comments`, token, { method: "POST", body: input });
  if (!res) return { status: "unavailable", message: NETWORK_MESSAGE };
  if (res.status === 200 || res.status === 201) {
    const data = res.body?.data;
    const comment = isRecord(data) ? readComment(data.comment) : null;
    return comment ? { status: "sent", comment } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "ended" };
  if (res.status === 403) return { status: "closed" };
  if (res.status === 404) return { status: "missing" };
  if (res.status === 409) return { status: "conflict", message: "This reply changed while sending. Send it again." };
  if (res.status === 429) return { status: "rate-limited", message: "Too many replies in a short time. Wait a few minutes, then send it again." };
  if (res.status === 400 || res.status === 413) {
    return { status: "rejected", message: "Pinforth couldn’t accept this reply. Keep it under 10,000 characters." };
  }
  return { status: "unavailable", message: "Your reply may not have been sent. Try again; it won’t be sent twice." };
}

// Last team reply seen per report, for the "New reply" badge. Only timestamps
// are kept, never text, and only for this tab, like the session.
const SEEN_KEY = "pinforth:widget-seen";

function readSeen(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "{}");
    return isRecord(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function hasNewReply(report: Report): boolean {
  if (!report.lastTeamReplyAt) return false;
  const seen = readSeen()[report.number];
  return !seen || Date.parse(report.lastTeamReplyAt) > Date.parse(seen);
}

export function markSeen(report: Report): void {
  if (!report.lastTeamReplyAt) return;
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify({ ...readSeen(), [report.number]: report.lastTeamReplyAt }));
  } catch {
    // Storage unavailable: the badge just stays until the page is reloaded.
  }
}
