import Link from "next/link";
import type { ApprovalRequestSummary } from "@/lib/approvals/api";
import {
  formatDateTime,
  isExpired,
  REQUEST_STATUS_LABELS,
  REQUEST_STATUS_TONES,
} from "@/lib/approvals/approval-values";

export const statusChip = "inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium";

/** Requests on one environment, newest first. */
export function ApprovalRequestList({
  requests,
  requestHref,
}: {
  requests: readonly ApprovalRequestSummary[];
  requestHref: (id: string) => string;
}) {
  if (requests.length === 0) {
    return <p className="text-sm text-muted-foreground">No approval requests on this environment yet.</p>;
  }

  return (
    <ul className="divide-y divide-border rounded-md border border-border">
      {requests.map((request) => (
        <li key={request.id}>
          <Link
            href={requestHref(request.id)}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            <span className="min-w-0 flex-1">
              <span className="font-medium text-foreground">{request.deployment.label}</span>
              <span className="text-muted-foreground"> · {request.approverName} · {formatDateTime(request.createdAt)}</span>
            </span>
            {request.status === "OPEN" && isExpired(request.expiresAt) ? (
              <span className={`${statusChip} border-border bg-surface-muted text-muted-foreground`}>Link expired</span>
            ) : null}
            <span className={`${statusChip} ${REQUEST_STATUS_TONES[request.status]}`}>
              {REQUEST_STATUS_LABELS[request.status]}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
