"use client";

import { useRef, useState } from "react";
import {
  getReadiness,
  listApprovalRequests,
  type ApprovalRequestSummary,
  type ReadinessResponse,
} from "@/lib/approvals/api";
import { resolveLoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

type ApprovalHistory = { requests: ApprovalRequestSummary[]; nextCursor: string | null };

/** Readiness plus paginated history and independent discovery of the OPEN request. */
export function useReleaseData(orgId: string, projectSlug: string, environmentId: string | null, deploymentId: string | null) {
  const base = `${orgId}|${projectSlug}|${environmentId}`;
  const readiness = useGuardedLoad<ReadinessResponse | null>(`${base}|${deploymentId}`, async () =>
    environmentId && deploymentId
      ? resolveLoadState(await getReadiness(orgId, projectSlug, environmentId, deploymentId))
      : { kind: "ready", data: null },
  );
  const requests = useGuardedLoad<ApprovalHistory>(base, async () => {
    if (!environmentId) return { kind: "ready", data: { requests: [], nextCursor: null } };
    const state = resolveLoadState(await listApprovalRequests(orgId, projectSlug, { environmentId }));
    return state.kind === "ready"
      ? { kind: "ready", data: { requests: state.data.requests, nextCursor: state.data.nextCursor } }
      : state;
  });
  const openRequests = useGuardedLoad<ApprovalRequestSummary | null>(`${base}|open`, async () => {
    if (!environmentId) return { kind: "ready", data: null };
    const state = resolveLoadState(await listApprovalRequests(orgId, projectSlug, { environmentId, status: "OPEN", limit: "1" }));
    return state.kind === "ready" ? { kind: "ready", data: state.data.requests[0] ?? null } : state;
  });
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMoreState, setLoadingMoreState] = useState<string | null>(null);
  const [moreErrorState, setMoreErrorState] = useState<{ key: string; message: string } | null>(null);
  const moreBusy = useRef<string | null>(null);

  async function refresh() {
    if (!environmentId || refreshing) return;
    setRefreshing(true);
    requests.guard.start();
    const readinessKey = readiness.key;
    const requestsKey = requests.key;
    const openKey = openRequests.key;
    const [nextReadiness, nextRequests, nextOpen] = await Promise.all([
      deploymentId ? getReadiness(orgId, projectSlug, environmentId, deploymentId) : null,
      listApprovalRequests(orgId, projectSlug, { environmentId }),
      listApprovalRequests(orgId, projectSlug, { environmentId, status: "OPEN", limit: "1" }),
    ]);
    setRefreshing(false);

    if (nextReadiness?.status === "success") readiness.update(readinessKey, () => nextReadiness.data);
    else if (nextReadiness) readiness.retry();
    if (nextRequests.status === "success") {
      requests.update(requestsKey, () => ({ requests: nextRequests.data.requests, nextCursor: nextRequests.data.nextCursor }));
      setMoreErrorState(null);
    } else requests.retry();
    if (nextOpen.status === "success") openRequests.update(openKey, () => nextOpen.data.requests[0] ?? null);
    else openRequests.retry();
  }

  async function loadMore() {
    const page = requests.state.kind === "ready" ? requests.state.data : null;
    const key = requests.key;
    if (!environmentId || !page?.nextCursor || moreBusy.current === key) return;
    moreBusy.current = key;
    setLoadingMoreState(key);
    setMoreErrorState(null);
    const token = requests.guard.start();
    const outcome = await listApprovalRequests(orgId, projectSlug, { environmentId, cursor: page.nextCursor });
    const isCurrent = requests.guard.accept(token) && requests.key === key;
    if (moreBusy.current === key) moreBusy.current = null;
    if (!isCurrent) {
      setLoadingMoreState((current) => current === key ? null : current);
      return;
    }
    setLoadingMoreState(null);
    if (outcome.status !== "success") {
      setMoreErrorState({ key, message: outcome.status === "unavailable" ? outcome.message : "We couldn’t load more approval requests." });
      return;
    }
    requests.update(key, (current) => {
      const seen = new Set(current.requests.map((request) => request.id));
      const appended = outcome.data.requests.filter((request) => !seen.has(request.id));
      return { requests: [...current.requests, ...appended], nextCursor: outcome.data.nextCursor };
    });
  }

  const openRequest = openRequests.state.kind === "ready" ? openRequests.state.data : null;

  return {
    readiness,
    requests,
    openRequest,
    openRequests: openRequests.state,
    retryOpenRequests: openRequests.retry,
    refresh,
    refreshing,
    loadMore,
    loadingMore: loadingMoreState === requests.key,
    moreError: moreErrorState?.key === requests.key ? moreErrorState.message : null,
  };
}
