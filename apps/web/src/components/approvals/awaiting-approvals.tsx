"use client";

import Link from "next/link";
import { getApprovalCount } from "@/lib/approvals/api";
import { resolveLoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

/**
 * Open approval requests across the workspace's projects, expired links
 * included: they still wait on the client or on the team to act.
 */
export function AwaitingApprovals({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const count = useGuardedLoad(orgId, async () => resolveLoadState(await getApprovalCount(orgId)));

  // A failed or pending count isn't worth a panel; the projects are one click away.
  if (count.state.kind !== "ready") return null;
  const awaiting = count.state.data.awaitingApprovalCount;

  return (
    <section aria-labelledby="awaiting-approval-heading" className="rounded-xl border border-border bg-surface-raised p-6 shadow-xs">
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Client approval</p>
      <h2 id="awaiting-approval-heading" className="mt-1 text-base font-semibold text-foreground">
        {awaiting === 0
          ? "No releases are waiting for approval"
          : awaiting === 1
            ? "1 release is waiting for approval"
            : `${awaiting} releases are waiting for approval`}
      </h2>
      <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
        {awaiting === 0
          ? "Ask a client to approve a version from a project’s Release page."
          : "Open requests, including ones whose link has expired. Find them on each project’s Release page."}
      </p>
      {awaiting > 0 ? (
        <Link
          href={`/w/${orgSlug}/projects`}
          className="mt-4 inline-block text-sm font-medium text-foreground underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          View projects
        </Link>
      ) : null}
    </section>
  );
}
