"use client";

import { useState } from "react";
import { ACCEPTANCE_CRITERIA_MAX, REPRO_STEPS_MAX, applyWriteUpSchema, type WriteUpOutput } from "@pinforth/shared";
import { checkItems, linesToItems } from "@/components/issues/issue-plan";
import { FormAlert } from "@/components/ui/form-alert";
import type { ApplyFields } from "@/lib/ai/api";
import { ISSUE_TYPES, type Issue, type IssueType } from "@/lib/issues/api";
import { ISSUE_TYPE_LABELS } from "@/lib/issues/labels";

type Field = "title" | "type" | "reproSteps" | "acceptanceCriteria";
const box =
  "block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm leading-6 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

/** Fields that differ from the issue start ticked; the rest start unticked. */
export function initialChoice(issue: Issue, output: WriteUpOutput): Record<Field, boolean> {
  const differs = (a: string[], b: string[] | undefined) => JSON.stringify(a) !== JSON.stringify(b ?? []);
  return {
    title: output.title !== issue.title,
    type: output.type !== issue.type,
    reproSteps: output.reproSteps.length > 0 && differs(output.reproSteps, issue.reproSteps),
    acceptanceCriteria: output.acceptanceCriteria.length > 0 && differs(output.acceptanceCriteria, issue.acceptanceCriteria),
  };
}

/** Builds what is applied from the ticked, possibly edited fields; null when nothing valid is ticked. */
export function prepareApply(
  use: Record<Field, boolean>,
  values: { title: string; type: IssueType; steps: string; criteria: string },
): { fields: ApplyFields } | { error: string } {
  const steps = linesToItems(values.steps);
  const criteria = linesToItems(values.criteria);
  const problem = (use.reproSteps && checkItems(steps, REPRO_STEPS_MAX)) || (use.acceptanceCriteria && checkItems(criteria, ACCEPTANCE_CRITERIA_MAX));
  if (problem) return { error: problem };
  const fields: ApplyFields = {
    ...(use.title ? { title: values.title.trim() } : {}),
    ...(use.type ? { type: values.type } : {}),
    ...(use.reproSteps ? { reproSteps: steps } : {}),
    ...(use.acceptanceCriteria ? { acceptanceCriteria: criteria } : {}),
  };
  if (Object.keys(fields).length === 0) return { error: "Tick at least one part to apply." };
  return applyWriteUpSchema.safeParse({ fields }).success ? { fields } : { error: "Keep the title under 255 characters." };
}

/** One AI write-up: tick and edit the parts to apply, or dismiss it. */
export function WriteUpReview({
  issue,
  output,
  pending,
  message,
  onApply,
  onDismiss,
}: {
  issue: Issue;
  output: WriteUpOutput;
  pending: boolean;
  message: string | null;
  onApply: (fields: ApplyFields) => void;
  onDismiss: () => void;
}) {
  const [use, setUse] = useState(() => initialChoice(issue, output));
  const [title, setTitle] = useState(output.title);
  const [type, setType] = useState<IssueType>(output.type);
  const [steps, setSteps] = useState(output.reproSteps.join("\n"));
  const [criteria, setCriteria] = useState(output.acceptanceCriteria.join("\n"));
  const [error, setError] = useState<string | null>(null);

  function apply() {
    const prepared = prepareApply(use, { title, type, steps, criteria });
    if ("error" in prepared) return setError(prepared.error);
    setError(null);
    onApply(prepared.fields);
  }

  const tick = (field: Field, label: string) => (
    <label className="flex items-center gap-2 text-sm font-medium text-foreground">
      <input type="checkbox" checked={use[field]} disabled={pending} className="accent-accent"
        onChange={(event) => { const checked = event.currentTarget.checked; setUse((current) => ({ ...current, [field]: checked })); }} />
      {label}
    </label>
  );

  return (
    <div className="space-y-4">
      <p className="text-xs leading-5 text-muted-foreground">
        Confidence: {output.confidence.toLowerCase()}. Tick what to apply and edit it first if needed. The client’s own description stays as it is.
      </p>
      <div className="space-y-1">
        {tick("title", "Title")}
        <input aria-label="Suggested title" className={box} value={title} maxLength={255} disabled={pending || !use.title}
          onChange={(event) => setTitle(event.currentTarget.value)} />
      </div>
      <div className="space-y-1">
        {tick("type", "Type")}
        <select aria-label="Suggested type" className={`${box} w-48`} value={type} disabled={pending || !use.type}
          onChange={(event) => setType(event.currentTarget.value as IssueType)}>
          {ISSUE_TYPES.map((option) => <option key={option} value={option}>{ISSUE_TYPE_LABELS[option]}</option>)}
        </select>
      </div>
      <div className="space-y-1">
        {tick("reproSteps", "Steps to reproduce (one per line)")}
        <textarea aria-label="Suggested steps to reproduce" rows={4} className={box} value={steps} disabled={pending || !use.reproSteps}
          onChange={(event) => setSteps(event.currentTarget.value)} />
      </div>
      <div className="space-y-1">
        {tick("acceptanceCriteria", "Acceptance criteria (one per line)")}
        <textarea aria-label="Suggested acceptance criteria" rows={3} className={box} value={criteria} disabled={pending || !use.acceptanceCriteria}
          onChange={(event) => setCriteria(event.currentTarget.value)} />
      </div>
      {error ?? message ? <FormAlert>{error ?? message}</FormAlert> : null}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={apply} disabled={pending} aria-busy={pending}
          className="inline-flex h-10 items-center rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground shadow-xs hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60">
          {pending ? "Applying…" : "Apply selected"}
        </button>
        <button type="button" onClick={onDismiss} disabled={pending}
          className="inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60">
          Dismiss
        </button>
      </div>
    </div>
  );
}
