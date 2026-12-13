"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { listAgentTokens, revokeAgentToken, tokenState, type AgentToken } from "@/lib/agents/api";
import { useAuth } from "@/lib/auth/context";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import { AgentTokenForm } from "./agent-token-form";

const STATE_LABELS = { active: "Active", expired: "Expired", revoked: "Revoked" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const link =
  "text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60";

async function load(orgId: string, projectSlug: string): Promise<LoadState<AgentToken[]>> {
  const outcome = await listAgentTokens(orgId, projectSlug);
  if (outcome.status === "success") return { kind: "ready", data: outcome.data.tokens };
  if (outcome.status === "unauthorized") return { kind: "login" };
  if (outcome.status === "not-found") return { kind: "not-found" };
  return { kind: "unavailable", message: "message" in outcome ? outcome.message : "Try again." };
}

/** Tokens that let a developer's coding agent read this project's issues (agent-access-v1). */
export function AgentTokensSection({ orgId, projectSlug, canManage }: { orgId: string; projectSlug: string; canManage: boolean }) {
  const { user } = useAuth();
  const tokens = useGuardedLoad(`${orgId}|${projectSlug}`, () => load(orgId, projectSlug));
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { state } = tokens;

  async function revoke(token: AgentToken) {
    if (!user || revoking) return;
    const forKey = tokens.key;
    setRevoking(true);
    setMessage(null);
    const outcome = await revokeAgentToken(orgId, projectSlug, token.id, user.id);
    setRevoking(false);
    setConfirming(null);
    if (outcome.status === "success") {
      return tokens.update(forKey, (list) => list.map((item) => (item.id === token.id ? outcome.data.token : item)));
    }
    setMessage(outcome.status === "unavailable"
      ? "We couldn’t confirm the token was revoked. Revoke it again to make sure; that’s safe."
      : "message" in outcome ? outcome.message : "Refresh the page and try again.");
  }

  return (
    <section aria-labelledby="agent-tokens-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex-1">
          <h2 id="agent-tokens-heading" className="text-lg font-semibold tracking-tight text-foreground">Coding agents</h2>
          <p className="mt-0.5 text-sm leading-6 text-muted-foreground">
            Let a developer’s coding agent, such as Claude Code, read this project’s issues. Agents can’t change issues, fixes, tests or approvals.
          </p>
        </div>
        {canManage && user && !creating ? (
          <button type="button" onClick={() => { setMessage(null); setCreating(true); }}
            className="inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
            Create token
          </button>
        ) : null}
      </div>

      {creating && user ? (
        <AgentTokenForm orgId={orgId} projectSlug={projectSlug} meId={user.id}
          onCreated={tokens.retry} onUncertain={tokens.retry} onCancel={() => setCreating(false)} />
      ) : null}

      {message ? <FormAlert>{message}</FormAlert> : null}

      {state.kind === "ready" ? (
        state.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No tokens yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border bg-surface-raised">
            {state.data.map((token) => {
              const status = tokenState(token);
              return (
                <li key={token.id} className="space-y-2 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium text-foreground">{token.name}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-xs ${status === "active" ? "border-accent/40 text-accent" : "border-border text-muted-foreground"}`}>
                      {STATE_LABELS[status]}
                    </span>
                    {canManage && status === "active" && confirming !== token.id ? (
                      <button type="button" className={`${link} ml-auto text-danger`} onClick={() => setConfirming(token.id)}>Revoke</button>
                    ) : null}
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">
                    Created by {token.createdBy?.name?.trim() || "a former member"} on {day(token.createdAt)} ·{" "}
                    {token.revokedAt ? `revoked ${day(token.revokedAt)}` : `expires ${day(token.expiresAt)}`} ·{" "}
                    {token.lastUsedAt ? `last used ${day(token.lastUsedAt)}` : "never used"} ·{" "}
                    {token.canAddNotes ? "can add internal notes" : "read only"}
                  </p>
                  {confirming === token.id ? (
                    <div role="alertdialog" aria-label={`Revoke ${token.name}?`} className="flex flex-wrap items-center gap-3 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
                      <span className="text-foreground">Revoke “{token.name}”? Its agent stops working at once.</span>
                      <button type="button" className={`${link} text-danger`} disabled={revoking} onClick={() => void revoke(token)}>
                        {revoking ? "Revoking…" : "Revoke token"}
                      </button>
                      <button type="button" className={`${link} text-muted-foreground`} disabled={revoking} onClick={() => setConfirming(null)}>Keep it</button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )
      ) : state.kind === "loading" || state.kind === "login" ? (
        <p role="status" className="text-sm text-muted-foreground">Loading tokens…</p>
      ) : (
        <div className="space-y-2">
          <FormAlert>We couldn’t load the coding-agent tokens.</FormAlert>
          <button type="button" onClick={tokens.retry} className={`${link} text-accent`}>Try again</button>
        </div>
      )}
    </section>
  );
}
