"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ApprovalLinkOnce } from "@/components/approvals/approval-link-once";
import { ApprovalRequestList } from "@/components/approvals/approval-request-list";
import { ReadinessPanel } from "@/components/approvals/readiness-panel";
import { ChecklistEditor } from "@/components/checklists/checklist-editor";
import { DeploymentChecklist } from "@/components/checklists/deployment-checklist";
import { RequestApprovalForm } from "@/components/approvals/request-approval-form";
import { useReleaseData } from "@/components/approvals/use-release-data";
import { BackLink, InlineLoading, IssuePageShell, LoadStateView } from "@/components/issues/issue-page-shell";
import { primaryButton } from "@/components/issues/verification/styles";
import { useEnvironmentDeployments } from "@/components/issues/verification/use-environment-deployments";
import { FormAlert } from "@/components/ui/form-alert";
import { SelectField } from "@/components/ui/select-field";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";
import type { ApprovalLinkEmailStatus, ApprovalLinkEntry, AnyFrozenApprovalSnapshot } from "@pinforth/shared";
import { useAuth } from "@/lib/auth/context";
import { formatDeploymentTime } from "@/lib/deployments/deployment-values";
import { loadIssueWorkspace } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { canManageProjects } from "@/lib/organizations/organization-access";
import type { ProjectDetail } from "@/lib/projects/api";

export default function ReleasePage() {
  return (
    <IssuePageShell>
      {(organization, params) => (
        <ReleaseSection key={`${organization.id}|${params.projectSlug}`} organization={organization} projectSlug={params.projectSlug} />
      )}
    </IssuePageShell>
  );
}

function ReleaseSection({ organization, projectSlug }: { organization: OrganizationSummary; projectSlug: string }) {
  const router = useRouter();
  const { user } = useAuth();
  const workspace = useGuardedLoad(`${organization.id}|${projectSlug}`, () => loadIssueWorkspace(organization.id, projectSlug));
  const projectHref = `/w/${organization.slug}/projects/${projectSlug}`;

  const sessionOver = workspace.state.kind === "login";
  useEffect(() => {
    if (sessionOver) router.replace("/login");
  }, [sessionOver, router]);

  if (workspace.state.kind !== "ready") {
    return (
      <LoadStateView state={workspace.state} what="project" backHref={`/w/${organization.slug}`}
        backLabel={`Back to ${organization.name}`} onRetry={workspace.retry} />
    );
  }

  const { project } = workspace.state.data;
  return (
    <div className="space-y-6">
      <BackLink href={projectHref}>Back to {project.name}</BackLink>
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{project.name} · Release</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">Release and approval</h1>
        <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
          Check what is verified on a version, then ask the client to approve that exact version.
        </p>
      </div>
      {project.environments.length === 0 ? (
        <p className="rounded-xl border border-border bg-surface-raised p-5 text-sm text-muted-foreground shadow-xs">
          Add an environment to the project and record a deployment on it first.{" "}
          <Link href={projectHref} className="font-medium text-foreground underline underline-offset-4">Go to the project</Link>
        </p>
      ) : (
        <EnvironmentRelease key={user?.id ?? "signed-out"} organization={organization} project={project} />
      )}
    </div>
  );
}

function EnvironmentRelease({ organization, project }: { organization: OrganizationSummary; project: ProjectDetail }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { user, checkSignedInUser } = useAuth();
  const requested = searchParams.get("environment");
  const [environmentId, setEnvironmentId] = useState(
    project.environments.find((environment) => environment.id === requested)?.id ?? project.environments[0].id,
  );
  const [chosenDeploymentId, setDeploymentId] = useState<string | null>(null);
  const [mode, setMode] = useState<"view" | "form" | {
    request: ApprovalRequestDetail;
    link: string | null;
    linkEmail: ApprovalLinkEmailStatus | null;
    links: ApprovalLinkEntry[];
    provisionalSnapshot: AnyFrozenApprovalSnapshot | null;
  }>("view");
  const [notice, setNotice] = useState<string | null>(null);
  // Bumped when checklist items change, so the version's checklist re-reads.
  const [checklistVersion, setChecklistVersion] = useState(0);

  const deployments = useEnvironmentDeployments(organization.id, project.slug, environmentId);
  const options = deployments.state.kind === "ready" ? deployments.state.data : [];
  const deploymentId = options.find((item) => item.id === chosenDeploymentId)?.id ?? options[0]?.id ?? null;
  const data = useReleaseData(organization.id, project.slug, environmentId, deploymentId);
  const canManage = canManageProjects(organization.role);
  const base = `/w/${organization.slug}/projects/${project.slug}`;
  const requestHref = (id: string) => `${base}/release/requests/${id}`;

  const sessionOver = [deployments.state, data.readiness.state, data.requests.state, data.openRequests].some((state) => state.kind === "login");
  useEffect(() => {
    if (sessionOver) router.replace("/login");
  }, [sessionOver, router]);

  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    if (pathname === `${base}/release`) void data.refresh();
  }, [pathname, base, data]);

  function choose(change: () => void) {
    change();
    setMode("view");
    setNotice(null);
  }

  const readiness = data.readiness.state.kind === "ready" ? data.readiness.state.data : null;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 rounded-xl border border-border bg-surface-raised p-5 shadow-xs sm:grid-cols-2">
        <SelectField label="Environment" name="environmentId" value={environmentId}
          disabled={mode !== "view"}
          options={project.environments.map((environment) => ({ value: environment.id, label: environment.name }))}
          onChange={(id) => choose(() => { setEnvironmentId(id); setDeploymentId(null); })} />
        {options.length > 0 ? (
          <SelectField label="Version" name="deploymentId" value={deploymentId ?? ""} disabled={mode !== "view"}
            hint="Newest first."
            options={options.map((item) => ({ value: item.id, label: `${item.label} · ${formatDeploymentTime(item.createdAt)}` }))}
            onChange={(id) => choose(() => setDeploymentId(id))} />
        ) : null}
      </div>

      {/* Always rendered so the announcement isn't lost; the visible copy is separate. */}
      <p role="status" className="sr-only">{notice}</p>
      {notice ? <p className="text-sm text-muted-foreground">{notice}</p> : null}

      <section className="space-y-4 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
        {deployments.state.kind === "loading" ? (
          <InlineLoading label="Loading versions…" />
        ) : deployments.state.kind === "unavailable" ? (
          <RetryAlert message="We couldn’t load the versions on this environment." onRetry={deployments.retry} />
        ) : options.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No deployments recorded on this environment yet. Record one on the project page first.
          </p>
        ) : typeof mode === "object" ? (
          <ApprovalLinkOnce request={mode.request} link={mode.link} linkEmail={mode.linkEmail} links={mode.links} provisionalSnapshot={mode.provisionalSnapshot} requestHref={requestHref(mode.request.id)}
            onDone={() => setMode("view")} />
        ) : !readiness ? (
          data.readiness.state.kind === "unavailable" || data.readiness.state.kind === "forbidden" || data.readiness.state.kind === "not-found" ? (
            <RetryAlert message="We couldn’t check the readiness of this version." onRetry={data.readiness.retry} />
          ) : (
            <InlineLoading label="Checking readiness…" />
          )
        ) : mode === "form" ? (
          data.openRequests.kind !== "ready" ? (
            data.openRequests.kind === "loading" ? <InlineLoading label="Checking for an open request…" /> : (
              <RetryAlert message="We couldn’t confirm whether this environment already has an open request. Try again before creating another." onRetry={data.retryOpenRequests} />
            )
          ) : (
            <RequestApprovalForm
              key={`${user?.id ?? "signed-out"}|${environmentId}|${deploymentId}`}
              orgId={organization.id} projectSlug={project.slug} projectName={project.name}
              readiness={readiness} openRequest={data.openRequest} meId={user?.id ?? null} refreshing={data.refreshing}
              onCheckActor={async () => (await checkSignedInUser())?.id ?? null}
              onCreated={(created) => { setMode(created); void data.refresh(); }}
              onCancel={() => setMode("view")}
              onStale={(message) => { setNotice(message); void data.refresh(); }}
              onLogin={() => router.replace("/login")}
            />
          )
        ) : (
          <>
            <ReadinessPanel readiness={readiness} issuesHref={`${base}/issues`} />
            <DeploymentChecklist
              key={`${readiness.deployment.id}|${checklistVersion}`}
              orgId={organization.id} projectSlug={project.slug} environmentId={environmentId}
              deployment={{ id: readiness.deployment.id, label: readiness.deployment.label }}
              otherDeployments={options.filter((item) => item.id !== readiness.deployment.id).map(({ id, label }) => ({ id, label }))}
              onChanged={() => void data.refresh()}
            />
            {canManage ? (
              <ChecklistEditor orgId={organization.id} projectSlug={project.slug}
                onChanged={() => { setChecklistVersion((version) => version + 1); void data.refresh(); }} />
            ) : null}
            {canManage ? (
              <button type="button" onClick={() => setMode("form")} className={primaryButton}>
                Ask the client to approve {readiness.deployment.label}
              </button>
            ) : (
              <p className="text-xs text-muted-foreground">Owners and admins can ask the client to approve a version.</p>
            )}
          </>
        )}
      </section>

      <section aria-labelledby="requests-heading" className="space-y-3">
        <h2 id="requests-heading" className="text-lg font-semibold tracking-tight text-foreground">Approval requests</h2>
        {data.requests.state.kind === "ready" ? (
          <>
            <ApprovalRequestList requests={data.requests.state.data.requests} requestHref={requestHref} />
            {data.requests.state.data.nextCursor ? (
              <div className="space-y-2">
                {data.moreError ? <RetryAlert message={data.moreError} onRetry={() => void data.loadMore()} /> : null}
                <button type="button" disabled={data.loadingMore} onClick={() => void data.loadMore()} className={primaryButton}>
                  {data.loadingMore ? "Loading requests…" : "Load more"}
                </button>
              </div>
            ) : null}
          </>
        ) : data.requests.state.kind === "loading" || data.requests.state.kind === "login" ? (
          <InlineLoading label="Loading requests…" />
        ) : (
          <RetryAlert message="We couldn’t load the approval requests." onRetry={data.requests.retry} />
        )}
      </section>
    </div>
  );
}

function RetryAlert({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="space-y-3">
      <FormAlert>{message}</FormAlert>
      <button type="button" onClick={onRetry} className={primaryButton}>Try again</button>
    </div>
  );
}
