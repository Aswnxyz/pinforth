import Link from "next/link";
import { readinessGroups, type ReadinessGroup } from "@pinforth/shared";
import type { ReadinessIssue, ReadinessResponse } from "@/lib/approvals/api";
import { formatDateTime, READINESS_GROUP_LABELS } from "@/lib/approvals/approval-values";
import { ISSUE_PRIORITY_LABELS, ISSUE_PRIORITY_TONES, ISSUE_STATUS_LABELS, issueReference } from "@/lib/issues/labels";

const chip = "inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium";
const blockerTone = "border-status-blocked/40 bg-status-blocked/10 text-status-blocked-foreground";
const link =
  "font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** Where a version stands: what is verified on it, what isn't, and what blocks it. */
export function ReadinessPanel({ readiness, issuesHref }: { readiness: ReadinessResponse; issuesHref: string }) {
  const { deployment, latestDeployment, counts, totalBlockingIssues, blockingIssues, unscopedIssues, checklist } = readiness;
  const missingRequired = checklist?.entries.filter(({ item, checked }) => item.required && !checked) ?? [];
  const total = readinessGroups.reduce((sum, group) => sum + counts[group], 0);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-foreground">Readiness of {deployment.label}</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">Checked {formatDateTime(readiness.calculatedAt)}</p>
      </div>

      {readiness.hasNewerDeployment ? (
        <p className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground">
          {latestDeployment.label} is newer than {deployment.label}. Approval only ever covers the version you send.
        </p>
      ) : null}

      {totalBlockingIssues > 0 ? (
        <div className={`rounded-md border px-3 py-2.5 text-sm ${blockerTone}`}>
          <p className="font-semibold">
            {totalBlockingIssues === 1 ? "1 blocking issue" : `${totalBlockingIssues} blocking issues`}
          </p>
          <p className="mt-0.5">High or critical issues that aren’t verified on this version.</p>
          <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
            {blockingIssues.map((issue) => (
              <li key={issue.id}>
                <Link href={`${issuesHref}/${issue.number}`} className={link}>
                  {issueReference(issue.number)}
                </Link>
                {issue.environmentId === null ? " (no environment)" : null}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No blocking issues.</p>
      )}

      {checklist ? (
        <section className="space-y-1 rounded-md border border-border px-3 py-2.5 text-sm">
          <h3 className="font-semibold text-foreground">Release checklist</h3>
          <p className="text-muted-foreground">
            {checklist.total} checklist {checklist.total === 1 ? "item" : "items"} · {checklist.checked} completed ·{" "}
            {checklist.missingRequired} required remaining
          </p>
          {missingRequired.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-foreground">
              {missingRequired.map(({ item }) => <li key={item.id}>{item.title}</li>)}
            </ul>
          ) : null}
        </section>
      ) : null}

      {total === 0 ? (
        <p className="text-sm text-muted-foreground">No issues are linked to {readiness.environment.name} yet.</p>
      ) : (
        readinessGroups.map((group) =>
          counts[group] > 0 ? (
            <IssueGroup key={group} group={group} issues={readiness.groups[group]} issuesHref={issuesHref} />
          ) : null,
        )
      )}

      {unscopedIssues.length > 0 ? (
        <details className="rounded-md border border-border">
          <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-accent">
            Issues with no environment ({unscopedIssues.length})
          </summary>
          <p className="px-3 text-xs text-muted-foreground">
            Not part of any request. Blocking ones still count. Set their environment to include them.
          </p>
          <IssueRows issues={unscopedIssues} issuesHref={issuesHref} />
        </details>
      ) : null}
    </div>
  );
}

function IssueGroup({ group, issues, issuesHref }: { group: ReadinessGroup; issues: ReadinessIssue[]; issuesHref: string }) {
  const label = READINESS_GROUP_LABELS[group];
  return (
    <section aria-label={label.title} className="rounded-md border border-border">
      <div className="px-3 pt-2.5">
        <h3 className="text-sm font-semibold text-foreground">
          {label.title} <span className="font-normal text-muted-foreground">({issues.length})</span>
        </h3>
        <p className="text-xs text-muted-foreground">{label.hint}</p>
      </div>
      <IssueRows issues={issues} issuesHref={issuesHref} />
    </section>
  );
}

function IssueRows({ issues, issuesHref }: { issues: ReadinessIssue[]; issuesHref: string }) {
  return (
    <ul className="divide-y divide-border">
      {issues.map((issue) => (
        <li key={issue.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
          <Link href={`${issuesHref}/${issue.number}`} className={`min-w-0 flex-1 basis-48 break-words ${link}`}>
            <span className="text-muted-foreground">{issueReference(issue.number)}</span> {issue.title}
          </Link>
          <span className="text-xs text-muted-foreground">{deploymentStatusLabel(issue)}</span>
          <span className={`${chip} ${ISSUE_PRIORITY_TONES[issue.priority]}`}>{ISSUE_PRIORITY_LABELS[issue.priority]}</span>
          {issue.blocking ? <span className={`${chip} ${blockerTone}`}>Blocking</span> : null}
        </li>
      ))}
    </ul>
  );
}

function deploymentStatusLabel(issue: ReadinessIssue): string {
  if (issue.group === "NEEDS_REVERIFICATION") {
    return issue.status === "VERIFIED" || (issue.status === "CLOSED" && issue.closeReason === "RESOLVED")
      ? "Verified on another version"
      : "Retest required on this version";
  }
  if (issue.group === "AWAITING_VERIFICATION") return "Fix submitted; retest not started";
  return ISSUE_STATUS_LABELS[issue.status];
}
