import {
  aiDuplicatesResponseSchema,
  aiSettingsResponseSchema,
  aiSuggestionListResponseSchema,
  aiSuggestionResponseSchema,
  similarIssuesResponseSchema,
  type AiDuplicatesResponse,
  type AiSettingsResponse,
  type AiSuggestion,
  type AiSuggestionKind,
  type ApplyWriteUpInput,
  type DuplicatesSuggestion,
  type SimilarIssue,
  type WriteUpSuggestion,
} from "@pinforth/shared";
import type { z } from "zod";
import { apiFetch, type ApiResult } from "@/lib/auth/api";

/**
 * AI-assisted triage for the team: docs/contracts/ai-assist-v1.md. Every write
 * sends the signed-in user's id in `X-Pinforth-Expected-Actor`.
 */

export type { AiSettingsResponse, AiSuggestion, DuplicatesSuggestion, SimilarIssue, WriteUpSuggestion };
export type ApplyFields = ApplyWriteUpInput["fields"];

export type AiOutcome<Data> =
  | { status: "success"; data: Data; created: boolean }
  | { status: "unauthorized" }
  /** Role, unverified email, or the workspace switch is off (`AI_DISABLED`). */
  | { status: "forbidden"; message: string; code: string | null }
  | { status: "not-found" }
  /** AI_SUGGESTION_STALE, AI_SUGGESTION_CLOSED, AI_REQUEST_IN_PROGRESS, AUTH_ACTOR_MISMATCH, … */
  | { status: "conflict"; message: string; code: string | null }
  /** AI_LIMIT_REACHED (monthly, with `resetsAt`) or the per-member rate limit. */
  | { status: "limited"; message: string; resetsAt: string | null }
  /**
   * AI_UNAVAILABLE with its `reason`: RELEASE_DISABLED, NO_CREDENTIALS, RATE_LIMITED, TOO_LARGE, INVALID_INPUT,
   * or why generation failed. Network failures have reason null.
   */
  | { status: "unavailable"; message: string; reason: string | null; retryAt: string | null }
  | { status: "rejected"; message: string };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const detail = (res: ApiResult<unknown>, key: string): string | null =>
  isRecord(res.details) && typeof res.details[key] === "string" ? res.details[key] : null;

function mapOutcome<Data>(res: ApiResult<unknown>, schema: z.ZodType<Data>): AiOutcome<Data> {
  if (res.ok) {
    const parsed = schema.safeParse(res.data);
    return parsed.success
      ? { status: "success", data: parsed.data, created: res.status === 201 }
      : { status: "unavailable", message: MALFORMED_MESSAGE, reason: null, retryAt: null };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message: res.message, code: res.code ?? null };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code ?? null };
  if (res.status === 429) return { status: "limited", message: res.message, resetsAt: detail(res, "resetsAt") };
  if (res.status === 0 || res.status >= 500) {
    return { status: "unavailable", message: res.message, reason: detail(res, "reason"), retryAt: detail(res, "retryAt") };
  }
  return { status: "rejected", message: res.message };
}

const orgPath = (orgId: string) => `/api/v1/organizations/${encodeURIComponent(orgId)}`;
const issuePath = (orgId: string, projectSlug: string, number: number) =>
  `${orgPath(orgId)}/projects/${encodeURIComponent(projectSlug)}/issues/${number}`;
const actor = (expectedActorId: string) => ({ "X-Pinforth-Expected-Actor": expectedActorId });

export async function getAiSettings(orgId: string) {
  return mapOutcome(await apiFetch(`${orgPath(orgId)}/ai-settings`, { method: "GET" }), aiSettingsResponseSchema);
}

/** Owners only. Turning it on doesn't open the server's own release gate. */
export async function updateAiSettings(orgId: string, enabled: boolean, expectedActorId: string) {
  const res = await apiFetch(`${orgPath(orgId)}/ai-settings`, {
    method: "PATCH",
    headers: actor(expectedActorId),
    body: JSON.stringify({ enabled }),
  });
  return mapOutcome(res, aiSettingsResponseSchema);
}

/** Text similarity, no AI: works whatever the AI settings are. */
export async function getSimilarIssues(orgId: string, projectSlug: string, number: number) {
  const res = await apiFetch(`${issuePath(orgId, projectSlug, number)}/similar`, { method: "GET" });
  return mapOutcome(res, similarIssuesResponseSchema);
}

export async function listAiSuggestions(orgId: string, projectSlug: string, number: number, kind?: AiSuggestionKind) {
  const query = kind ? `?${new URLSearchParams({ kind })}` : "";
  const res = await apiFetch(`${issuePath(orgId, projectSlug, number)}/ai/suggestions${query}`, { method: "GET" });
  return mapOutcome(res, aiSuggestionListResponseSchema);
}

/** A retry with the same id returns the stored suggestion instead of calling the model again. */
export async function requestWriteUp(
  orgId: string, projectSlug: string, number: number, clientMutationId: string, expectedActorId: string,
) {
  const res = await apiFetch(`${issuePath(orgId, projectSlug, number)}/ai/write-up`, {
    method: "POST",
    headers: actor(expectedActorId),
    body: JSON.stringify({ clientMutationId }),
  });
  return mapOutcome(res, aiSuggestionResponseSchema);
}

/** `suggestion: null` with `NO_CANDIDATES` means nothing was similar enough to check. */
export async function requestDuplicateCheck(
  orgId: string, projectSlug: string, number: number, clientMutationId: string, expectedActorId: string,
): Promise<AiOutcome<AiDuplicatesResponse>> {
  const res = await apiFetch(`${issuePath(orgId, projectSlug, number)}/ai/duplicates`, {
    method: "POST",
    headers: actor(expectedActorId),
    body: JSON.stringify({ clientMutationId }),
  });
  return mapOutcome(res, aiDuplicatesResponseSchema);
}

export async function applyWriteUp(
  orgId: string, projectSlug: string, number: number, suggestionId: string, fields: ApplyFields, expectedActorId: string,
) {
  const res = await apiFetch(
    `${issuePath(orgId, projectSlug, number)}/ai/suggestions/${encodeURIComponent(suggestionId)}/apply`,
    { method: "POST", headers: actor(expectedActorId), body: JSON.stringify({ fields }) },
  );
  return mapOutcome(res, aiSuggestionResponseSchema);
}

/** Dismissing twice returns the first decision, so a retry is safe. */
export async function dismissSuggestion(
  orgId: string, projectSlug: string, number: number, suggestionId: string, expectedActorId: string,
) {
  const res = await apiFetch(
    `${issuePath(orgId, projectSlug, number)}/ai/suggestions/${encodeURIComponent(suggestionId)}/dismiss`,
    { method: "POST", headers: actor(expectedActorId), body: "{}" },
  );
  return mapOutcome(res, aiSuggestionResponseSchema);
}

/** Generation is offered only when the workspace wants it and the server can do it. */
export const canGenerate = (settings: AiSettingsResponse | null) => Boolean(settings?.enabled && settings.available);

/** What to tell the person when a generation request didn't produce a suggestion. */
export function describeAiFailure(outcome: Exclude<AiOutcome<unknown>, { status: "success" }>): string {
  switch (outcome.status) {
    case "unauthorized":
      return "Your session ended. Sign in again.";
    case "not-found":
      return "This issue no longer exists.";
    case "limited":
      return outcome.resetsAt
        ? `This workspace has used its AI requests for the month. They reset on ${new Date(outcome.resetsAt).toLocaleDateString()}.`
        : "Too many AI requests in a short time. Wait a few minutes, then try again.";
    case "unavailable":
      switch (outcome.reason) {
        case "RELEASE_DISABLED":
        case "NO_CREDENTIALS":
          return "AI suggestions aren’t available on this server right now.";
        case "RATE_LIMITED":
          return outcome.retryAt
            ? `The AI service is busy. Try again after ${new Date(outcome.retryAt).toLocaleTimeString()}.`
            : "The AI service is busy. Try again in a few minutes.";
        case "TOO_LARGE":
          return "This issue has too much text for the AI service right now.";
        case "INVALID_INPUT":
          return "This issue contains something that looks like a password or key, so it can’t be sent to the AI. Remove it, then ask again.";
        case null:
          return outcome.message;
        default:
          return "The AI couldn’t produce a usable suggestion this time. You can ask again.";
      }
    case "forbidden":
      return outcome.code === "AI_DISABLED" ? "AI suggestions are turned off for this workspace." : outcome.message;
    case "conflict":
      if (outcome.code === "AI_SUGGESTION_STALE") return "The issue changed since this suggestion was made. Ask for a new one.";
      if (outcome.code === "AI_SUGGESTION_CLOSED") return "This suggestion was already applied or dismissed.";
      if (outcome.code === "AI_REQUEST_IN_PROGRESS") return "A suggestion is still being prepared. Wait a moment, then try again.";
      return outcome.message;
    case "rejected":
      return outcome.message;
  }
}
