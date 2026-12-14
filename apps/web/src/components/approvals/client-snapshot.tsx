import type { AnyFrozenApprovalSnapshot } from "@pinforth/shared";
import { CLIENT_STATE_LABELS, CLIENT_STATE_TONES, formatDateTime, type ClientState } from "@/lib/approvals/approval-values";

const STATE_ORDER: ClientState[] = ["VERIFIED", "NEEDS_RETEST", "WAITING_FOR_RETEST", "OPEN", "CLOSED"];

/**
 * What a client is asked to approve: the frozen copy, never live data. Used
 * for the team's preview and, unchanged, on the client's own page.
 */
export function ClientSnapshot({
  snapshot,
  headingLevel = 3,
}: {
  snapshot: AnyFrozenApprovalSnapshot;
  headingLevel?: 2 | 3;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const ChecklistHeading = headingLevel === 2 ? "h3" : "h4";
  const counts = STATE_ORDER.map((state) => ({
    state,
    count: snapshot.issues.filter((issue) => issue.state === state).length,
  })).filter((row) => row.count > 0);

  return (
    <div className="space-y-4">
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          {snapshot.projectName} · {snapshot.environmentName}
        </p>
        <Heading className="mt-1 text-lg font-semibold text-foreground">Version {snapshot.deployment.label}</Heading>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Recorded {formatDateTime(snapshot.deployment.recordedAt)}
        </p>
        {snapshot.deployment.url ? (
          <a
            href={snapshot.deployment.url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-block break-all text-sm font-medium text-foreground underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Open this version<span className="sr-only"> (opens in a new tab)</span>
          </a>
        ) : null}
      </div>

      {snapshot.message ? (
        <p className="whitespace-pre-wrap rounded-md border border-border bg-surface-muted px-3 py-2 text-sm leading-6 text-foreground">
          {snapshot.message}
        </p>
      ) : null}

      {snapshot.hasBlockers ? (
        <p className="rounded-md border border-status-blocked/40 bg-status-blocked/10 px-3 py-2 text-sm leading-6 text-status-blocked-foreground">
          {snapshot.version === 2
            ? "Some release checks or fixes are still outstanding for this version."
            : "Some important issues are still open in this version."} The team chose to ask for your decision anyway.
        </p>
      ) : null}

      {snapshot.issues.length === 0 ? (
        <p className="text-sm text-muted-foreground">No issues are listed for this version.</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {counts.map((row) => `${row.count} ${CLIENT_STATE_LABELS[row.state].toLowerCase()}`).join(" · ")}
          </p>
          <ul className="divide-y divide-border rounded-md border border-border">
            {snapshot.issues.map((issue) => (
              <li key={issue.number} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-sm">
                <span className="min-w-0 flex-1 break-words text-foreground">
                  <span className="text-muted-foreground">#{issue.number}</span> {issue.title}
                </span>
                <span className={`inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-xs font-medium ${CLIENT_STATE_TONES[issue.state]}`}>
                  {CLIENT_STATE_LABELS[issue.state]}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      {snapshot.version === 2 ? (
        <div className="space-y-2">
          <ChecklistHeading className="text-sm font-semibold text-foreground">Release checklist</ChecklistHeading>
          {snapshot.checklist.length > 0 ? (
            <ul className="divide-y divide-border rounded-md border border-border">
              {snapshot.checklist.map(({ title, done }, index) => (
                <li key={index} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-sm">
                  <span className="min-w-0 flex-1 break-words text-foreground">{title}</span>
                  <span className="shrink-0 text-muted-foreground">{done ? "Completed" : "Not completed"}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">No checklist items are listed for this version.</p>}
        </div>
      ) : null}
    </div>
  );
}
