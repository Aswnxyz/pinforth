import type { linkEmailNotice } from "@/lib/approvals/approval-values";

/** Says whether the approval link also went out by email. */
export function LinkEmailNotice({ notice }: { notice: ReturnType<typeof linkEmailNotice> }) {
  if (!notice) return null;
  return (
    <p
      role="status"
      className={
        notice.ok
          ? "rounded-md border border-accent/30 bg-surface-highlight px-3 py-2 text-sm text-foreground"
          : "rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground"
      }
    >
      {notice.text}
    </p>
  );
}
