"use client";

import { useState, type FormEvent } from "react";
import { agentSetupCommand, createAgentTokenSchema } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import { createAgentToken, type CreateAgentTokenResponse } from "@/lib/agents/api";
import { API_BASE_URL } from "@/lib/auth/api";

const EXPIRY_OPTIONS = [30, 90, 180, 365] as const;
const input =
  "block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const primary =
  "inline-flex h-10 items-center justify-center rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground shadow-xs hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";
const secondary =
  "inline-flex h-10 items-center justify-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

/** Creates a token and shows its secret once. Creating isn't safe to repeat, so an unknown outcome re-reads the list. */
export function AgentTokenForm({
  orgId,
  projectSlug,
  meId,
  onCreated,
  onUncertain,
  onCancel,
}: {
  orgId: string;
  projectSlug: string;
  meId: string;
  onCreated: () => void;
  /** The token may exist: the list is re-read so it can be checked or revoked. */
  onUncertain: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [days, setDays] = useState<number>(90);
  const [canAddNotes, setCanAddNotes] = useState(true);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateAgentTokenResponse | null>(null);
  const [copied, setCopied] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const parsed = createAgentTokenSchema.safeParse({ name, expiresInDays: days, canAddNotes });
    if (!parsed.success) return setMessage("Give the token a name, up to 80 characters.");
    setPending(true);
    setMessage(null);
    const outcome = await createAgentToken(orgId, projectSlug, parsed.data, meId);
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

  if (created) {
    const command = agentSetupCommand(API_BASE_URL, created.secret);
    return (
      <div className="space-y-3 rounded-md border border-accent/40 bg-surface-highlight p-4">
        <p className="text-sm font-semibold text-foreground">Token “{created.token.name}” created</p>
        <p className="text-sm text-foreground">
          <strong className="font-semibold">Copy it now. It won’t be shown again.</strong> Anyone with it can read this project’s issues
          {created.token.canAddNotes ? " and add internal notes" : ""} until {new Date(created.token.expiresAt).toLocaleDateString()}.
        </p>
        <label className="block text-xs font-medium text-muted-foreground" htmlFor="agent-setup-command">Run this in a terminal to connect Claude Code</label>
        <textarea id="agent-setup-command" readOnly rows={3} value={command} className={`${input} font-mono text-xs`}
          onFocus={(event) => event.currentTarget.select()} />
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primary} onClick={() => {
            void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => setCopied(false));
          }}>
            {copied ? "Copied" : "Copy command"}
          </button>
          <button type="button" className={secondary} onClick={onCancel}>Done</button>
        </div>
      </div>
    );
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-3 rounded-md border border-border bg-surface p-4">
      {message ? <FormAlert>{message}</FormAlert> : null}
      <div>
        <label htmlFor="agent-token-name" className="block text-sm font-medium text-foreground">Name</label>
        <input id="agent-token-name" className={`${input} mt-1`} maxLength={80} value={name} disabled={pending}
          placeholder="For example, Priya’s Claude Code" onChange={(event) => setName(event.currentTarget.value)} />
      </div>
      <div>
        <label htmlFor="agent-token-expiry" className="block text-sm font-medium text-foreground">Expires after</label>
        <select id="agent-token-expiry" className={`${input} mt-1`} value={days} disabled={pending}
          onChange={(event) => setDays(Number(event.currentTarget.value))}>
          {EXPIRY_OPTIONS.map((option) => <option key={option} value={option}>{option} days</option>)}
        </select>
      </div>
      <label className="flex items-start gap-2 text-sm text-foreground">
        <input type="checkbox" checked={canAddNotes} disabled={pending} className="mt-1 accent-accent"
          onChange={(event) => setCanAddNotes(event.currentTarget.checked)} />
        <span>
          Allow internal notes
          <span className="block text-xs text-muted-foreground">The agent can add notes only the team sees. It can never change an issue.</span>
        </span>
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={pending} aria-busy={pending}>{pending ? "Creating…" : "Create token"}</button>
        <button type="button" className={secondary} disabled={pending} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
