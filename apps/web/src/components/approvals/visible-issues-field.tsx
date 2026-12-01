"use client";

import type { ReadinessIssue } from "@/lib/approvals/api";
import { CLIENT_STATE_LABELS } from "@/lib/approvals/approval-values";
import { approvalClientStates } from "@pinforth/shared";
import { issueReference } from "@/lib/issues/labels";

/** Ticked issues are listed for the client; unticked ones are left out of their copy. */
export function VisibleIssuesField({
  issues,
  hidden,
  disabled,
  onChange,
}: {
  issues: readonly ReadinessIssue[];
  hidden: ReadonlySet<string>;
  disabled: boolean;
  onChange: (hidden: ReadonlySet<string>) => void;
}) {
  if (issues.length === 0) return null;

  function toggle(id: string, visible: boolean) {
    const next = new Set(hidden);
    if (visible) next.delete(id);
    else next.add(id);
    onChange(next);
  }

  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-foreground">Issues the client will see</legend>
      <p className="text-xs leading-5 text-muted-foreground">
        Untick anything internal. The client only sees the title and a plain status.
      </p>
      <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border">
        {issues.map((issue) => (
          <li key={issue.id}>
            <label className="flex cursor-pointer items-start gap-2 px-3 py-2 text-sm has-focus-visible:outline-2 has-focus-visible:outline-accent">
              <input
                type="checkbox"
                checked={!hidden.has(issue.id)}
                disabled={disabled}
                onChange={(event) => toggle(issue.id, event.currentTarget.checked)}
                className="mt-1 accent-accent"
              />
              <span className="min-w-0 flex-1 break-words text-foreground">
                <span className="text-muted-foreground">{issueReference(issue.number)}</span> {issue.title}
                <span className="block text-xs text-muted-foreground">
                  {CLIENT_STATE_LABELS[approvalClientStates[issue.group]]}
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
