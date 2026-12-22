"use client";

import Link from "next/link";
import { formatDeploymentTime } from "@/lib/deployments/deployment-values";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import { loadWorkspaceOverview, overviewHref, type OverviewMetric } from "@/lib/organizations/overview-api";

const METRICS: readonly { key: OverviewMetric; label: string }[] = [
  { key: "open", label: "Open issues" },
  { key: "highPriorityOpen", label: "High priority" },
  { key: "waitingForTest", label: "Waiting for test" },
  { key: "awaitingApproval", label: "Awaiting approval" },
  { key: "assignedToMe", label: "Assigned to me" },
];

const numberLink =
  "font-medium tabular-nums text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** Totals across the workspace's projects, and each project's numbers (team-and-integrations-v1 §5). */
export function WorkspaceOverview({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const overview = useGuardedLoad(orgId, () => loadWorkspaceOverview(orgId));
  const { state } = overview;

  if (state.kind === "loading" || state.kind === "login") {
    return <p role="status" className="text-sm text-muted-foreground">Loading the workspace overview…</p>;
  }
  if (state.kind !== "ready") {
    return (
      <p className="text-sm text-muted-foreground">
        Couldn’t load the workspace overview.{" "}
        <button type="button" onClick={overview.retry} className={`${numberLink} text-accent`}>Try again</button>
      </p>
    );
  }

  const { totals, projects } = state.data;
  return (
    <section aria-labelledby="overview-heading" className="space-y-4">
      <h2 id="overview-heading" className="text-base font-semibold text-foreground">Overview</h2>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
        {METRICS.map((metric) => (
          <div key={metric.key} className="rounded-lg border border-border bg-surface-raised p-3 shadow-xs">
            <dt className="text-xs font-medium text-muted-foreground">{metric.label}</dt>
            <dd className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{totals[metric.key]}</dd>
          </div>
        ))}
      </dl>

      {projects.length === 0 ? (
        <p className="text-sm text-muted-foreground">No projects yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-surface-raised shadow-xs">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <caption className="sr-only">Numbers for each project</caption>
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Project</th>
                {METRICS.map((metric) => (
                  <th key={metric.key} scope="col" className="px-3 py-2 text-right font-medium">{metric.label}</th>
                ))}
                <th scope="col" className="px-3 py-2 font-medium">Latest deployment</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {projects.map((project) => (
                <tr key={project.id}>
                  <th scope="row" className="max-w-48 truncate px-3 py-2 font-medium">
                    <Link href={`/w/${orgSlug}/projects/${project.slug}`} className={numberLink}>{project.name}</Link>
                  </th>
                  {METRICS.map((metric) => (
                    <td key={metric.key} className="px-3 py-2 text-right">
                      <Link
                        href={overviewHref(orgSlug, project.slug, metric.key)}
                        aria-label={`${project.name}: ${metric.label}, ${project[metric.key]}`}
                        className={numberLink}
                      >
                        {project[metric.key]}
                      </Link>
                    </td>
                  ))}
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {project.latestDeployment ? (
                      <>
                        <span className="font-mono font-semibold text-foreground">{project.latestDeployment.label}</span>{" "}
                        on {project.latestDeployment.environmentName} · {formatDeploymentTime(project.latestDeployment.createdAt)}
                      </>
                    ) : (
                      "None yet"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
