"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ClientsSection } from "@/components/clients/clients-section";
import { BackLink, InlineLoading, IssuePageShell, LoadStateView } from "@/components/issues/issue-page-shell";
import { useAuth } from "@/lib/auth/context";
import { loadIssueWorkspace } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { canManageProjects } from "@/lib/organizations/organization-access";

export default function ClientsPage() {
  return (
    <IssuePageShell>
      {(organization, params) => (
        <ClientsPageBody key={`${organization.id}|${params.projectSlug}`} organization={organization} projectSlug={params.projectSlug} />
      )}
    </IssuePageShell>
  );
}

function ClientsPageBody({ organization, projectSlug }: { organization: OrganizationSummary; projectSlug: string }) {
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

  // The workspace gate signs people in first; the user can lag a render behind.
  if (!user) return <InlineLoading label="Loading…" />;

  const { project } = workspace.state.data;
  return (
    <div className="space-y-6">
      <BackLink href={projectHref}>Back to {project.name}</BackLink>
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{project.name} · Clients</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">Clients</h1>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          Clients you invite get one email. They open the website from it on any device, stay signed in for 30 days,
          and report problems with the Feedback button. They don’t need an account.
        </p>
      </div>
      <ClientsSection orgId={organization.id} project={project} projectHref={projectHref}
        canManage={canManageProjects(organization.role)} userId={user.id}
        onGone={workspace.retry} onLogin={() => router.replace("/login")} />
    </div>
  );
}
