"use client";

import { useState } from "react";
import { getReadiness, listApprovalRequests, type ApprovalRequestSummary, type ReadinessResponse } from "@/lib/approvals/api";
import { resolveLoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

/**
 * Readiness of one deployment and the requests on its environment. `refresh`
 * re-reads both in place, so an open form keeps what was typed while they load.
 */
export function useReleaseData(orgId: string, projectSlug: string, environmentId: string | null, deploymentId: string | null) {
  const base = `${orgId}|${projectSlug}|${environmentId}`;
  const readiness = useGuardedLoad<ReadinessResponse | null>(`${base}|${deploymentId}`, async () =>
    environmentId && deploymentId
      ? resolveLoadState(await getReadiness(orgId, projectSlug, environmentId, deploymentId))
      : { kind: "ready", data: null },
  );
  const requests = useGuardedLoad<ApprovalRequestSummary[]>(base, async () => {
    if (!environmentId) return { kind: "ready", data: [] };
    const state = resolveLoadState(await listApprovalRequests(orgId, projectSlug, { environmentId }));
    return state.kind === "ready" ? { kind: "ready", data: state.data.requests } : state;
  });
  const [refreshing, setRefreshing] = useState(false);

  async function refresh() {
    if (!environmentId || refreshing) return;
    setRefreshing(true);
    const readinessKey = readiness.key;
    const requestsKey = requests.key;
    const [nextReadiness, nextRequests] = await Promise.all([
      deploymentId ? getReadiness(orgId, projectSlug, environmentId, deploymentId) : null,
      listApprovalRequests(orgId, projectSlug, { environmentId }),
    ]);
    setRefreshing(false);

    // A failed re-read falls back to a full load, which shows its own state.
    if (nextReadiness?.status === "success") readiness.update(readinessKey, () => nextReadiness.data);
    else if (nextReadiness) readiness.retry();
    if (nextRequests.status === "success") requests.update(requestsKey, () => nextRequests.data.requests);
    else requests.retry();
  }

  const openRequest = requests.state.kind === "ready"
    ? requests.state.data.find((request) => request.status === "OPEN") ?? null
    : null;

  return { readiness, requests, openRequest, refresh, refreshing };
}
