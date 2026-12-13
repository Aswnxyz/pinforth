"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { getAiSettings, updateAiSettings, type AiSettingsResponse } from "@/lib/ai/api";
import { useAuth } from "@/lib/auth/context";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

async function load(orgId: string): Promise<LoadState<AiSettingsResponse>> {
  const outcome = await getAiSettings(orgId);
  if (outcome.status === "success") return { kind: "ready", data: outcome.data };
  if (outcome.status === "unauthorized") return { kind: "login" };
  if (outcome.status === "not-found") return { kind: "not-found" };
  return { kind: "unavailable", message: "message" in outcome ? outcome.message : "Try again." };
}

const SENT = [
  "The issue’s title, description and type",
  "The page path and the selected element",
  "The screen size, browser and language",
];
const NEVER_SENT = "Never sent: client names or emails, comments, files, or full page addresses.";

/**
 * The workspace's AI switch and usage. Owners change it; everyone else sees it.
 * The server can still keep AI off (`available: false`) whatever the switch says.
 */
export function AiSettingsCard({ orgId, isOwner }: { orgId: string; isOwner: boolean }) {
  const { user } = useAuth();
  const settings = useGuardedLoad(orgId, () => load(orgId));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { state } = settings;

  async function toggle(enabled: boolean) {
    if (!user || saving) return;
    const forKey = settings.key;
    setSaving(true);
    setMessage(null);
    const outcome = await updateAiSettings(orgId, enabled, user.id);
    setSaving(false);
    if (outcome.status === "success") return settings.update(forKey, () => outcome.data);
    setMessage(
      outcome.status === "forbidden" || outcome.status === "conflict" || outcome.status === "rejected" || outcome.status === "unavailable"
        ? `Your change wasn’t saved. ${outcome.message}`
        : "Your change wasn’t saved. Refresh the page and try again.",
    );
  }

  return (
    <section aria-labelledby="ai-settings-heading" className="rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8">
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">AI assistance</p>
      <h2 id="ai-settings-heading" className="mt-1 text-base font-semibold text-foreground">Suggested write-ups and duplicates</h2>
      <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
        AI can suggest a clearer title, steps to reproduce and acceptance criteria, and point out likely duplicates. A person always decides what to apply.
      </p>

      {message ? <div className="mt-4"><FormAlert>{message}</FormAlert></div> : null}

      {state.kind === "ready" ? (
        <div className="mt-5 space-y-4">
          {!state.data.available ? (
            <p role="status" className="rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2 text-sm text-status-qa-pending-foreground">
              AI suggestions aren’t available on this server right now, so nothing is sent{state.data.enabled ? " even though the workspace switch is on" : ""}.
            </p>
          ) : null}

          <label className="flex items-start justify-between gap-4 text-sm text-foreground">
            <span>
              <span className="font-medium">Allow AI suggestions in this workspace</span>
              <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                {isOwner ? "Only owners can change this." : "Only workspace owners can change this."}
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={state.data.enabled}
              disabled={!isOwner || saving || !user}
              aria-busy={saving}
              onChange={(event) => void toggle(event.currentTarget.checked)}
              className="mt-0.5 size-5 shrink-0 accent-accent disabled:opacity-60"
            />
          </label>

          <div className="rounded-md border border-border bg-surface p-3 text-sm">
            <p className="font-medium text-foreground">What is sent to the AI provider</p>
            <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-muted-foreground">
              {SENT.map((item) => <li key={item}>{item}</li>)}
            </ul>
            <p className="mt-1.5 text-muted-foreground">{NEVER_SENT}</p>
          </div>

          <p className="text-sm text-muted-foreground">
            {state.data.usedThisMonth} of {state.data.monthlyLimit} AI requests used this month. Resets on{" "}
            {new Date(state.data.resetsAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}.
          </p>
        </div>
      ) : state.kind === "loading" || state.kind === "login" ? (
        <p role="status" className="mt-5 text-sm text-muted-foreground">Loading AI settings…</p>
      ) : (
        <div className="mt-5 space-y-3">
          <FormAlert>We couldn’t load the AI settings.</FormAlert>
          <button type="button" onClick={settings.retry}
            className="inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
            Try again
          </button>
        </div>
      )}
    </section>
  );
}
