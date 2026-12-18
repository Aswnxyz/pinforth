"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { formatDateTime } from "@/lib/approvals/approval-values";
import { useAuth } from "@/lib/auth/context";
import { copyChecklistTicks, getDeploymentChecklist, setChecklistTick, type ChecklistEntry } from "@/lib/checklists/api";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

const link = "text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

async function load(orgId: string, projectSlug: string, environmentId: string, deploymentId: string): Promise<LoadState<ChecklistEntry[]>> {
  const outcome = await getDeploymentChecklist(orgId, projectSlug, environmentId, deploymentId);
  if (outcome.status === "success") return { kind: "ready", data: outcome.data };
  if (outcome.status === "unauthorized") return { kind: "login" };
  if (outcome.status === "not-found") return { kind: "not-found" };
  return { kind: "unavailable", message: "message" in outcome ? outcome.message : "" };
}

/** The release checklist for one deployment. A tick here never counts for another version. */
export function DeploymentChecklist({
  orgId,
  projectSlug,
  environmentId,
  deployment,
  otherDeployments,
  onChanged,
}: {
  orgId: string;
  projectSlug: string;
  environmentId: string;
  deployment: { id: string; label: string };
  /** Other versions of this environment, newest first, to copy ticks from. */
  otherDeployments: { id: string; label: string }[];
  /** A tick changed: readiness is re-read. */
  onChanged: () => void;
}) {
  const { user } = useAuth();
  const checklist = useGuardedLoad(`${orgId}|${projectSlug}|${deployment.id}`, () => load(orgId, projectSlug, environmentId, deployment.id));
  const [busy, setBusy] = useState<string | null>(null);
  const [source, setSource] = useState(otherDeployments[0]?.id ?? "");
  const [message, setMessage] = useState<string | null>(null);
  const { state } = checklist;

  async function tick(entry: ChecklistEntry, checked: boolean) {
    if (!user || busy) return;
    const forKey = checklist.key;
    setBusy(entry.item.id);
    setMessage(null);
    const outcome = await setChecklistTick(orgId, projectSlug, environmentId, deployment.id, entry.item.id, { checked }, user.id);
    setBusy(null);
    if (outcome.status !== "success") return setMessage(`That change wasn’t saved. ${"message" in outcome ? outcome.message : "Refresh and try again."}`);
    checklist.update(forKey, (entries) => entries.map((item) => (item.item.id === entry.item.id ? outcome.data : item)));
    onChanged();
  }

  async function copy() {
    if (!user || busy || !source) return;
    const forKey = checklist.key;
    setBusy("copy");
    setMessage(null);
    const outcome = await copyChecklistTicks(orgId, projectSlug, environmentId, deployment.id, source, user.id);
    setBusy(null);
    if (outcome.status !== "success") return setMessage(`Nothing was copied. ${"message" in outcome ? outcome.message : "Refresh and try again."}`);
    checklist.update(forKey, () => outcome.data.entries);
    setMessage(outcome.data.copied === 0 ? "Nothing new to copy." : `Copied ${outcome.data.copied} ${outcome.data.copied === 1 ? "tick" : "ticks"} in your name.`);
    onChanged();
  }

  return (
    <section aria-labelledby="deployment-checklist-heading" className="space-y-3 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
      <div>
        <h3 id="deployment-checklist-heading" className="text-base font-semibold text-foreground">Release checklist for {deployment.label}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">Ticks count only for this version.</p>
      </div>
      {message ? <p role="status" className="text-sm text-muted-foreground">{message}</p> : null}

      {state.kind === "ready" ? (
        state.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">This project has no checklist items yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {state.data.map((entry) => (
              <li key={entry.item.id} className="flex items-start gap-3 py-2">
                <input type="checkbox" checked={entry.check !== null} disabled={!user || busy !== null}
                  aria-label={`${entry.item.title} done on ${deployment.label}`}
                  onChange={(event) => void tick(entry, event.currentTarget.checked)} className="mt-1 size-4 accent-accent" />
                <div className="min-w-0 text-sm">
                  <p className="text-foreground">
                    {entry.item.title}
                    {entry.item.required ? <span className="ml-2 text-xs font-medium text-status-blocked">Required</span> : null}
                    {!entry.item.visibleToClient ? <span className="ml-2 text-xs text-muted-foreground">Team only</span> : null}
                  </p>
                  {entry.check ? (
                    <p className="text-xs text-muted-foreground">
                      Ticked by {entry.check.checkedBy?.name?.trim() || "a former member"} on {formatDateTime(entry.check.checkedAt)}
                      {entry.check.copiedFrom ? ` · copied from ${entry.check.copiedFrom.label}` : ""}
                      {entry.check.note ? ` · ${entry.check.note}` : ""}
                    </p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )
      ) : state.kind === "loading" || state.kind === "login" ? (
        <p role="status" className="text-sm text-muted-foreground">Loading the checklist…</p>
      ) : (
        <div className="space-y-2">
          <FormAlert>We couldn’t load the checklist.</FormAlert>
          <button type="button" onClick={checklist.retry} className={`${link} text-accent`}>Try again</button>
        </div>
      )}

      {state.kind === "ready" && state.data.length > 0 && otherDeployments.length > 0 && user ? (
        <div className="flex flex-wrap items-end gap-2 border-t border-border pt-3">
          <label className="text-sm text-foreground">
            Copy ticks from
            <select value={source} disabled={busy !== null} onChange={(event) => setSource(event.currentTarget.value)}
              className="ml-2 rounded-md border border-border-strong bg-surface px-2 py-1 text-sm">
              {otherDeployments.map((other) => <option key={other.id} value={other.id}>{other.label}</option>)}
            </select>
          </label>
          <button type="button" onClick={() => void copy()} disabled={busy !== null || !source} className={`${link} text-accent`}>
            {busy === "copy" ? "Copying…" : "Copy ticks"}
          </button>
          <p className="w-full text-xs text-muted-foreground">Only fills items not yet ticked here. Copied ticks are recorded in your name.</p>
        </div>
      ) : null}
    </section>
  );
}
