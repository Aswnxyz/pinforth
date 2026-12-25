"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { linkButton, primaryButton, secondaryButton } from "@/components/issues/verification/styles";
import {
  removeReviewer,
  resendReviewerInvite,
  signOutReviewer,
  type ReviewerInviteResult,
  type ReviewerOutcome,
  type ReviewerSummary,
} from "@/lib/reviewers/api";
import { reviewerName, reviewerStatusLine } from "@/lib/reviewers/reviewer-values";

type Action = "resend" | "sign-out" | "remove";

const CONFIRM: Record<Action, { question: (who: string) => string; button: string; busy: string }> = {
  resend: {
    question: (who) => `Send ${who} a new invite? The old link stops working; devices already signed in stay signed in.`,
    button: "Send new invite",
    busy: "Sending…",
  },
  "sign-out": {
    question: (who) => `Sign ${who} out on every device? They can sign in again from their invite link.`,
    button: "Sign out devices",
    busy: "Signing out…",
  },
  remove: {
    question: (who) => `Remove ${who}? Their devices are signed out and their invite link stops working. Their reports stay.`,
    button: "Remove client",
    busy: "Removing…",
  },
};

const UNCONFIRMED = "We couldn’t confirm that change. The list has been refreshed.";

/** One client on the Clients page. Managers get the actions; every member sees the status. */
export function ClientRow({
  orgId,
  projectSlug,
  reviewer,
  canManage,
  expectedActorId,
  onResent,
  onChanged,
  onRemoved,
  onUncertain,
  onGone,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  reviewer: ReviewerSummary;
  canManage: boolean;
  expectedActorId: string;
  onResent: (result: ReviewerInviteResult) => void;
  onChanged: (reviewer: ReviewerSummary) => void;
  onRemoved: (reviewerId: string) => void;
  onUncertain: () => void;
  onGone: () => void;
  onLogin: () => void;
}) {
  const [confirming, setConfirming] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const who = reviewerName(reviewer);
  const removed = reviewer.status === "REMOVED";

  function settle<T>(action: Action, outcome: ReviewerOutcome<T>, onSuccess: (data: T) => void) {
    switch (outcome.status) {
      case "success":
        setConfirming(null);
        return onSuccess(outcome.data);
      case "unauthorized":
        return onLogin();
      case "not-found":
        // A removal whose response was lost has already happened.
        if (action === "remove") return onRemoved(reviewer.id);
        return onGone();
      case "unavailable":
        setConfirming(null);
        setMessage(UNCONFIRMED);
        return onUncertain();
      default:
        return setMessage(outcome.message);
    }
  }

  async function run(action: Action) {
    if (pending) return;
    setPending(true);
    setMessage(null);
    if (action === "resend") settle(action, await resendReviewerInvite(orgId, projectSlug, reviewer.id, expectedActorId), onResent);
    if (action === "sign-out") {
      settle(action, await signOutReviewer(orgId, projectSlug, reviewer.id, expectedActorId), (data) => onChanged(data.reviewer));
    }
    if (action === "remove") {
      settle(action, await removeReviewer(orgId, projectSlug, reviewer.id, expectedActorId), () => onRemoved(reviewer.id));
    }
    setPending(false);
  }

  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className={`text-sm font-medium ${removed ? "text-muted-foreground" : "text-foreground"}`}>{who}</p>
          {reviewer.name ? <p className="break-all text-xs text-muted-foreground">{reviewer.email}</p> : null}
          <p className="text-xs text-muted-foreground">{reviewerStatusLine(reviewer)}</p>
        </div>
        {canManage && !removed && !confirming ? (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <button type="button" onClick={() => setConfirming("resend")} className={linkButton}>
              Resend invite<span className="sr-only"> to {who}</span>
            </button>
            {reviewer.activeDevices > 0 ? (
              <button type="button" onClick={() => setConfirming("sign-out")} className={linkButton}>
                Sign out devices<span className="sr-only"> for {who}</span>
              </button>
            ) : null}
            <button type="button" onClick={() => setConfirming("remove")} className={`${linkButton} text-danger`}>
              Remove<span className="sr-only"> {who}</span>
            </button>
          </div>
        ) : null}
      </div>

      {message ? <FormAlert>{message}</FormAlert> : null}

      {confirming ? (
        <div role="alertdialog" aria-label={CONFIRM[confirming].button} className="space-y-3 rounded-lg border border-border bg-surface p-4">
          <p className="text-sm leading-6 text-foreground">{CONFIRM[confirming].question(who)}</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={() => void run(confirming)} disabled={pending} aria-busy={pending}
              className={confirming === "remove" ? `${primaryButton} bg-danger text-danger-foreground hover:bg-danger/90` : primaryButton}>
              {pending ? CONFIRM[confirming].busy : CONFIRM[confirming].button}
            </button>
            <button type="button" onClick={() => setConfirming(null)} disabled={pending} className={`${secondaryButton} sm:w-auto`}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
