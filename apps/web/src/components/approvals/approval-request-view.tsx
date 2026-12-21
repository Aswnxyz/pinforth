import type { ReactNode } from "react";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";
import { formatDateTime, isExpired, REQUEST_STATUS_LABELS, REQUEST_STATUS_TONES } from "@/lib/approvals/approval-values";
import { statusChip } from "./approval-request-list";

/** The record of one request: who was asked, about what, and what they decided. */
export function ApprovalRequestFacts({
  request,
  nameOf,
}: {
  request: ApprovalRequestDetail;
  /** A member's name from their account id; null when unknown or removed. */
  nameOf: (userId: string | null) => string;
}) {
  const expired = isExpired(request.expiresAt);
  // With per-approver records, the approver list below shows decisions instead.
  const perApprover = (request.approvers?.length ?? 0) > 0;
  const decision = perApprover ? null : request.decision;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`${statusChip} ${REQUEST_STATUS_TONES[request.status]}`}>{REQUEST_STATUS_LABELS[request.status]}</span>
        {request.status === "OPEN" && expired ? (
          <span className={`${statusChip} border-border bg-surface-muted text-muted-foreground`}>Link expired</span>
        ) : null}
      </div>

      {decision ? (
        <div className={`rounded-md border px-3 py-2.5 text-sm ${REQUEST_STATUS_TONES[decision.decision]}`}>
          <p className="font-semibold">
            {decision.decision === "APPROVED" ? "Approved" : "Changes requested"} by {decision.confirmedName} ·{" "}
            {formatDateTime(decision.createdAt)}
          </p>
          <p className="mt-0.5">Confirmed as {decision.confirmedEmail}, for {request.deployment.label} only.</p>
          {decision.note ? <p className="mt-2 whitespace-pre-wrap text-foreground">{decision.note}</p> : null}
        </div>
      ) : null}

      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <Fact term="Version">{request.deployment.label} on {request.environment.name}</Fact>
        {perApprover ? null : <Fact term="Approver">{request.approverName} · {request.approverEmail}</Fact>}
        <Fact term="Sent">{formatDateTime(request.createdAt)} by {nameOf(request.createdById)}</Fact>
        {request.status === "OPEN" ? (
          <Fact term={expired ? "Link expired" : "Link works until"}>{formatDateTime(request.expiresAt)}</Fact>
        ) : null}
        {request.withdrawnAt ? <Fact term="Withdrawn">{formatDateTime(request.withdrawnAt)} by {nameOf(request.withdrawnById)}</Fact> : null}
        {request.supersededAt ? <Fact term="Replaced">{formatDateTime(request.supersededAt)} by {nameOf(request.supersededById)}</Fact> : null}
        {request.linkRotations.length > 0 ? (
          <Fact term="New links made">
            {request.linkRotations.map((rotation) => `${formatDateTime(rotation.createdAt)} by ${nameOf(rotation.rotatedById)}`).join("; ")}
          </Fact>
        ) : null}
        {request.hiddenIssueIds.length > 0 ? (
          <Fact term="Hidden from the client">
            {request.hiddenIssueIds.length === 1 ? "1 issue" : `${request.hiddenIssueIds.length} issues`}
          </Fact>
        ) : null}
      </dl>

      {request.blockersAcknowledged ? (
        <div className="rounded-md border border-status-blocked/40 bg-status-blocked/5 px-3 py-2.5 text-sm">
          <p className="font-semibold text-foreground">Sent with blockers open</p>
          <p className="mt-0.5 text-xs text-muted-foreground">Internal note, not shown to the client</p>
          {request.blockerNote ? <p className="mt-1.5 whitespace-pre-wrap text-foreground">{request.blockerNote}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{term}</dt>
      <dd className="mt-0.5 break-words text-foreground">{children}</dd>
    </div>
  );
}
