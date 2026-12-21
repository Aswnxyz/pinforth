"use client";

import { useState, type FormEvent } from "react";
import { MAX_CHECKLIST_ITEMS } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import { useAuth } from "@/lib/auth/context";
import {
  addChecklistItem,
  archiveChecklistItem,
  listChecklistItems,
  reorderChecklist,
  updateChecklistItem,
  type ChecklistItem,
  type ChecklistOutcome,
} from "@/lib/checklists/api";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

const link = "text-xs font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50";

async function load(orgId: string, projectSlug: string): Promise<LoadState<ChecklistItem[]>> {
  const outcome = await listChecklistItems(orgId, projectSlug);
  if (outcome.status === "success") return { kind: "ready", data: outcome.data };
  if (outcome.status === "unauthorized") return { kind: "login" };
  if (outcome.status === "not-found") return { kind: "not-found" };
  return { kind: "unavailable", message: "message" in outcome ? outcome.message : "" };
}

/** Owners and admins define the project's checklist. Editing it never changes requests already sent. */
export function ChecklistEditor({ orgId, projectSlug, onChanged }: { orgId: string; projectSlug: string; onChanged: () => void }) {
  const { user } = useAuth();
  const list = useGuardedLoad(`${orgId}|${projectSlug}`, () => load(orgId, projectSlug));
  const [title, setTitle] = useState("");
  const [required, setRequired] = useState(true);
  const [visibleToClient, setVisibleToClient] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { state } = list;

  async function run<T>(request: (actor: string) => Promise<ChecklistOutcome<T>>, done?: (data: T) => void) {
    if (!user || busy) return false;
    setBusy(true);
    setMessage(null);
    const outcome = await request(user.id);
    setBusy(false);
    if (outcome.status !== "success") {
      setMessage(`That change wasn’t saved. ${"message" in outcome ? outcome.message : "Refresh and try again."}`);
      list.retry();
      return false;
    }
    done?.(outcome.data);
    list.retry();
    onChanged();
    return true;
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return setMessage("Give the item a title.");
    const saved = await run((actor) => addChecklistItem(orgId, projectSlug, { title, required, visibleToClient }, actor));
    if (saved) setTitle("");
  }

  function move(items: ChecklistItem[], index: number, by: -1 | 1) {
    const order = items.map((item) => item.id);
    [order[index], order[index + by]] = [order[index + by], order[index]];
    void run((actor) => reorderChecklist(orgId, projectSlug, order, actor));
  }

  return (
    <details className="rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
      <summary className="cursor-pointer text-sm font-semibold text-foreground">Edit checklist items</summary>
      <div className="mt-3 space-y-3">
        <p className="text-xs text-muted-foreground">Requests already sent keep the checklist they were sent with.</p>
        {message ? <FormAlert>{message}</FormAlert> : null}
        {state.kind === "ready" ? (
          <ul className="divide-y divide-border">
            {state.data.map((item, index) => (
              <li key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-sm">
                <span className="min-w-0 flex-1 text-foreground">{item.title}</span>
                <label className="flex items-center gap-1 text-xs">
                  <input type="checkbox" checked={item.required} disabled={busy} className="accent-accent"
                    onChange={(event) => { const next = event.currentTarget.checked; void run((actor) => updateChecklistItem(orgId, projectSlug, item.id, { required: next }, actor)); }} />
                  Required
                </label>
                <label className="flex items-center gap-1 text-xs">
                  <input type="checkbox" checked={item.visibleToClient} disabled={busy} className="accent-accent"
                    onChange={(event) => { const next = event.currentTarget.checked; void run((actor) => updateChecklistItem(orgId, projectSlug, item.id, { visibleToClient: next }, actor)); }} />
                  Client sees it
                </label>
                <button type="button" className={link} disabled={busy || index === 0} onClick={() => move(state.data, index, -1)}>
                  Up<span className="sr-only"> {item.title}</span>
                </button>
                <button type="button" className={link} disabled={busy || index === state.data.length - 1} onClick={() => move(state.data, index, 1)}>
                  Down<span className="sr-only"> {item.title}</span>
                </button>
                <button type="button" className={`${link} text-danger`} disabled={busy}
                  onClick={() => void run((actor) => archiveChecklistItem(orgId, projectSlug, item.id, actor))}>
                  Archive<span className="sr-only"> {item.title}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : state.kind === "loading" || state.kind === "login" ? (
          <p role="status" className="text-sm text-muted-foreground">Loading items…</p>
        ) : (
          <button type="button" className={`${link} text-accent`} onClick={list.retry}>Couldn’t load the items. Try again</button>
        )}
        {state.kind === "ready" && state.data.length < MAX_CHECKLIST_ITEMS ? (
          <form noValidate onSubmit={add} className="flex flex-wrap items-end gap-3 border-t border-border pt-3">
            <label className="min-w-48 flex-1 text-sm text-foreground">
              New item
              <input value={title} maxLength={200} disabled={busy} onChange={(event) => setTitle(event.currentTarget.value)}
                placeholder="For example, forms tested on mobile"
                className="mt-1 block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm" />
            </label>
            <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={required} disabled={busy}
              onChange={(event) => setRequired(event.currentTarget.checked)} className="accent-accent" /> Required</label>
            <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={visibleToClient} disabled={busy}
              onChange={(event) => setVisibleToClient(event.currentTarget.checked)} className="accent-accent" /> Client sees it</label>
            <button type="submit" disabled={busy}
              className="inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground hover:bg-surface-muted disabled:opacity-60">
              Add item
            </button>
          </form>
        ) : null}
      </div>
    </details>
  );
}
