"use client";

import { useState } from "react";
import Link from "next/link";
import type { ApprovalLinkEmailStatus, ApprovalLinkEntry, AnyFrozenApprovalSnapshot } from "@pinforth/shared";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";
import { formatDateTime, linkEmailNotice, REQUEST_STATUS_LABELS } from "@/lib/approvals/approval-values";
import { LinkEmailNotice } from "./link-email-notice";
import { primaryButton, secondaryButton } from "@/components/issues/verification/styles";
import { ClientSnapshot } from "./client-snapshot";
import { LinkReveal } from "./link-reveal";

/** Shows the immutable server snapshot before making its one-time link shareable. */
export function ApprovalLinkOnce({
  request,
  link,
  linkEmail = null,
  links = [],
  provisionalSnapshot,
  requestHref,
  onDone,
}: {
  request: ApprovalRequestDetail;
  link: string | null;
  /** Result of the optional email to the approver, sent when the request was created. */
  linkEmail?: ApprovalLinkEmailStatus | null;
  /** One link per approver; used when there is more than one approver. */
  links?: ApprovalLinkEntry[];
  provisionalSnapshot: AnyFrozenApprovalSnapshot | null;
  requestHref: string;
  onDone?: () => void;
}) {
  const [reviewed, setReviewed] = useState(false);
  const changed = provisionalSnapshot ? changedSnapshotFields(provisionalSnapshot, request.snapshot) : [];
  const several = links.length > 1;
  const canShare = request.status === "OPEN" && (several || link !== null);
  const approverOf = (id: string) => request.approvers?.find((approver) => approver.id === id);

  return (
    <div className="space-y-5">
      {request.status !== "OPEN" ? (
        <div role="status" className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">
            This request is {REQUEST_STATUS_LABELS[request.status].toLowerCase()}
          </h2>
          <p className="text-sm leading-6 text-muted-foreground">No approval link can be shared for this request.</p>
        </div>
      ) : several ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-base font-semibold text-foreground">Approval links ready</h2>
            <p className="mt-0.5 text-sm leading-6 text-muted-foreground">
              Each approver has a personal link. Review the final copy below before sharing them.{" "}
              <strong className="font-semibold text-foreground">They won’t be shown again.</strong>{" "}
              They work until {formatDateTime(request.expiresAt)}.
            </p>
          </div>
          {!reviewed ? (
            <p className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg p-3 text-sm text-status-qa-pending-foreground">
              The final server-generated snapshot must be reviewed before the links can be copied.
            </p>
          ) : null}
          <ul className="space-y-3">
            {links.map((entry) => {
              const approver = approverOf(entry.approverId);
              return (
                <li key={entry.approverId} className="space-y-2 rounded-md border border-border p-3">
                  <p className="text-sm font-medium text-foreground">{approver ? `${approver.name} · ${approver.email}` : "Approver"}</p>
                  <LinkEmailNotice notice={linkEmailNotice(entry.linkEmail, approver?.email ?? "the approver")} />
                  {reviewed ? <LinkReveal key={entry.link} id={`${request.id}-${entry.approverId}`} link={entry.link} /> : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : link ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-base font-semibold text-foreground">Approval link ready</h2>
            <p className="mt-0.5 text-sm leading-6 text-muted-foreground">
              Review the final copy below before sharing it with {request.approverName}.{" "}
              <strong className="font-semibold text-foreground">It won’t be shown again.</strong>{" "}
              It works until {formatDateTime(request.expiresAt)}.
            </p>
          </div>
          <LinkEmailNotice notice={linkEmailNotice(linkEmail, request.approverEmail)} />
          {!reviewed ? (
            <p className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg p-3 text-sm text-status-qa-pending-foreground">
              The final server-generated snapshot must be reviewed before the link can be copied.
            </p>
          ) : <LinkReveal key={link} id={request.id} link={link} />}
        </div>
      ) : (
        <div role="status" className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">
            {request.status === "OPEN" ? "The request was created" : "This request cannot be shared"}
          </h2>
          <p className="text-sm leading-6 text-muted-foreground">
            The one-time link was already revealed or this was a replay. Open the request to make a replacement link deliberately.
          </p>
        </div>
      )}

      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground">Final snapshot for {request.deployment.label}</p>
        {changed.length > 0 ? (
          <div role="status" className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground">
            The final snapshot changed since the preview: {changed.join(", ")}. Review the full copy below before sharing.
          </div>
        ) : provisionalSnapshot ? (
          <p className="text-xs text-muted-foreground">The final snapshot matches the preview.</p>
        ) : null}
        <div className="rounded-md border border-border p-4">
          <ClientSnapshot snapshot={request.snapshot} />
        </div>
      </div>

      {canShare ? (
        <label className="flex items-start gap-2 rounded-md border border-border bg-surface p-3 text-sm text-foreground">
          <input
            type="checkbox"
            checked={reviewed}
            onChange={(event) => setReviewed(event.currentTarget.checked)}
            className="mt-1 accent-accent"
          />
          <span>
            I reviewed the final deployment, visible issues{request.snapshot.version === 2 ? ", release checklist" : ""},
            {" "}client message and blocker warning, and approve sharing this snapshot.
          </span>
        </label>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Link href={requestHref} className={`${primaryButton} h-11`}>
          {link ? "Open the request to withdraw or replace this link" : "Open the request to review or manage it"}
        </Link>
        {onDone ? (
          <button type="button" onClick={onDone} className={`${secondaryButton} sm:w-auto`}>
            Done
          </button>
        ) : null}
      </div>
    </div>
  );
}

function changedSnapshotFields(before: AnyFrozenApprovalSnapshot, after: AnyFrozenApprovalSnapshot): string[] {
  const changed: string[] = [];
  if (JSON.stringify(before.deployment) !== JSON.stringify(after.deployment)) changed.push("deployment");
  if (before.message !== after.message) changed.push("client message");
  if (before.hasBlockers !== after.hasBlockers) changed.push("blocker warning");
  if (JSON.stringify(before.issues) !== JSON.stringify(after.issues)) changed.push("visible issue list");
  const beforeChecklist = before.version === 2 ? before.checklist : undefined;
  const afterChecklist = after.version === 2 ? after.checklist : undefined;
  if (JSON.stringify(beforeChecklist) !== JSON.stringify(afterChecklist)) changed.push("release checklist");
  if (before.projectName !== after.projectName || before.environmentName !== after.environmentName) changed.push("project or environment name");
  return changed;
}
