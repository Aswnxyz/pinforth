import {
  reviewerHandoffResultSchema,
  reviewerInviteResultSchema,
  reviewerLandingSchema,
  reviewerListSchema,
  reviewerSummarySchema,
  type CreateReviewerInput,
  type ReviewerHandoffResult,
  type ReviewerInviteResult,
  type ReviewerLanding,
  type ReviewerSummary,
} from "@pinforth/shared";
import { z } from "zod";
import { apiFetch, type ApiResult } from "@/lib/auth/api";

/**
 * Project reviewers (clients) and their sign-in: docs/contracts/client-experience-v1.md §3.2–3.3.
 * Owners and admins invite and manage; every member can see the list.
 */

export type { CreateReviewerInput, ReviewerHandoffResult, ReviewerInviteResult, ReviewerLanding, ReviewerSummary };

export type ReviewerOutcome<Data> =
  | { status: "success"; data: Data }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string }
  | { status: "not-found" }
  /** REVIEWER_EXISTS, REVIEW_PAUSED or AUTH_ACTOR_MISMATCH. */
  | { status: "conflict"; message: string; code: string | null }
  | { status: "rate-limited"; message: string }
  | { status: "rejected"; message: string }
  /** The request may or may not have landed. */
  | { status: "unavailable"; message: string };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

function mapOutcome<Data>(res: ApiResult<unknown>, schema: z.ZodType<Data>): ReviewerOutcome<Data> {
  if (res.ok) {
    const parsed = schema.safeParse(res.data);
    return parsed.success ? { status: "success", data: parsed.data } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message: res.message };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code ?? null };
  if (res.status === 429) return { status: "rate-limited", message: res.message };
  if (res.status === 0 || res.status >= 500) return { status: "unavailable", message: res.message };
  return { status: "rejected", message: res.message };
}

const reviewersPath = (orgId: string, projectSlug: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectSlug)}/reviewers`;

const reviewerPath = (orgId: string, projectSlug: string, reviewerId: string) =>
  `${reviewersPath(orgId, projectSlug)}/${encodeURIComponent(reviewerId)}`;

const actor = (expectedActorId: string) => ({ "X-Pinforth-Expected-Actor": expectedActorId });

const signOutResponseSchema = z.strictObject({ reviewer: reviewerSummarySchema });

// Team ---------------------------------------------------------------------------

export async function listReviewers(orgId: string, projectSlug: string) {
  return mapOutcome(await apiFetch(reviewersPath(orgId, projectSlug), { method: "GET" }), reviewerListSchema);
}

/** Not idempotent: after an unknown outcome the caller re-reads the list instead of resending. */
export async function inviteReviewer(orgId: string, projectSlug: string, input: CreateReviewerInput, expectedActorId: string) {
  const res = await apiFetch(reviewersPath(orgId, projectSlug), {
    method: "POST",
    headers: actor(expectedActorId),
    body: JSON.stringify(input),
  });
  return mapOutcome(res, reviewerInviteResultSchema);
}

/** Replaces the invite link; devices already signed in stay signed in. */
export async function resendReviewerInvite(orgId: string, projectSlug: string, reviewerId: string, expectedActorId: string) {
  const res = await apiFetch(`${reviewerPath(orgId, projectSlug, reviewerId)}/invite`, {
    method: "POST",
    headers: actor(expectedActorId),
    body: "{}",
  });
  return mapOutcome(res, reviewerInviteResultSchema);
}

export async function signOutReviewer(orgId: string, projectSlug: string, reviewerId: string, expectedActorId: string) {
  const res = await apiFetch(`${reviewerPath(orgId, projectSlug, reviewerId)}/sign-out`, {
    method: "POST",
    headers: actor(expectedActorId),
    body: "{}",
  });
  return mapOutcome(res, signOutResponseSchema);
}

/** Removing twice is harmless: a 404 after a lost response means it already happened. */
export async function removeReviewer(orgId: string, projectSlug: string, reviewerId: string, expectedActorId: string) {
  const res = await apiFetch(reviewerPath(orgId, projectSlug, reviewerId), {
    method: "DELETE",
    headers: actor(expectedActorId),
  });
  return mapOutcome(res, z.unknown());
}

// Client sign-in (public) ----------------------------------------------------------

/** `#invite=pf_rl_…` from the email; anything else is ignored. */
export function readReviewerInvite(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("invite")?.trim();
  return token && /^pf_rl_[A-Za-z0-9_-]{32}$/.test(token) ? token : null;
}

export async function openReviewerInvite(token: string) {
  // A 401 here is about the link, not a Pinforth session: never refresh.
  const res = await apiFetch("/api/v1/guest/reviewers/open", { method: "POST", body: JSON.stringify({ token }), retryOn401: false });
  return mapOutcome(res, reviewerLandingSchema);
}

/**
 * Only a normal web address carrying the handoff fragment is followed, so a
 * bad response can never send the client to `javascript:` or another page.
 */
export function isSafeSiteUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && /^#pf_handoff=pf_rh_[A-Za-z0-9_-]+$/.test(url.hash);
  } catch {
    return false;
  }
}

export async function openReviewerSite(token: string, environmentId: string) {
  const res = await apiFetch("/api/v1/guest/reviewers/handoff", {
    method: "POST",
    body: JSON.stringify({ token, environmentId }),
    retryOn401: false,
  });
  const outcome = mapOutcome(res, reviewerHandoffResultSchema);
  if (outcome.status === "success" && !isSafeSiteUrl(outcome.data.siteUrl)) {
    return { status: "unavailable", message: MALFORMED_MESSAGE } as const;
  }
  return outcome;
}

/** Always answers the same way, so it never reveals whether an email is invited. */
export async function requestReviewerLink(email: string) {
  const res = await apiFetch("/api/v1/guest/reviewers/link-request", {
    method: "POST",
    body: JSON.stringify({ email }),
    retryOn401: false,
  });
  return mapOutcome(res, z.unknown());
}
