import type { EnvironmentWidgetStatus, ReviewerInviteEmailStatus, ReviewerSummary } from "@pinforth/shared";
import { formatDeploymentTime } from "@/lib/deployments/deployment-values";
import type { Environment } from "@/lib/projects/api";
import { activeRoundFor } from "@/lib/review-rounds/environment-round";
import type { ReviewRound } from "@/lib/review-rounds/api";

/** Older than this, the script has probably been removed or blocked. */
const STALE_WIDGET_MS = 7 * 24 * 60 * 60 * 1000;

export type WidgetState = "unknown" | "missing" | "stale" | "active";

/** `undefined` means the API didn't say, which is not the same as "not installed". */
export function widgetState(widget: EnvironmentWidgetStatus | undefined, now = Date.now()): WidgetState {
  if (widget === undefined) return "unknown";
  if (widget === null) return "missing";
  return now - Date.parse(widget.lastSeenAt) > STALE_WIDGET_MS ? "stale" : "active";
}

export function widgetStatusLine(widget: EnvironmentWidgetStatus | undefined, now = Date.now()): string | null {
  switch (widgetState(widget, now)) {
    case "unknown":
      return null;
    case "missing":
      return "Widget not detected yet";
    case "stale":
      return `Widget not seen since ${formatDeploymentTime((widget as NonNullable<EnvironmentWidgetStatus>).lastSeenAt)}`;
    case "active":
      return `Widget active · last seen ${formatDeploymentTime((widget as NonNullable<EnvironmentWidgetStatus>).lastSeenAt)}`;
  }
}

/** Only a site where the widget was never seen, or not for a week, needs a warning. */
export const widgetNeedsAttention = (widget: EnvironmentWidgetStatus | undefined, now = Date.now()) =>
  ["missing", "stale"].includes(widgetState(widget, now));

export function reviewerName(reviewer: Pick<ReviewerSummary, "name" | "email">): string {
  return reviewer.name ?? reviewer.email;
}

export function reviewerStatusLine(reviewer: ReviewerSummary): string {
  switch (reviewer.status) {
    case "INVITED":
      return "Invited · hasn’t opened the site yet";
    case "REMOVED":
      return "Removed";
    case "ACTIVE": {
      const devices = reviewer.activeDevices === 1 ? "1 device" : `${reviewer.activeDevices} devices`;
      const seen = reviewer.lastSeenAt ? ` · last seen ${formatDeploymentTime(reviewer.lastSeenAt)}` : "";
      return `Signed in on ${devices}${seen}`;
    }
  }
}

/** Active reviewers first (newest invite first), removed ones after. */
export function sortReviewers(reviewers: readonly ReviewerSummary[]): ReviewerSummary[] {
  const removed = (reviewer: ReviewerSummary) => (reviewer.status === "REMOVED" ? 1 : 0);
  return [...reviewers].sort((a, b) => removed(a) - removed(b) || b.invitedAt.localeCompare(a.invitedAt));
}

/** Environments a client can be sent to: the ones with a website address. */
export const reviewableEnvironments = (environments: readonly Environment[]) =>
  environments.filter((environment) => environment.url.trim() !== "");

/**
 * Pre-selected in the invite form: environments with an active review round,
 * or, when there are none, the first one with a website address.
 */
export function defaultOpenEnvironmentIds(environments: readonly Environment[], rounds: readonly ReviewRound[]): string[] {
  const reviewable = reviewableEnvironments(environments);
  const open = reviewable.filter((environment) => activeRoundFor(rounds, environment.id)).map((environment) => environment.id);
  if (open.length > 0) return open;
  return reviewable[0] ? [reviewable[0].id] : [];
}

export const hasOpenReview = (environments: readonly Environment[], rounds: readonly ReviewRound[]) =>
  environments.some((environment) => activeRoundFor(rounds, environment.id));

export function inviteEmailLine(status: ReviewerInviteEmailStatus, email: string): string {
  switch (status) {
    case "SENT":
      return `We emailed the invite to ${email}.`;
    case "FAILED":
      return `The invite email to ${email} couldn’t be sent. Share the link below another way, or try again later.`;
    case "RATE_LIMITED":
      return "Too many invite emails were sent recently, so this one wasn’t emailed. Share the link below instead.";
  }
}
