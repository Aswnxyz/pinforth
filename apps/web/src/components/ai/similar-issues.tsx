"use client";

import { useState } from "react";
import Link from "next/link";
import type { DuplicateVerdict } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import {
  describeAiFailure,
  getSimilarIssues,
  listAiSuggestions,
  requestDuplicateCheck,
  type DuplicatesSuggestion,
  type SimilarIssue,
} from "@/lib/ai/api";
import type { Issue } from "@/lib/issues/api";
import type { LoadState } from "@/lib/issues/issue-loading";
import { ISSUE_STATUS_LABELS, issueReference } from "@/lib/issues/labels";
import { newMutationId } from "@/lib/issues/verification-values";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

const VERDICTS: Record<DuplicateVerdict, string> = {
  SAME_PROBLEM: "Likely the same problem",
  RELATED: "Related",
  DIFFERENT: "Different",
};
const link = "text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

interface Loaded {
  similar: SimilarIssue[];
  check: DuplicatesSuggestion | null;
}

async function load(orgId: string, projectSlug: string, number: number): Promise<LoadState<Loaded>> {
  const [similar, past] = await Promise.all([
    getSimilarIssues(orgId, projectSlug, number),
    listAiSuggestions(orgId, projectSlug, number, "DUPLICATES"),
  ]);
  if (similar.status === "unauthorized") return { kind: "login" };
  if (similar.status === "not-found") return { kind: "not-found" };
  if (similar.status !== "success") return { kind: "unavailable", message: "message" in similar ? similar.message : "" };
  // Earlier AI checks are a bonus: the panel still works if they can't be read.
  const check = past.status === "success"
    ? past.data.suggestions.find((item): item is DuplicatesSuggestion => item.kind === "DUPLICATES" && item.output !== null) ?? null
    : null;
  return { kind: "ready", data: { similar: similar.data.issues, check } };
}

/** Text-similar issues (no AI), plus an optional AI opinion on which are the same problem. */
export function SimilarIssues({
  orgId,
  projectSlug,
  issue,
  issueHref,
  aiReady,
  meId,
  onCloseAsDuplicate,
}: {
  orgId: string;
  projectSlug: string;
  issue: Issue;
  issueHref: (number: number) => string;
  /** The workspace allows AI and the server can run it. */
  aiReady: boolean;
  meId: string | null;
  /** Offered while the issue is open and nothing else is being edited. */
  onCloseAsDuplicate: ((number: number) => void) | null;
}) {
  // A new title is a new search.
  const data = useGuardedLoad(`${orgId}|${projectSlug}|${issue.number}|${issue.title}`, () => load(orgId, projectSlug, issue.number));
  const [mutationId, setMutationId] = useState(newMutationId);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { state } = data;

  async function check() {
    if (!meId || checking || state.kind !== "ready") return;
    const forKey = data.key;
    setChecking(true);
    setMessage(null);
    const outcome = await requestDuplicateCheck(orgId, projectSlug, issue.number, mutationId, meId);
    setChecking(false);
    // Only an unanswered request is retried with the same id.
    if (!(outcome.status === "unavailable" && outcome.reason === null)) setMutationId(newMutationId());
    if (outcome.status !== "success") return setMessage(describeAiFailure(outcome));
    if (!outcome.data.suggestion) return setMessage("No other issue is similar enough to check.");
    const suggestion = outcome.data.suggestion;
    data.update(forKey, (current) => ({ ...current, check: suggestion }));
  }

  const verdicts = new Map((state.kind === "ready" ? state.data.check?.output?.matches ?? [] : []).map((match) => [match.number, match]));
  // Closing onto an issue that's already a duplicate (of this one or another) would loop or chain; the API rejects loops.
  const alreadyDuplicates = new Set((issue.duplicates?.issues ?? []).map((item) => item.number));
  const aiOnly = state.kind === "ready"
    ? [...verdicts.values()].filter((match) => match.verdict !== "DIFFERENT" && !state.data.similar.some((item) => item.number === match.number))
    : [];

  return (
    <section aria-labelledby="similar-issues-heading" className="rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
      <h2 id="similar-issues-heading" className="text-sm font-semibold text-foreground">Similar issues</h2>

      {state.kind === "ready" ? (
        <div className="mt-2 space-y-3">
          {state.data.similar.length === 0 && aiOnly.length === 0 ? (
            <p className="text-sm text-muted-foreground">No similar titles in this project.</p>
          ) : (
            <ul className="space-y-2">
              {[...state.data.similar.map((item) => ({ number: item.number, title: item.title, status: item.status, closeReason: item.closeReason })),
                ...aiOnly.map((match) => ({ number: match.number, title: null, status: null, closeReason: null }))].map((item) => {
                const verdict = verdicts.get(item.number);
                return (
                  <li key={item.number} className="text-sm">
                    <Link href={issueHref(item.number)} className={`${link} text-accent`}>{issueReference(item.number)}</Link>{" "}
                    {item.title ? <span className="wrap-break-word text-foreground">{item.title}</span> : null}
                    {item.status ? <span className="ml-1 text-xs text-muted-foreground">· {ISSUE_STATUS_LABELS[item.status]}</span> : null}
                    {verdict ? (
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                        <span className="font-medium text-foreground">AI: {VERDICTS[verdict.verdict]}.</span> {verdict.reason}
                      </p>
                    ) : null}
                    {onCloseAsDuplicate && verdict?.verdict !== "DIFFERENT" && item.closeReason !== "DUPLICATE" && !alreadyDuplicates.has(item.number) ? (
                      <button type="button" className={`${link} block text-muted-foreground`} onClick={() => onCloseAsDuplicate(item.number)}>
                        Close this issue as a duplicate of {issueReference(item.number)}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {state.data.check ? (
            <p className="text-xs text-muted-foreground">AI opinions are suggestions. Check the issues before closing anything.</p>
          ) : null}
          {message ? <FormAlert>{message}</FormAlert> : null}
          {aiReady && meId ? (
            <button type="button" onClick={() => void check()} disabled={checking} aria-busy={checking} className={`${link} text-accent`}>
              {checking ? "Checking…" : state.data.check ? "Check again with AI" : "Check for duplicates with AI"}
            </button>
          ) : null}
        </div>
      ) : state.kind === "loading" || state.kind === "login" ? (
        <p role="status" className="mt-2 text-sm text-muted-foreground">Looking for similar issues…</p>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-sm text-muted-foreground">Similar issues couldn’t be loaded.</p>
          <button type="button" onClick={data.retry} className={`${link} text-accent`}>Try again</button>
        </div>
      )}
    </section>
  );
}
