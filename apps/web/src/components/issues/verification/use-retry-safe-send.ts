"use client";

import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  createFixSubmissionSchema,
  createVerificationSchema,
  type CreateFixSubmissionInput,
  type CreateVerificationInput,
} from "@pinforth/shared";
import type { VerificationApiOutcome } from "@/lib/issues/verification-api";

type RetryRequest =
  | { kind: "fix"; input: CreateFixSubmissionInput }
  | { kind: "test"; input: CreateVerificationInput };

type SendState = { request: RetryRequest; pending: boolean; recovering: boolean; actorMismatch: boolean };

// In-flight requests survive route changes. The tab's storage also keeps the
// original request if the page reloads before receiving a definitive answer.
const requests = new Map<string, SendState>();
const listeners = new Set<() => void>();
const storageKey = (scope: string) => `pinforth:verification-request:v1:${scope}`;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(scope: string, state: SendState | null) {
  if (state) requests.set(scope, state);
  else requests.delete(scope);
  for (const listener of listeners) listener();
}

function persist(scope: string, expectedActorId: string, request: RetryRequest | null) {
  try {
    if (request) sessionStorage.setItem(storageKey(scope), JSON.stringify({ ...request, expectedActorId }));
    else sessionStorage.removeItem(storageKey(scope));
  } catch {
    // The in-memory request still survives client-side navigation.
  }
}

function restore(scope: string, expectedActorId: string): RetryRequest | null {
  try {
    const raw = sessionStorage.getItem(storageKey(scope));
    if (!raw) return null;
    const request = JSON.parse(raw) as (RetryRequest & { expectedActorId?: string }) | null;
    // Early entries already encoded their actor in the storage key.
    if (request?.expectedActorId !== undefined && request.expectedActorId !== expectedActorId) return null;
    if (request?.kind === "fix" && createFixSubmissionSchema.safeParse(request.input).success) return request;
    if (request?.kind === "test" && createVerificationSchema.safeParse(request.input).success) return request;
  } catch {
    // Storage can be unavailable or contain data from outside this application.
  }
  return null;
}

export function useRetrySafeSend(expectedActorId: string | null, issueScope: string | null, begin: () => boolean) {
  const scope = expectedActorId && issueScope ? `${expectedActorId}|${issueScope}` : null;
  const mount = useRef<{ scope: string | null } | null>(null);
  const getState = () => (scope ? requests.get(scope) ?? null : null);
  const state = useSyncExternalStore(subscribe, getState, () => null);

  useLayoutEffect(() => {
    mount.current = { scope };
    if (scope && expectedActorId && !requests.has(scope)) {
      const request = restore(scope, expectedActorId);
      if (request) publish(scope, { request, pending: false, recovering: true, actorMismatch: false });
    }
    return () => { mount.current = null; };
  }, [scope, expectedActorId]);

  async function run<Request extends RetryRequest, Data>(
    request: Request,
    send: (request: Request, expectedActorId: string) => Promise<VerificationApiOutcome<Data>>,
    complete: (outcome: VerificationApiOutcome<Data>) => void,
  ) {
    const owner = mount.current;
    const previous = getState();
    if (!scope || !expectedActorId || owner?.scope !== scope || previous?.pending ||
      previous?.actorMismatch || (previous && previous.request !== request) || !begin()) return;

    persist(scope, expectedActorId, request);
    publish(scope, { request, pending: true, recovering: previous !== null, actorMismatch: false });

    let outcome: VerificationApiOutcome<Data>;
    try {
      outcome = await send(request, expectedActorId);
    } catch {
      outcome = { status: "unavailable", message: "The request could not be confirmed." };
    }

    const isCurrent = mount.current === owner;
    const actorMismatch = outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH";
    // An expired session can't reconcile an earlier write. If the page moved
    // on, replay on return to obtain the current issue under the same actor.
    const unresolved = actorMismatch || !isCurrent || outcome.status === "unavailable" ||
      (!!previous && (outcome.status === "unauthorized" ||
        (outcome.status === "forbidden" && outcome.code === "EMAIL_NOT_VERIFIED")));

    try {
      if (isCurrent && !actorMismatch) complete(outcome);
    } finally {
      if (!unresolved) persist(scope, expectedActorId, null);
      publish(scope, unresolved ? { request, pending: false, recovering: true, actorMismatch } : null);
    }
  }

  async function reconcileActor(checkActor: () => Promise<string | null>) {
    const current = getState();
    if (!scope || !expectedActorId || mount.current?.scope !== scope ||
      !current?.actorMismatch || current.pending) return;

    publish(scope, { ...current, pending: true });
    let confirmed = false;
    try {
      confirmed = await checkActor() === expectedActorId;
    } finally {
      publish(scope, { ...current, actorMismatch: !confirmed });
    }
  }

  return { state, run, reconcileActor, isLocked: () => getState() !== null };
}

export type RetrySafeSender = ReturnType<typeof useRetrySafeSend>;
