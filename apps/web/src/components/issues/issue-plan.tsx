"use client";

import { useState } from "react";
import { ACCEPTANCE_CRITERIA_MAX, REPRO_STEPS_MAX } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import type { Issue, IssueFieldErrors, UpdateIssueInput } from "@/lib/issues/api";

const ITEM_MAX = 300;
const box =
  "block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm leading-6 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const button =
  "inline-flex h-9 items-center rounded-md px-3 text-sm font-semibold shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60";

/** One item per non-empty line. */
export const linesToItems = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

export function checkItems(items: string[], max: number): string | null {
  if (items.length > max) return `Keep it to ${max} lines.`;
  if (items.some((item) => item.length > ITEM_MAX)) return `Keep each line under ${ITEM_MAX} characters.`;
  return null;
}

/** Only the lists that changed are sent. */
export function preparePlanUpdate(issue: Issue, steps: string[], criteria: string[]): UpdateIssueInput {
  const same = (a: string[], b: string[] | undefined) => JSON.stringify(a) === JSON.stringify(b ?? []);
  return {
    ...(same(steps, issue.reproSteps) ? {} : { reproSteps: steps }),
    ...(same(criteria, issue.acceptanceCriteria) ? {} : { acceptanceCriteria: criteria }),
  };
}

/** Steps to reproduce and acceptance criteria: team-only, never shown to the client. */
export function IssuePlan({
  issue,
  editing,
  pending,
  disabled,
  fieldErrors,
  onEdit,
  onCancel,
  onSave,
}: {
  issue: Issue;
  editing: boolean;
  pending: boolean;
  disabled: boolean;
  fieldErrors: IssueFieldErrors | null;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (changes: UpdateIssueInput) => void;
}) {
  const steps = issue.reproSteps ?? [];
  const criteria = issue.acceptanceCriteria ?? [];
  const [stepsText, setStepsText] = useState(steps.join("\n"));
  const [criteriaText, setCriteriaText] = useState(criteria.join("\n"));
  const [errors, setErrors] = useState<{ reproSteps?: string; acceptanceCriteria?: string }>({});
  const shown = { reproSteps: errors.reproSteps ?? fieldErrors?.reproSteps, acceptanceCriteria: errors.acceptanceCriteria ?? fieldErrors?.acceptanceCriteria };

  function save() {
    const nextSteps = linesToItems(stepsText);
    const nextCriteria = linesToItems(criteriaText);
    const problems = {
      reproSteps: checkItems(nextSteps, REPRO_STEPS_MAX) ?? undefined,
      acceptanceCriteria: checkItems(nextCriteria, ACCEPTANCE_CRITERIA_MAX) ?? undefined,
    };
    if (problems.reproSteps || problems.acceptanceCriteria) return setErrors(problems);
    onSave(preparePlanUpdate(issue, nextSteps, nextCriteria));
  }

  if (editing) {
    return (
      <section aria-labelledby="issue-plan-heading" className="space-y-4 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
        <h2 id="issue-plan-heading" className="text-base font-semibold text-foreground">Steps and acceptance criteria</h2>
        <p className="text-xs text-muted-foreground">One item per line. Only the team sees these.</p>
        <div>
          <label htmlFor="issue-repro-steps" className="text-sm font-medium text-foreground">Steps to reproduce</label>
          <textarea id="issue-repro-steps" rows={5} className={`${box} mt-1`} value={stepsText} disabled={pending}
            aria-invalid={shown.reproSteps ? true : undefined} onChange={(event) => { setStepsText(event.currentTarget.value); setErrors({}); }} />
          {shown.reproSteps ? <p className="mt-1 text-sm text-danger">{shown.reproSteps}</p> : null}
        </div>
        <div>
          <label htmlFor="issue-acceptance" className="text-sm font-medium text-foreground">Acceptance criteria</label>
          <textarea id="issue-acceptance" rows={4} className={`${box} mt-1`} value={criteriaText} disabled={pending}
            aria-invalid={shown.acceptanceCriteria ? true : undefined} onChange={(event) => { setCriteriaText(event.currentTarget.value); setErrors({}); }} />
          {shown.acceptanceCriteria ? <p className="mt-1 text-sm text-danger">{shown.acceptanceCriteria}</p> : null}
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={save} disabled={pending} aria-busy={pending} className={`${button} bg-accent text-accent-foreground hover:bg-accent-hover`}>
            {pending ? "Saving…" : "Save"}
          </button>
          <button type="button" onClick={onCancel} disabled={pending} className={`${button} border border-border-strong bg-surface-raised text-foreground hover:bg-surface-muted`}>
            Cancel
          </button>
        </div>
      </section>
    );
  }

  const empty = steps.length === 0 && criteria.length === 0;
  return (
    <section aria-labelledby="issue-plan-heading" className="rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
      <div className="flex items-center gap-3">
        <h2 id="issue-plan-heading" className="flex-1 text-base font-semibold text-foreground">Steps and acceptance criteria</h2>
        <button type="button" onClick={() => { setStepsText(steps.join("\n")); setCriteriaText(criteria.join("\n")); setErrors({}); onEdit(); }}
          disabled={disabled} className={`${button} border border-border-strong bg-surface-raised text-foreground hover:bg-surface-muted`}>
          {empty ? "Add" : "Edit"}
        </button>
      </div>
      {empty ? (
        <p className="mt-2 text-sm text-muted-foreground">No steps or acceptance criteria yet. Only the team sees these.</p>
      ) : (
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <PlanList title="Steps to reproduce" items={steps} ordered />
          <PlanList title="Acceptance criteria" items={criteria} />
        </div>
      )}
      {!empty && fieldErrors?.reproSteps ? <div className="mt-3"><FormAlert>{fieldErrors.reproSteps}</FormAlert></div> : null}
    </section>
  );
}

function PlanList({ title, items, ordered = false }: { title: string; items: string[]; ordered?: boolean }) {
  const List = ordered ? "ol" : "ul";
  return (
    <div>
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      {items.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">None.</p>
      ) : (
        <List className={`mt-1 space-y-1 pl-5 text-sm leading-6 wrap-break-word text-foreground ${ordered ? "list-decimal" : "list-disc"}`}>
          {items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
        </List>
      )}
    </div>
  );
}
