"use client";

import { useEffect, useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { SubmitButton } from "@/components/ui/submit-button";
import type { Issue } from "@/lib/issues/api";
import { resolveLoadState } from "@/lib/issues/issue-loading";
import { ISSUE_STATUS_LABELS } from "@/lib/issues/labels";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import {
  listAttempts,
  recordVerification,
  submitFix,
  type Attempt,
  type FixWrite,
  type VerificationApiOutcome,
  type VerificationWrite,
} from "@/lib/issues/verification-api";
import { canWithdraw, testAccess, UNCONFIRMED_FIX_MESSAGE, UNCONFIRMED_TEST_MESSAGE } from "@/lib/issues/verification-values";
import { EvidenceList } from "@/components/attachments/evidence-list";
import { AttemptHistory } from "./attempt-history";
import { PendingFixSummary, VerifiedSummary } from "./fix-summaries";
import { primaryButton } from "./styles";
import { SubmitFixForm } from "./submit-fix-form";
import { TestFixForm } from "./test-fix-form";
import type { RetrySafeSender } from "./use-retry-safe-send";

/**
 * Fix and verification for one issue: submit a fix against a deployment,
 * test it, withdraw it, and every attempt so far (contract §4).
 */
export function IssueVerification({
  orgId,
  projectSlug,
  issue,
  environments,
  meId,
  memberCount,
  qaOnlyBlocksMe,
  locked,
  sender,
  onCheckActor,
  onIssue,
  onWithdraw,
  onStale,
  onGone,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  issue: Issue;
  environments: readonly { id: string; name: string }[];
  /** The signed-in user's account id. */
  meId: string | null;
  /** Null when the members couldn't be read. */
  memberCount: number | null;
  /** The workspace only lets QA members record results and you aren't one. */
  qaOnlyBlocksMe: boolean;
  /** Another change is saving or must be checked first. */
  locked: boolean;
  sender: RetrySafeSender;
  onCheckActor: () => Promise<string | null>;
  onIssue: (issue: Issue) => void;
  /** The PATCH that withdraws the pending fix; the page sends it. */
  onWithdraw: () => void;
  onStale: (message: string) => void;
  onGone: () => void;
  onLogin: () => void;
}) {
  const [mode, setMode] = useState<"fix" | "test" | null>(null);
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; status: Issue["status"]; updatedAt: string } | null>(null);

  // Re-read whenever the issue changes, so a new or tested fix shows up.
  const attempts = useGuardedLoad<Attempt[]>(
    `${orgId}|${projectSlug}|${issue.number}|${issue.updatedAt}|${issue.attemptCount}`,
    async () =>
      issue.attemptCount === 0
        ? { kind: "ready", data: [] }
        : resolveLoadState(await listAttempts(orgId, projectSlug, issue.number)),
  );
  const sessionOver = attempts.state.kind === "login";
  useEffect(() => {
    if (sessionOver) onLogin();
  }, [sessionOver, onLogin]);

  const open = issue.status === "NEW" || issue.status === "IN_PROGRESS";
  const pending = issue.status === "READY_FOR_VERIFICATION" ? issue.pendingFix : null;
  const access = pending ? testAccess(pending, meId, memberCount, qaOnlyBlocksMe) : "allowed";
  const sendState = sender.state;
  const showFixForm = open && mode === "fix";
  const showTestForm = pending && mode === "test" && (access === "allowed" || access === "self");
  const recovering = sendState && (sendState.recovering || (!showFixForm && !showTestForm));
  const actionsLocked = locked || sendState !== null;

  if (issue.attemptCount === 0 && !open && !sendState && !notice) return null;

  function done(message: string, next: Issue) {
    setMode(null);
    setNotice({
      text: `${message} Current issue status is ${ISSUE_STATUS_LABELS[next.status]}.`,
      status: next.status,
      updatedAt: next.updatedAt,
    });
    onIssue(next);
  }

  function stale(message: string) {
    setMode(null);
    setNotice(null);
    onStale(message);
  }

  function submitted({ fix, issue: next }: FixWrite) {
    done(`Fix submission in ${fix.deployment.label} confirmed.`, next);
  }

  function recorded({ verification, issue: next }: VerificationWrite) {
    const result = verification.result === "PASS" ? "Passed" : "Failed";
    done(`${result} on ${verification.deployment.label}.`, next);
  }

  function retryFailed(outcome: Exclude<VerificationApiOutcome<unknown>, { status: "success" }>) {
    if (outcome.status === "unavailable") return;
    if (outcome.status === "unauthorized") return onLogin();
    if (outcome.status === "forbidden" && outcome.code === "EMAIL_NOT_VERIFIED") {
      return setRetryMessage(outcome.message);
    }
    if (outcome.status === "not-found") return onGone();
    stale(outcome.message);
  }

  function retry() {
    if (!sendState || locked) return;
    const request = sendState.request;
    setRetryMessage(null);
    if (request.kind === "fix") {
      void sender.run(
        request,
        ({ input }, expectedActorId) => submitFix(orgId, projectSlug, issue.number, input, expectedActorId),
        (outcome) => outcome.status === "success" ? submitted(outcome.data) : retryFailed(outcome),
      );
    } else {
      void sender.run(
        request,
        ({ input }, expectedActorId) => recordVerification(orgId, projectSlug, issue.number, input, expectedActorId),
        (outcome) => outcome.status === "success" ? recorded(outcome.data) : retryFailed(outcome),
      );
    }
  }

  const forms = {
    orgId, projectSlug, issueNumber: issue.number, sender, parentLocked: locked,
    onStale: stale, onCancel: () => setMode(null), onGone, onLogin,
  };

  return (
    <section aria-labelledby="verification-heading" className="space-y-4 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
      <div>
        <h2 id="verification-heading" className="text-base font-semibold text-foreground">
          Fix and verification
        </h2>
        {/* Always rendered, so the announcement isn't lost. */}
        <p role="status" className="text-sm text-muted-foreground [&:not(:empty)]:mt-2">
          {notice?.status === issue.status && notice.updatedAt === issue.updatedAt ? notice.text : null}
        </p>
      </div>

      {recovering ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (sendState.actorMismatch) void sender.reconcileActor(onCheckActor);
            else retry();
          }}
          className="space-y-3 rounded-lg border border-border bg-surface p-4"
        >
          {sendState.actorMismatch ? (
            <FormAlert>The signed-in account changed. Sign in with the original account, then check your session before sending again.</FormAlert>
          ) : sendState.pending ? null : (
            <FormAlert>{retryMessage ?? (sendState.request.kind === "fix" ? UNCONFIRMED_FIX_MESSAGE : UNCONFIRMED_TEST_MESSAGE)}</FormAlert>
          )}
          <SubmitButton pending={sendState.pending} pendingLabel="Confirming…" disabled={locked}>
            {sendState.actorMismatch ? "Check signed-in account" : "Send again"}
          </SubmitButton>
        </form>
      ) : showFixForm ? (
        <SubmitFixForm
          {...forms}
          issueEnvironment={issue.environment}
          environments={environments}
          onSubmitted={submitted}
        />
      ) : open ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            {issue.attemptCount === 0
              ? "No fix submitted yet. Once one is deployed, submit it for testing."
              : "It needs a new fix before it can be tested again."}
          </p>
          <button type="button" onClick={() => setMode("fix")} disabled={actionsLocked} className={primaryButton}>
            Submit a fix
          </button>
        </div>
      ) : null}

      {!recovering && pending ? (
        showTestForm ? (
          <TestFixForm
            key={pending.id}
            {...forms}
            fix={pending}
            environmentName={issue.environment?.name ?? "this environment"}
            selfVerify={access === "self"}
            onRecorded={recorded}
          />
        ) : (
          <PendingFixSummary
            fix={pending}
            access={access}
            canWithdraw={canWithdraw(pending, meId)}
            locked={actionsLocked}
            onTest={() => setMode("test")}
            onWithdraw={() => {
              setNotice(null);
              onWithdraw();
            }}
          />
        )
      ) : null}

      {issue.verifiedOn ? <VerifiedSummary verified={issue.verifiedOn} /> : null}

      {issue.attemptCount > 0 ? (
        <AttemptHistory
          state={attempts.state}
          pendingFixId={pending?.id ?? null}
          onRetry={attempts.retry}
          renderEvidence={(files) => <EvidenceList orgId={orgId} projectSlug={projectSlug} files={files} onLogin={onLogin} />}
        />
      ) : null}
    </section>
  );
}
