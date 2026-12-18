"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ClientSnapshot } from "@/components/approvals/client-snapshot";
import { onBehalfMethodLabels } from "@pinforth/shared";
import { ApproverProgress } from "@/components/approvals/client/approver-progress";
import { DecisionForm } from "@/components/approvals/client/decision-form";
import { SignoffDownload } from "@/components/approvals/client/signoff-download";
import { FormAlert } from "@/components/ui/form-alert";
import { formatDateTime } from "@/lib/approvals/approval-values";
import {
  getCurrentApproval,
  readApprovalToken,
  type CurrentApproval,
  type CurrentOutcome,
} from "@/lib/approvals/public-api";

type Page =
  | { kind: "reading" }
  | { kind: "missing" }
  | { kind: "loading" }
  | { kind: "failed"; outcome: Exclude<CurrentOutcome, { status: "success" }> }
  | { kind: "ready"; approval: CurrentApproval };

const primaryButton =
  "inline-flex h-11 w-full items-center justify-center rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground shadow-xs transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:w-auto";

/**
 * The page behind an approval link: `/approve#token=pf_ap_…`.
 *
 * The token lives only in the fragment, which browsers never send to a
 * server. It is removed from the address bar before any request and kept in
 * memory only, so a reload needs the original link again.
 */
export function ApproveContent() {
  const [token, setToken] = useState<string | null>(null);
  const [page, setPage] = useState<Page>({ kind: "reading" });
  const [attempt, setAttempt] = useState(0);
  const currentToken = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentToken.current = token;
  }, [token]);

  const taken = useRef(false);

  useEffect(() => {
    function take(initial: boolean) {
      const found = readApprovalToken(window.location.hash);
      if (window.location.hash) {
        window.history.replaceState(window.history.state, "", window.location.pathname);
      }
      if (found) taken.current = true;
      currentToken.current = found;
      Promise.resolve().then(() => {
        if (found) {
          setPage({ kind: "loading" });
          setToken(found);
          setAttempt((count) => count + 1);
        } else if (initial && !taken.current) {
          setPage((current) => (current.kind === "reading" ? { kind: "missing" } : current));
        } else if (!initial) {
          setToken(null);
          setPage({ kind: "missing" });
        }
      });
    }
    // A link pasted into this tab only changes the fragment, so no reload happens.
    const onHashChange = () => take(false);
    take(true);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) setPage({ kind: "loading" });
    });
    void getCurrentApproval(token).then((outcome) => {
      if (cancelled || currentToken.current !== token) return;
      // A failed re-read never leaves an older copy on screen.
      setPage(outcome.status === "success" ? { kind: "ready", approval: outcome.data } : { kind: "failed", outcome });
    });
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  const reread = () => {
    setPage({ kind: "loading" });
    setAttempt((count) => count + 1);
  };

  async function reconcile(): Promise<CurrentOutcome> {
    const expectedToken = token;
    if (!expectedToken) return { status: "invalid" };
    const outcome = await getCurrentApproval(expectedToken);
    if (currentToken.current !== expectedToken) return { status: "unavailable", message: "The approval link changed." };
    if (outcome.status === "success") setPage({ kind: "ready", approval: outcome.data });
    else if (outcome.status === "invalid" || outcome.status === "expired") setPage({ kind: "failed", outcome });
    return outcome;
  }

  switch (page.kind) {
    case "reading":
    case "loading":
      return (
        <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
          <span aria-hidden="true" className="size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          Opening your approval…
        </div>
      );
    case "missing":
      return (
        <Message title="Open your approval link again"
          body="This page needs the full link you were sent. Reopen the original link to check whether a decision was recorded. Unsent form details are not saved." />
      );
    case "failed":
      return <Failure outcome={page.outcome} onRetry={reread} />;
    case "ready":
      return <Approval token={token ?? ""} approval={page.approval} onChanged={(approval) => setPage({ kind: "ready", approval })}
        onReconcile={reconcile}
        onFailed={(outcome) => setPage({ kind: "failed", outcome })} onReread={reread} />;
  }
}

function Approval({
  token,
  approval,
  onChanged,
  onFailed,
  onReread,
  onReconcile,
}: {
  token: string;
  approval: CurrentApproval;
  onChanged: (approval: CurrentApproval) => void;
  onFailed: (outcome: { status: "invalid" } | { status: "expired" }) => void;
  onReread: () => void;
  onReconcile: () => Promise<CurrentOutcome>;
}) {
  if (approval.status === "WITHDRAWN") {
    return <Message title="This request was withdrawn" body="The team no longer needs a decision on it. Nothing else is needed from you." />;
  }
  if (approval.status === "SUPERSEDED") {
    return <Message title="This request was replaced" body="The team sent a newer version for approval. Use the most recent link they sent you." />;
  }

  const { snapshot } = approval;
  const label = snapshot.deployment.label;
  const progress = approval.approvers ? <ApproverProgress approvers={approval.approvers} /> : null;
  const decided = approval.status === "APPROVED" || approval.status === "CHANGES_REQUESTED";
  const download = decided ? <SignoffDownload token={token} /> : null;

  if (approval.decision) {
    const { decision } = approval;
    const approved = decision.decision === "APPROVED";
    const awaitingOthers = approval.status === "OPEN";
    const anotherRequestedChanges = approval.status === "CHANGES_REQUESTED" && approved;
    const onBehalf = decision.source === "TEAM_ON_BEHALF" && decision.method ? decision : null;
    return (
      <div className="space-y-5">
        <div role="status">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {onBehalf
              ? `The team recorded your ${approved ? "approval of" : "request for changes to"} ${label}`
              : approved ? `You approved ${label}` : `You asked for changes to ${label}`}
          </h1>
          {onBehalf ? (
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
              Recorded by {onBehalf.recordedByName} on your behalf ({onBehalfMethodLabels[onBehalf.method!].toLowerCase()}) on{" "}
              {formatDateTime(decision.createdAt)}. You didn’t make this decision on this page. If it isn’t right, contact the team.
            </p>
          ) : (
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
              Recorded for {decision.confirmedName} on {formatDateTime(decision.createdAt)}.{" "}
              {approved ? `It covers ${label} only.` : "The team has your note."}
            </p>
          )}
          {awaitingOthers ? (
            <p className="mt-2 text-sm text-foreground">Your approval is recorded; awaiting other approvers.</p>
          ) : null}
          {anotherRequestedChanges ? (
            <p className="mt-2 text-sm text-foreground">Another approver requested changes. This request is closed.</p>
          ) : null}
        </div>
        {progress}
        {awaitingOthers ? (
          <button type="button" onClick={onReread} className={primaryButton}>Check approval status</button>
        ) : null}
        {download}
        {decision.note ? (
          <p className="whitespace-pre-wrap rounded-md border border-border bg-surface-muted px-3 py-2 text-sm leading-6 text-foreground">
            {decision.note}
          </p>
        ) : null}
        <details className="rounded-md border border-border">
          <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-accent">
            What you reviewed
          </summary>
          <div className="border-t border-border p-3">
            <ClientSnapshot snapshot={snapshot} />
          </div>
        </details>
      </div>
    );
  }

  if (approval.status === "CHANGES_REQUESTED") {
    return (
      <div className="space-y-5">
        <Message title={`Changes were requested for ${label}`}
          body="Another approver requested changes. This request is closed and no decision is needed from you." />
        {progress}
        {download}
        <ClientSnapshot snapshot={snapshot} headingLevel={2} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">Review and approve</h1>
        <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
          The team behind {snapshot.projectName} is asking you to approve version {label}. This link works until{" "}
          {formatDateTime(approval.expiresAt)}.
        </p>
      </div>
      {progress}
      <ClientSnapshot snapshot={snapshot} headingLevel={2} />
      <section aria-labelledby="decision-heading" className="space-y-3 border-t border-border pt-5">
        <h2 id="decision-heading" className="text-lg font-semibold text-foreground">Your decision</h2>
        <DecisionForm key={token} token={token} label={label} onReconcile={onReconcile}
          onCurrent={(current) => onChanged(current)} onDone={(outcome) => {
          if (outcome.status === "success") {
            // A decision write can report the person's approval even while the
            // request is still open. Read the aggregate status for multiple approvers.
            const checkStatus = approval.multipleApprovers && outcome.outcome === "APPROVED";
            onChanged({ ...approval, status: checkStatus ? "OPEN" : outcome.outcome, decision: outcome.decision });
            if (checkStatus) void onReconcile();
          } else if (outcome.status === "not-open") {
            onReread();
          } else {
            onFailed(outcome);
          }
        }} />
      </section>
    </div>
  );
}

function Failure({ outcome, onRetry }: { outcome: Exclude<CurrentOutcome, { status: "success" }>; onRetry: () => void }) {
  switch (outcome.status) {
    case "invalid":
      return (
        <Message title="This link no longer works"
          body="The team may have sent a newer link, which replaces this one. Use the most recent link, or ask the team for a new one." />
      );
    case "expired":
      return <Message title="This approval link has expired" body="Ask the team to send you a new link." />;
    case "rate-limited":
    case "unavailable":
      return (
        <div className="space-y-4">
          <Message title="We couldn’t open your approval" detail={outcome.message} />
          <button type="button" onClick={onRetry} className={primaryButton}>Try again</button>
        </div>
      );
  }
}

function Message({ title, body, detail }: { title: string; body?: string; detail?: string }) {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        {body ? <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{body}</p> : null}
      </div>
      {detail ? <FormAlert>{detail}</FormAlert> : null}
    </div>
  );
}
