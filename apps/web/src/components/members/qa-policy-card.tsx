"use client";

import { useState } from "react";
import { useAuth } from "@/lib/auth/context";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { updateQaRequiredForTests } from "@/lib/organizations/work-roles-api";

/** "Only QA can record test results" (team-and-integrations-v1 §2). Hidden when the API doesn't send it. */
export function QaPolicyCard({
  organization,
  onSaved,
  onLogin,
}: {
  organization: OrganizationSummary;
  /** Re-reads the workspace so other screens see the new setting. */
  onSaved: () => void;
  onLogin: () => void;
}) {
  const { user } = useAuth();
  const [saved, setSaved] = useState<{ orgId: string; value: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const fromContext = organization.qaRequiredForTests;
  if (fromContext === undefined) return null;
  const value = saved && saved.orgId === organization.id ? saved.value : fromContext;
  const canEdit = (organization.role === "OWNER" || organization.role === "ADMIN") && user !== null;

  async function change(next: boolean) {
    if (!user || pending) return;
    setPending(true);
    setMessage(null);
    const outcome = await updateQaRequiredForTests(organization.id, next, user.id);
    setPending(false);
    if (outcome.status === "success") {
      setSaved({ orgId: organization.id, value: outcome.data.qaRequiredForTests });
      return onSaved();
    }
    if (outcome.status === "unauthorized") return onLogin();
    setMessage(
      outcome.status === "not-found"
        ? "Refresh the page and try again."
        : outcome.status === "unavailable"
          ? "We couldn’t confirm the change. Refresh the page to check it."
          : outcome.message,
    );
  }

  return (
    <section aria-labelledby="qa-policy-heading" className="rounded-lg border border-border bg-surface-raised p-4 shadow-xs">
      <h2 id="qa-policy-heading" className="text-sm font-semibold text-foreground">Testing</h2>
      {canEdit ? (
        <label className="mt-2 flex items-start gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            className="mt-1 accent-accent"
            checked={value}
            disabled={pending}
            onChange={(event) => void change(event.currentTarget.checked)}
          />
          <span>
            Only QA can record test results
            <span className="block text-xs leading-5 text-muted-foreground">
              When this is on, only members marked QA can pass or fail a fix. Mark at least one member as QA first.
            </span>
          </span>
        </label>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">
          {value ? "Only QA members can record test results." : "Any member can record test results."}
        </p>
      )}
      {pending ? <p role="status" className="mt-1 text-xs text-muted-foreground">Saving…</p> : null}
      {message ? <p role="alert" className="mt-1 text-xs text-danger">{message}</p> : null}
    </section>
  );
}
