import type { PublicApproverProgress } from "@/lib/approvals/public-api";

const STATE = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Asked for changes",
} as const;

/** Who else was asked to approve and where they are. Names and decisions only. */
export function ApproverProgress({ approvers }: { approvers: PublicApproverProgress[] }) {
  const approved = approvers.filter(({ decision }) => decision === "APPROVED").length;
  return (
    <section aria-labelledby="approver-progress-heading" className="space-y-2 rounded-md border border-border p-3">
      <h2 id="approver-progress-heading" className="text-sm font-semibold text-foreground">
        Approvals: {approved} of {approvers.length}
      </h2>
      <p className="text-xs text-muted-foreground">This version is approved only when everyone below approves it.</p>
      <ul className="divide-y divide-border">
        {approvers.map((approver, index) => (
          <li key={`${index}-${approver.name}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
            <span className="text-foreground">
              {approver.name}
              {approver.isYou ? <span className="text-muted-foreground"> (you)</span> : null}
            </span>
            <span className="text-muted-foreground">
              {approver.decision ? STATE[approver.decision] : "Not decided yet"}
              {approver.onBehalf ? " · recorded by the team" : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
