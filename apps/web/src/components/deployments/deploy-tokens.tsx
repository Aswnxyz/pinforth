"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { useAuth } from "@/lib/auth/context";
import { deployTokenState, listDeployTokens, revokeDeployToken, type DeployToken } from "@/lib/deployments/deploy-tokens-api";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import { DeployTokenForm } from "./deploy-token-form";

const STATE_LABELS = { active: "Active", expired: "Expired", revoked: "Revoked" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const link =
  "text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

async function load(orgId: string, projectSlug: string, environmentId: string): Promise<LoadState<DeployToken[]>> {
  const outcome = await listDeployTokens(orgId, projectSlug, environmentId);
  if (outcome.status === "success") return { kind: "ready", data: outcome.data.tokens };
  if (outcome.status === "unauthorized") return { kind: "login" };
  if (outcome.status === "not-found") return { kind: "not-found" };
  return { kind: "unavailable", message: "message" in outcome ? outcome.message : "Try again." };
}

/** CI deploy tokens for one environment (team-and-integrations-v1 §4). */
export function DeployTokens({
  orgId,
  projectSlug,
  environment,
  canManage,
}: {
  orgId: string;
  projectSlug: string;
  environment: { id: string; name: string };
  canManage: boolean;
}) {
  const { user } = useAuth();
  const tokens = useGuardedLoad(`${orgId}|${projectSlug}|${environment.id}`, () => load(orgId, projectSlug, environment.id));
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { state } = tokens;

  async function revoke(token: DeployToken) {
    if (!user || revoking) return;
    const forKey = tokens.key;
    setRevoking(true);
    setMessage(null);
    const outcome = await revokeDeployToken(orgId, projectSlug, environment.id, token.id, user.id);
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
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-sm text-muted-foreground">
          Deploy tokens let CI record deployments on {environment.name} automatically.
        </p>
        {canManage && user && !creating ? (
          <button type="button" className={`${link} text-accent`} onClick={() => { setMessage(null); setCreating(true); }}>
            Create deploy token<span className="sr-only"> for {environment.name}</span>
          </button>
        ) : null}
      </div>

      {creating && user ? (
        <DeployTokenForm orgId={orgId} projectSlug={projectSlug} environment={environment} meId={user.id}
          onCreated={tokens.retry} onUncertain={tokens.retry} onDone={() => setCreating(false)} />
      ) : null}

      {message ? <FormAlert>{message}</FormAlert> : null}

      {state.kind === "ready" ? (
        state.data.length === 0 ? (
          <p className="text-xs text-muted-foreground">No deploy tokens yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border bg-surface-raised">
            {state.data.map((token) => {
              const status = deployTokenState(token);
              return (
                <li key={token.id} className="space-y-1 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-sm font-medium text-foreground">{token.name}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-xs ${status === "active" ? "border-accent/40 text-accent" : "border-border text-muted-foreground"}`}>
                      {STATE_LABELS[status]}
                    </span>
                    {canManage && status === "active" && confirming !== token.id ? (
                      <button type="button" className={`${link} ml-auto text-danger`} onClick={() => setConfirming(token.id)}>
                        Revoke<span className="sr-only"> {token.name}</span>
                      </button>
                    ) : null}
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">
                    Created by {token.createdBy?.name?.trim() || "a former member"} on {day(token.createdAt)} ·{" "}
                    {token.revokedAt ? `revoked ${day(token.revokedAt)}` : `expires ${day(token.expiresAt)}`} ·{" "}
                    {token.lastUsedAt ? `last used ${day(token.lastUsedAt)}` : "never used"}
                  </p>
                  {confirming === token.id ? (
                    <div role="alertdialog" aria-label={`Revoke ${token.name}?`} className="flex flex-wrap items-center gap-3 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
                      <span className="text-foreground">Revoke “{token.name}”? CI using it can no longer record deployments.</span>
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
        <p role="status" className="text-xs text-muted-foreground">Loading deploy tokens…</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Couldn’t load the deploy tokens.{" "}
          <button type="button" onClick={tokens.retry} className={`${link} text-accent`}>Try again</button>
        </p>
      )}
    </div>
  );
}
