"use client";

import { useId, useRef } from "react";
import { CopyButton } from "@/components/ui/copy-button";
import type { ReviewerInviteResult } from "@/lib/reviewers/api";
import { inviteEmailLine, reviewerName } from "@/lib/reviewers/reviewer-values";

/**
 * The one moment the invite link exists in readable form: the API keeps only
 * its hash. It also works as a fallback when the email didn't go out.
 */
export function InviteLinkOnce({
  result,
  environmentNames,
  onDone,
}: {
  result: ReviewerInviteResult;
  /** Names for `openedRounds`, looked up by the caller. */
  environmentNames: ReadonlyMap<string, string>;
  onDone: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const { reviewer, inviteUrl, emailStatus, openedRounds } = result;
  const opened = openedRounds.map((round) => environmentNames.get(round.environmentId) ?? round.name);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-surface p-4">
      <div>
        <h3 className="text-sm font-semibold text-foreground">Invite ready for {reviewerName(reviewer)}</h3>
        <p role="status" className="mt-0.5 text-sm leading-6 text-muted-foreground">
          {inviteEmailLine(emailStatus, reviewer.email)}
        </p>
        {opened.length > 0 ? (
          <p className="mt-0.5 text-sm leading-6 text-muted-foreground">Opened for review: {opened.join(", ")}.</p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <label className="sr-only" htmlFor={`${id}-link`}>
          Invite link
        </label>
        <input
          ref={input}
          id={`${id}-link`}
          readOnly
          value={inviteUrl}
          onFocus={(event) => event.currentTarget.select()}
          className="h-11 min-w-0 flex-1 rounded-md border border-border-strong bg-surface-raised px-3 font-mono text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        />
        <CopyButton text={inviteUrl} label="Copy" describedItem="the invite link" onBlocked={() => input.current?.select()} />
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        <strong className="font-semibold text-foreground">This link won’t be shown again.</strong> It works on every
        device the client uses, until you resend the invite or remove them.
      </p>

      <button
        type="button"
        onClick={onDone}
        className="text-sm font-medium text-foreground underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        Done
      </button>
    </div>
  );
}
