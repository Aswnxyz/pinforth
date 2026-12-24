import { workspaceOverviewSchema, type OverviewCounts, type WorkspaceOverview } from "@pinforth/shared";
import { apiFetch } from "@/lib/auth/api";
import { HIGH_ISSUE_PRIORITIES, OPEN_ISSUE_STATUSES } from "@/lib/issues/api";
import type { LoadState } from "@/lib/issues/issue-loading";

/** The workspace overview: docs/contracts/team-and-integrations-v1.md §4. */

export type { OverviewCounts, WorkspaceOverview };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

export async function loadWorkspaceOverview(orgId: string): Promise<LoadState<WorkspaceOverview>> {
  const res = await apiFetch(`/api/v1/organizations/${encodeURIComponent(orgId)}/overview`, { method: "GET" });
  if (res.ok) {
    const parsed = workspaceOverviewSchema.safeParse(res.data);
    return parsed.success ? { kind: "ready", data: parsed.data } : { kind: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { kind: "login" };
  if (res.status === 403) return { kind: "forbidden", message: res.message };
  if (res.status === 404) return { kind: "not-found" };
  return { kind: "unavailable", message: res.message };
}

export type OverviewMetric = keyof OverviewCounts;

/** Where each number leads: a list holding exactly the issues it counts. */
export function overviewHref(orgSlug: string, projectSlug: string, metric: OverviewMetric): string {
  const project = `/w/${encodeURIComponent(orgSlug)}/projects/${encodeURIComponent(projectSlug)}`;
  const open = `status=${OPEN_ISSUE_STATUSES.join(",")}`;
  switch (metric) {
    case "awaitingApproval":
      return `${project}/release`;
    case "waitingForTest":
      return `${project}/issues?status=READY_FOR_VERIFICATION`;
    case "assignedToMe":
      return `${project}/issues?assignee=me&${open}`;
    case "highPriorityOpen":
      return `${project}/issues?${open}&priority=${HIGH_ISSUE_PRIORITIES.join(",")}`;
    case "open":
      return `${project}/issues?${open}`;
  }
}
