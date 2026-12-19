"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { ApprovalRequestFacts } from "@/components/approvals/approval-request-view";
import { ClientSnapshot } from "@/components/approvals/client-snapshot";
import { ApproverDecisions } from "@/components/approvals/approver-decisions";
import { RequestActions } from "@/components/approvals/request-actions";
import { TeamSignoffDownload } from "@/components/approvals/team-signoff-download";
import { RequestComparison } from "@/components/approvals/request-comparison";
import { BackLink, IssuePageShell, LoadStateView } from "@/components/issues/issue-page-shell";
import { getApprovalRequest, type ApprovalRequestDetailResponse } from "@/lib/approvals/api";
import { useAuth } from "@/lib/auth/context";
import { loadIssueWorkspace, resolveLoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { canManageProjects } from "@/lib/organizations/organization-access";

const card = "space-y-4 rounded-xl border border-border bg-surface-raised p-5 shadow-xs";

export default function ApprovalRequestPage() {
  return (
    <IssuePageShell>
      {(organization, params) => <RequestSection organization={organization} projectSlug={params.projectSlug} />}
    </IssuePageShell>
  );
}

function RequestSection({ organization, projectSlug }: { organization: OrganizationSummary; projectSlug: string }) {
  const router = useRouter();
  const { requestId } = useParams<{ requestId: string }>();
  const { user, checkSignedInUser } = useAuth();
  const [notice, setNotice] = useState<string | null>(null);
  const base = `/w/${organization.slug}/projects/${projectSlug}`;

  const workspace = useGuardedLoad(`${organization.id}|${projectSlug}|${user?.id ?? "signed-out"}`, () => loadIssueWorkspace(organization.id, projectSlug));
  const detail = useGuardedLoad<ApprovalRequestDetailResponse>(`${organization.id}|${projectSlug}|${requestId}|${user?.id ?? "signed-out"}`, async () =>
    resolveLoadState(await getApprovalRequest(organization.id, projectSlug, requestId)),
  );

  const sessionOver = workspace.state.kind === "login" || detail.state.kind === "login";
  useEffect(() => {
    if (sessionOver) router.replace("/login");
  }, [sessionOver, router]);

  const releaseHref = `${base}/release`;
  if (workspace.state.kind !== "ready" || detail.state.kind !== "ready") {
    const state = workspace.state.kind !== "ready" ? workspace.state : detail.state;
    return (
      <LoadStateView state={state} what={workspace.state.kind !== "ready" ? "project" : "approval request"}
        backHref={releaseHref} backLabel="Back to release"
        onRetry={workspace.state.kind !== "ready" ? workspace.retry : detail.retry} />
    );
  }

  const { project, members } = workspace.state.data;
  const { request, comparison } = detail.state.data;
  const nameOf = (userId: string | null) => {
    const member = members?.find((item) => item.user.id === userId);
    if (!member) return "A former member";
    return member.user.name.trim() || "A member";
  };

  return (
    <div className="space-y-6">
      <BackLink href={`${releaseHref}?environment=${request.environment.id}`}>Back to release</BackLink>
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          {project.name} · {request.environment.name}
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          Approval of {request.deployment.label}
        </h1>
      </div>

      <p role="status" className="sr-only">{notice}</p>
      {notice ? <p className="text-sm text-muted-foreground">{notice}</p> : null}

      <section className={card}>
        <ApprovalRequestFacts request={request} nameOf={nameOf} />
        <ApproverDecisions orgId={organization.id} projectSlug={projectSlug} request={request}
          canManage={canManageProjects(organization.role)} meId={user?.id ?? null}
          onRecorded={(message) => { setNotice(message); detail.retry(); }}
          onLogin={() => router.replace("/login")} />
        <TeamSignoffDownload orgId={organization.id} projectSlug={projectSlug} requestId={request.id}
          open={request.status === "OPEN"} onLogin={() => router.replace("/login")} />
        {request.status === "OPEN" && canManageProjects(organization.role) ? (
          <RequestActions
            key={`${request.id}|${user?.id ?? "signed-out"}`}
            orgId={organization.id} projectSlug={projectSlug} request={request} meId={user?.id ?? null}
            onCheckActor={async () => (await checkSignedInUser())?.id ?? null}
            onChanged={(next) => {
              setNotice(next.status === "WITHDRAWN" ? "The request was withdrawn. Its link no longer works." : null);
              detail.update(detail.key, (current) => ({ ...current, request: next }));
            }}
            onStale={(message) => { setNotice(message); detail.retry(); }}
            onLogin={() => router.replace("/login")}
          />
        ) : null}
      </section>

      <section aria-labelledby="changes-heading" className={card}>
        <h2 id="changes-heading" className="text-base font-semibold text-foreground">Since it was sent</h2>
        <RequestComparison request={request} comparison={comparison} issuesHref={`${base}/issues`} />
      </section>

      <section aria-labelledby="client-copy-heading" className={card}>
        <div>
          <h2 id="client-copy-heading" className="text-base font-semibold text-foreground">What the client sees</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">Fixed when the request was sent.</p>
        </div>
        <ClientSnapshot snapshot={request.snapshot} />
      </section>
    </div>
  );
}
