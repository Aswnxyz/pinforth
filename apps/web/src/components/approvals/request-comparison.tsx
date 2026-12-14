import Link from "next/link";
import type { ApprovalComparison, ApprovalRequestDetail, ReadinessIssue } from "@/lib/approvals/api";
import { READINESS_GROUP_LABELS } from "@/lib/approvals/approval-values";
import { ISSUE_PRIORITY_LABELS, ISSUE_STATUS_LABELS, issueReference } from "@/lib/issues/labels";

const link =
  "font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

const describe = (issue: ReadinessIssue) =>
  `${READINESS_GROUP_LABELS[issue.group].title} · ${ISSUE_STATUS_LABELS[issue.status]}${issue.environmentId ? "" : " · no environment"}`;

function changedFields(before: ReadinessIssue, current: ReadinessIssue): string[] {
  const fields: string[] = [];
  if (before.title !== current.title) fields.push("title changed");
  if (before.priority !== current.priority) fields.push(`priority ${ISSUE_PRIORITY_LABELS[before.priority]} → ${ISSUE_PRIORITY_LABELS[current.priority]}`);
  if (before.status !== current.status) fields.push(`status ${ISSUE_STATUS_LABELS[before.status]} → ${ISSUE_STATUS_LABELS[current.status]}`);
  if (before.group !== current.group) fields.push(`readiness ${READINESS_GROUP_LABELS[before.group].title} → ${READINESS_GROUP_LABELS[current.group].title}`);
  const beforeVerification = before.latestAttempt?.verification;
  const currentVerification = current.latestAttempt?.verification;
  if (beforeVerification?.result !== currentVerification?.result || beforeVerification?.deploymentId !== currentVerification?.deploymentId) {
    fields.push(`verification ${beforeVerification ? `${beforeVerification.result} on ${beforeVerification.deploymentId}` : "none"} → ${currentVerification ? `${currentVerification.result} on ${currentVerification.deploymentId}` : "none"}`);
  }
  return fields;
}

/** What moved since the request was sent. The client's copy never changes. */
export function RequestComparison({
  request,
  comparison,
  issuesHref,
}: {
  request: ApprovalRequestDetail;
  comparison: ApprovalComparison;
  issuesHref: string;
}) {
  const { changedIssues, newIssues, removedIssues } = comparison;
  const changes = changedIssues.length + newIssues.length + removedIssues.length;

  return (
    <div className="space-y-3">
      {comparison.hasNewerDeployment ? (
        <p className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground">
          {comparison.latestDeployment.label} is newer and isn’t part of this request. Approval only covers {request.deployment.label}.
        </p>
      ) : null}

      {comparison.checklistChanged ? (
        <p className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground">
          The checklist has changed since this request was sent. The client still sees the original frozen snapshot.
        </p>
      ) : null}

      {changes === 0 ? (
        comparison.checklistChanged ? null : <p className="text-sm text-muted-foreground">Nothing has changed since it was sent.</p>
      ) : (
        <div className="space-y-2">
          <p className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground">
            {changes === 1 ? "1 issue changed" : `${changes} issues changed`} since this was sent. The client still sees the copy
            from when it was sent.
          </p>
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {changedIssues.map(({ before, current }) => (
              <Row key={current.id} issue={current} issuesHref={issuesHref}
                detail={`${describe(before)} → ${describe(current)}${changedFields(before, current).length ? ` · ${changedFields(before, current).join(", ")}` : ""}`} />
            ))}
            {newIssues.map((issue) => (
              <Row key={issue.id} issue={issue} issuesHref={issuesHref} detail={`New since sending · ${describe(issue)}`} />
            ))}
            {removedIssues.map((issue) => (
              <Row key={issue.id} issue={issue} issuesHref={issuesHref} detail="Deleted or moved to another environment" />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Row({ issue, issuesHref, detail }: { issue: ReadinessIssue; issuesHref: string; detail: string }) {
  return (
    <li className="px-3 py-2">
      <Link href={`${issuesHref}/${issue.number}`} className={`break-words ${link}`}>
        <span className="text-muted-foreground">{issueReference(issue.number)}</span> {issue.title}
      </Link>
      <span className="block text-xs text-muted-foreground">{detail}</span>
    </li>
  );
}
