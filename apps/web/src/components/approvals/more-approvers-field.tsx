"use client";

import { MAX_APPROVERS } from "@pinforth/shared";

const input =
  "block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";
const link = "text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

type Approver = { name: string; email: string };

/** Approvers after the first. Everyone listed must approve before the version is approved. */
export function MoreApproversField({
  approvers,
  disabled,
  error,
  onChange,
}: {
  approvers: Approver[];
  disabled: boolean;
  error?: string;
  onChange: (approvers: Approver[]) => void;
}) {
  const edit = (index: number, change: Partial<Approver>) =>
    onChange(approvers.map((approver, at) => (at === index ? { ...approver, ...change } : approver)));

  return (
    <fieldset className="space-y-3">
      <legend className="sr-only">Other approvers</legend>
      {approvers.map((approver, index) => (
        <div key={index} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
          <label className="text-sm text-foreground">
            Approver {index + 2}’s name
            <input className={`${input} mt-1`} value={approver.name} maxLength={160} disabled={disabled} autoComplete="off"
              onChange={(event) => edit(index, { name: event.currentTarget.value })} />
          </label>
          <label className="text-sm text-foreground">
            Approver {index + 2}’s email
            <input className={`${input} mt-1`} type="email" value={approver.email} maxLength={320} disabled={disabled} autoComplete="off"
              onChange={(event) => edit(index, { email: event.currentTarget.value })} />
          </label>
          <button type="button" disabled={disabled} className={`${link} h-10 text-danger`}
            onClick={() => onChange(approvers.filter((_, at) => at !== index))}>
            Remove<span className="sr-only"> approver {index + 2}</span>
          </button>
        </div>
      ))}
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {approvers.length + 1 < MAX_APPROVERS ? (
        <button type="button" disabled={disabled} className={`${link} text-accent`}
          onClick={() => onChange([...approvers, { name: "", email: "" }])}>
          Add another approver
        </button>
      ) : null}
      {approvers.length > 0 ? (
        <p className="text-xs text-muted-foreground">Each approver gets a personal link. The version is approved only when all of them approve.</p>
      ) : null}
    </fieldset>
  );
}
