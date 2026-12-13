"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import {
  applyWriteUp,
  describeAiFailure,
  dismissSuggestion,
  listAiSuggestions,
  requestWriteUp,
  type ApplyFields,
  type WriteUpSuggestion,
} from "@/lib/ai/api";
import type { Issue } from "@/lib/issues/api";
import type { LoadState } from "@/lib/issues/issue-loading";
import { newMutationId } from "@/lib/issues/verification-values";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import { AskClient } from "./ask-client";
import { WriteUpReview } from "./write-up-review";

async function loadLatest(orgId: string, projectSlug: string, number: number): Promise<LoadState<WriteUpSuggestion | null>> {
  const outcome = await listAiSuggestions(orgId, projectSlug, number, "WRITE_UP");
  if (outcome.status === "success") {
    return { kind: "ready", data: outcome.data.suggestions.find((item): item is WriteUpSuggestion => item.kind === "WRITE_UP") ?? null };
  }
  if (outcome.status === "unauthorized") return { kind: "login" };
  if (outcome.status === "not-found") return { kind: "not-found" };
  return { kind: "unavailable", message: "message" in outcome ? outcome.message : "" };
}

const secondary =
  "inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

/** "Suggest a clearer write-up": shown when AI can run, or when a suggestion is still waiting for a decision. */
export function WriteUpPanel({
  orgId,
  projectSlug,
  issue,
  aiReady,
  meId,
  locked,
  onApplied,
  onCommentPosted,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  issue: Issue;
  aiReady: boolean;
  meId: string | null;
  /** Another change to the issue is running. */
  locked: boolean;
  /** The issue changed: the page re-reads it. */
  onApplied: () => void;
  onCommentPosted: () => void;
  onLogin: () => void;
}) {
  const latest = useGuardedLoad(`${orgId}|${projectSlug}|${issue.number}`, () => loadLatest(orgId, projectSlug, issue.number));
  const [mutationId, setMutationId] = useState(newMutationId);
  const [pending, setPending] = useState<"request" | "decide" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const suggestion = latest.state.kind === "ready" ? latest.state.data : null;
  const open = suggestion?.status === "READY";

  async function request() {
    if (!meId || pending) return;
    const forKey = latest.key;
    setPending("request");
    setMessage(null);
    const outcome = await requestWriteUp(orgId, projectSlug, issue.number, mutationId, meId);
    setPending(null);
    // Only an unanswered request is resent with the same id; anything else is a new ask.
    if (!(outcome.status === "unavailable" && outcome.reason === null)) setMutationId(newMutationId());
    if (outcome.status === "unauthorized") return onLogin();
    if (outcome.status !== "success") return setMessage(describeAiFailure(outcome));
    const next = outcome.data.suggestion;
    if (next.kind !== "WRITE_UP") return;
    if (next.status === "FAILED") setMessage("The AI couldn’t produce a usable suggestion this time. You can ask again.");
    latest.update(forKey, () => next);
  }

  async function decide(action: "apply" | "dismiss", fields?: ApplyFields) {
    if (!meId || !suggestion || pending || locked) return;
    const forKey = latest.key;
    setPending("decide");
    setMessage(null);
    const outcome = action === "apply" && fields
      ? await applyWriteUp(orgId, projectSlug, issue.number, suggestion.id, fields, meId)
      : await dismissSuggestion(orgId, projectSlug, issue.number, suggestion.id, meId);
    setPending(null);
    if (outcome.status === "unauthorized") return onLogin();
    if (outcome.status === "success" && outcome.data.suggestion.kind === "WRITE_UP") {
      const next = outcome.data.suggestion;
      latest.update(forKey, () => next);
      if (action === "apply") onApplied();
      return;
    }
    if (outcome.status === "success") return;
    setMessage(describeAiFailure(outcome));
    // Decided elsewhere, or the issue moved on: show what is true now.
    if (outcome.status === "conflict" && outcome.code === "AI_SUGGESTION_CLOSED") latest.retry();
    if (outcome.status === "conflict" && outcome.code === "AI_SUGGESTION_STALE") onApplied();
  }

  if (!aiReady && !open) return null;

  return (
    <section aria-labelledby="write-up-heading" className="space-y-4 rounded-xl border border-dashed border-accent/50 bg-surface-raised p-5 shadow-xs">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="write-up-heading" className="text-base font-semibold text-foreground">Clearer write-up</h2>
        <span className="rounded-full border border-accent/40 px-2 py-0.5 text-xs font-medium text-accent">AI suggestion</span>
      </div>

      {open && suggestion?.output ? (
        <>
          <WriteUpReview key={suggestion.id} issue={issue} output={suggestion.output} pending={pending === "decide" || locked}
            message={message} onApply={(fields) => void decide("apply", fields)} onDismiss={() => void decide("dismiss")} />
          <AskClient orgId={orgId} projectSlug={projectSlug} number={issue.number}
            questions={suggestion.output.clarifyingQuestions} onPosted={onCommentPosted} onLogin={onLogin} />
        </>
      ) : open ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">This suggestion can’t be shown any more. Dismiss it and ask for a new one.</p>
          {message ? <FormAlert>{message}</FormAlert> : null}
          <button type="button" className={secondary} disabled={pending !== null} onClick={() => void decide("dismiss")}>Dismiss</button>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm leading-6 text-muted-foreground">
            AI can suggest a clearer title, steps to reproduce, acceptance criteria and questions for the client. Nothing changes until you apply it.
          </p>
          {suggestion?.status === "APPLIED" || suggestion?.status === "DISMISSED" ? (
            <p className="text-xs text-muted-foreground">
              The last suggestion was {suggestion.status === "APPLIED" ? "applied" : "dismissed"}
              {suggestion.decidedAt ? ` on ${new Date(suggestion.decidedAt).toLocaleDateString()}` : ""}.
            </p>
          ) : null}
          {message ? <FormAlert>{message}</FormAlert> : null}
          {meId ? (
            <button type="button" className={secondary} disabled={pending !== null} aria-busy={pending === "request"} onClick={() => void request()}>
              {pending === "request" ? "Asking the AI…" : "Suggest a clearer write-up"}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
