"use client";

import { useState, type FormEvent } from "react";
import { createDeployTokenSchema, deployCurlSnippet } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import { API_BASE_URL } from "@/lib/auth/api";
import { createDeployToken, githubActionsSnippet, type CreateDeployTokenResponse } from "@/lib/deployments/deploy-tokens-api";

const EXPIRY_OPTIONS = [30, 90, 180, 365] as const;
const input =
  "block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const primary =
  "inline-flex h-9 items-center justify-center rounded-md bg-accent px-3 text-sm font-semibold text-accent-foreground shadow-xs hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";
const secondary =
  "inline-flex h-9 items-center justify-center rounded-md border border-border-strong bg-surface-raised px-3 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

/** Creates a deploy token and shows its secret once, with the CI snippets. */
export function DeployTokenForm({
  orgId,
  projectSlug,
  environment,
  meId,
  onCreated,
  onUncertain,
  onDone,
}: {
  orgId: string;
  projectSlug: string;
  environment: { id: string; name: string };
  meId: string;
  onCreated: () => void;
  /** The token may exist: the list is re-read so it can be checked or revoked. */
  onUncertain: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [days, setDays] = useState<number>(365);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateDeployTokenResponse | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const fieldId = `deploy-token-${environment.id}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const parsed = createDeployTokenSchema.safeParse({ name, expiresInDays: days });
    if (!parsed.success) return setMessage("Give the token a name, up to 80 characters.");
    setPending(true);
    setMessage(null);
    const outcome = await createDeployToken(orgId, projectSlug, environment.id, parsed.data, meId);
    setPending(false);
    if (outcome.status === "success") {
      setCreated(outcome.data);
      return onCreated();
    }
    if (outcome.status === "unavailable") {
      setMessage("We couldn’t confirm the token was created. The list was checked again: if a new token is there, revoke it and create another, because its secret can’t be shown.");
      return onUncertain();
    }
    setMessage(outcome.status === "unauthorized" || outcome.status === "not-found" ? "Refresh the page and try again." : outcome.message);
  }

  function copy(label: string, text: string) {
    void navigator.clipboard?.writeText(text).then(() => setCopied(label), () => setCopied(null));
  }

  if (created) {
    const snippets = [
      { label: "Token", text: created.secret, rows: 1 },
      { label: "curl", text: deployCurlSnippet(API_BASE_URL), rows: 3 },
      { label: "GitHub Actions", text: githubActionsSnippet(API_BASE_URL), rows: 7 },
    ];
    return (
      <div className="space-y-3 rounded-md border border-accent/40 bg-surface-highlight p-4">
        <p className="text-sm font-semibold text-foreground">Token “{created.token.name}” created for {environment.name}</p>
        <p className="text-sm text-foreground">
          <strong className="font-semibold">Copy it now. It won’t be shown again.</strong> Store it as the CI secret{" "}
          <code className="font-mono text-xs">PINFORTH_DEPLOY_TOKEN</code>. It can only record deployments on {environment.name}, until{" "}
          {new Date(created.token.expiresAt).toLocaleDateString()}.
        </p>
        {snippets.map((snippet) => (
          <div key={snippet.label} className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`${fieldId}-${snippet.label}`} className="text-xs font-medium text-muted-foreground">{snippet.label}</label>
              <button type="button" className="text-xs font-medium text-accent underline-offset-4 hover:underline" onClick={() => copy(snippet.label, snippet.text)}>
                {copied === snippet.label ? "Copied" : `Copy ${snippet.label === "Token" ? "token" : "snippet"}`}
              </button>
            </div>
            <textarea id={`${fieldId}-${snippet.label}`} readOnly rows={snippet.rows} value={snippet.text}
              className={`${input} font-mono text-xs`} onFocus={(event) => event.currentTarget.select()} />
          </div>
        ))}
        <button type="button" className={secondary} onClick={onDone}>Done</button>
      </div>
    );
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-3 rounded-md border border-border bg-surface p-4">
      {message ? <FormAlert>{message}</FormAlert> : null}
      <div>
        <label htmlFor={`${fieldId}-name`} className="block text-sm font-medium text-foreground">Name</label>
        <input id={`${fieldId}-name`} className={`${input} mt-1`} maxLength={80} value={name} disabled={pending}
          placeholder="For example, GitHub Actions" onChange={(event) => setName(event.currentTarget.value)} />
      </div>
      <div>
        <label htmlFor={`${fieldId}-expiry`} className="block text-sm font-medium text-foreground">Expires after</label>
        <select id={`${fieldId}-expiry`} className={`${input} mt-1`} value={days} disabled={pending}
          onChange={(event) => setDays(Number(event.currentTarget.value))}>
          {EXPIRY_OPTIONS.map((option) => <option key={option} value={option}>{option} days</option>)}
        </select>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={pending} aria-busy={pending}>{pending ? "Creating…" : "Create token"}</button>
        <button type="button" className={secondary} disabled={pending} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}
