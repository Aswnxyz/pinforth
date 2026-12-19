"use client";

import { useState } from "react";
import { onBehalfMethodLabels } from "@pinforth/shared";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";
import { formatDateTime } from "@/lib/approvals/approval-values";
import { OnBehalfForm } from "./on-behalf-form";

type Approver = NonNullable<ApprovalRequestDetail["approvers"]>[number];

/** "Recorded by X on behalf of Y (method)", or null for the approver's own decision. */
export function onBehalfLabel(approver: Pick<Approver, "name" | "decisionSource" | "recordedByName" | "method">): string | null {
  if (approver.decisionSource !== "TEAM_ON_BEHALF") return null;
  const method = approver.method ? ` (${onBehalfMethodLabels[approver.method].toLowerCase()})` : "";
  return `Recorded by ${approver.recordedByName ?? "a team member"} on behalf of ${approver.name}${method}`;
}

/** Every approver's decision, how it was made, and (for managers) recording one on their behalf. */
export function ApproverDecisions({
  orgId,
  projectSlug,
  request,
  canManage,
  meId,
  onRecorded,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  request: ApprovalRequestDetail;
  canManage: boolean;
  meId: string | null;
  onRecorded: (message: string) => void;
  onLogin: () => void;
}) {
  const [recording, setRecording] = useState<string | null>(null);
  const approvers = request.approvers ?? [];
  if (approvers.length === 0) return null;
  const approved = request.approvalProgress?.approved ?? approvers.filter(({ decision }) => decision?.decision === "APPROVED").length;

  return (
    <section aria-labelledby="approvers-heading" className="space-y-3">
      <h3 id="approvers-heading" className="text-sm font-semibold text-foreground">
        Approvers · {approved} of {approvers.length} approved
      </h3>
      <ul className="space-y-2">
        {approvers.map((approver) => {
          const label = onBehalfLabel(approver);
          return (
            <li key={approver.id} className="space-y-2 rounded-md border border-border px-3 py-2.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-foreground"><span className="font-medium">{approver.name}</span> · {approver.email}</span>
                <span className="text-muted-foreground">
                  {approver.decision
                    ? `${approver.decision.decision === "APPROVED" ? "Approved" : "Asked for changes"} · ${formatDateTime(approver.decision.createdAt)}`
                    : "Not decided yet"}
                </span>
              </div>
              {label ? <p className="text-xs font-medium text-foreground">{label}</p> : null}
              {approver.evidenceNote ? (
                <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                  <span className="font-medium">Team-only evidence note:</span> {approver.evidenceNote}
                  {approver.evidenceIds?.length ? ` · ${approver.evidenceIds.length} ${approver.evidenceIds.length === 1 ? "file" : "files"} attached` : ""}
                </p>
              ) : null}
              {canManage && meId && request.status === "OPEN" && !approver.decision ? (
                recording === approver.id ? (
                  <OnBehalfForm orgId={orgId} projectSlug={projectSlug} request={request} approver={approver} meId={meId}
                    onCancel={() => setRecording(null)} onLogin={onLogin}
                    onRecorded={(message) => { setRecording(null); onRecorded(message); }} />
                ) : (
                  <button type="button" onClick={() => setRecording(approver.id)}
                    className="text-xs font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                    Record their decision (given outside Pinforth)
                  </button>
                )
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
