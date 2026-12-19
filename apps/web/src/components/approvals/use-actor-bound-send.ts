"use client";

import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ApprovalApiOutcome } from "@/lib/approvals/api";

type Sent<Input> = { input: Input; actorId: string };
type SendState<Input> = {
  sent: Sent<Input>;
  pending: boolean;
  recovering: boolean;
  actorMismatch: boolean;
};

const states = new Map<string, SendState<unknown>>();
const mountCounts = new Map<string, number>();
const listeners = new Set<() => void>();
const storageKey = (scope: string) => `pinforth:approval-create:v1:${scope}`;

function publish(scope: string, state: SendState<unknown> | null) {
  if (state) states.set(scope, state);
  else states.delete(scope);
  for (const listener of listeners) listener();
}

function persist<Input>(scope: string, state: SendState<Input> | null) {
  try {
    if (typeof window === "undefined") return;
    if (state) {
      window.sessionStorage.setItem(storageKey(scope), JSON.stringify({ version: 1, ...state }));
    } else {
      window.sessionStorage.removeItem(storageKey(scope));
    }
  } catch {
    // The module store still preserves recovery across App Router transitions.
  }
}

function restore<Input>(scope: string, actorId: string, validInput: (value: unknown) => value is Input): SendState<Input> | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.sessionStorage.getItem(storageKey(scope));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    const sent = row.sent;
    if (row.version !== 1 || !sent || typeof sent !== "object") return null;
    const stored = sent as Record<string, unknown>;
    if (stored.actorId !== actorId || !validInput(stored.input)) {
      window.sessionStorage.removeItem(storageKey(scope));
      return null;
    }
    return {
      sent: { actorId, input: stored.input },
      pending: false,
      recovering: true,
      actorMismatch: row.actorMismatch === true,
    };
  } catch {
    // Storage may be disabled or contain malformed/stale data.
    try { window.sessionStorage.removeItem(storageKey(scope)); } catch { /* ignore */ }
    return null;
  }
}

/**
 * An actor-bound mutation coordinator. Optional persistence is for idempotent
 * writes whose exact payload can safely be replayed.
 */
export function useActorBoundSend<Input, Data>(
  send: (input: Input, actorId: string) => Promise<ApprovalApiOutcome<Data>>,
  options: {
    scope: string | null;
    actorId: string | null;
    validInput?: (value: unknown) => value is Input;
  },
) {
  const scope = options.scope;
  const actorId = options.actorId;
  const owner = useRef<{ scope: string | null } | null>(null);
  const snapshot = () => scope ? states.get(scope) as SendState<Input> | undefined ?? null : null;
  const state = useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot,
    () => null,
  );

  useLayoutEffect(() => {
    const mounted = { scope };
    owner.current = mounted;
    if (scope) {
      mountCounts.set(scope, (mountCounts.get(scope) ?? 0) + 1);
      if (actorId && !states.has(scope) && options.validInput) {
        const restored = restore(scope, actorId, options.validInput);
        if (restored) publish(scope, restored as SendState<unknown>);
      }
    }
    return () => {
      if (owner.current === mounted) owner.current = null;
      if (scope) {
        const remaining = (mountCounts.get(scope) ?? 1) - 1;
        if (remaining <= 0) {
          mountCounts.delete(scope);
          // Reloads restore the unresolved exact request from sessionStorage.
          if (states.get(scope)?.recovering) states.delete(scope);
        } else mountCounts.set(scope, remaining);
      }
    };
  }, [scope, actorId, options.validInput]);

  async function run(sent: Sent<Input>, retry: boolean): Promise<ApprovalApiOutcome<Data> | null> {
    if (!scope || !actorId || sent.actorId !== actorId) return null;
    const current = snapshot();
    if ((current?.pending || current?.actorMismatch) || (current && !retry) || (!current && retry)) return null;
    const mounted = owner.current;
    if (mounted?.scope !== scope) return null;

    const pendingState: SendState<Input> = {
      sent,
      pending: true,
      recovering: retry || current?.recovering === true,
      actorMismatch: false,
    };
    if (options.validInput) persist(scope, pendingState);
    publish(scope, pendingState as SendState<unknown>);

    let outcome: ApprovalApiOutcome<Data>;
    try {
      outcome = await send(sent.input, sent.actorId);
    } catch {
      outcome = { status: "unavailable", message: "The request could not be confirmed." };
    }

    const actorMismatch = outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH";
    const keep = outcome.status === "unavailable" || actorMismatch ||
      (pendingState.recovering && (outcome.status === "unauthorized" || outcome.status === "forbidden"));
    if (keep) {
      const next: SendState<Input> = { sent, pending: false, recovering: true, actorMismatch };
      persist(scope, options.validInput ? next : null);
      if ((mountCounts.get(scope) ?? 0) > 0) publish(scope, next as SendState<unknown>);
      else states.delete(scope);
    } else {
      persist(scope, null);
      publish(scope, null);
    }

    // A late response may settle durable state, but it must not update a view
    // that now belongs to another account, request, or route instance.
    if (owner.current !== mounted) return null;
    return outcome;
  }

  async function reconcile(checkActor: () => Promise<string | null>) {
    const current = snapshot();
    if (!scope || !current?.actorMismatch || current.pending) return;
    publish(scope, { ...current, pending: true });
    let matches = false;
    try {
      matches = await checkActor() === current.sent.actorId;
    } finally {
      const latest = snapshot();
      if (latest?.sent.actorId !== current.sent.actorId) return;
      const next = { ...latest, pending: false, actorMismatch: !matches };
      persist(scope, options.validInput ? next : null);
      publish(scope, next as SendState<unknown>);
    }
  }

  return {
    pending: state?.pending ?? false,
    unconfirmed: state?.recovering ? state.sent : null,
    actorMismatch: state?.actorMismatch ?? false,
    send: (input: Input, initiatingActor: string) =>
      state?.recovering ? Promise.resolve(null) : run({ input, actorId: initiatingActor }, false),
    resend: () => state?.recovering ? run(state.sent, true) : Promise.resolve(null),
    reconcile,
    abandon: () => {
      const current = snapshot();
      if (!scope || !current?.recovering || current.pending) return;
      persist(scope, null);
      publish(scope, null);
    },
  };
}
