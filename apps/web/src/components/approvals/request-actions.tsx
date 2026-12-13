"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { primaryButton, secondaryButton } from "@/components/issues/verification/styles";
import {
  replaceApprovalLink,
  withdrawApprovalRequest,
  type ApprovalApiOutcome,
  type ApprovalRequestDetail,
} from "@/lib/approvals/api";
import { formatDateTime, linkEmailNotice, UNCONFIRMED_LINK_MESSAGE } from "@/lib/approvals/approval-values";
import type { ApprovalLinkEmailStatus } from "@pinforth/shared";
import { LinkEmailNotice } from "./link-email-notice";
import { LinkReveal } from "./link-reveal";
import { SendRecovery } from "./send-recovery";
import { useActorBoundSend } from "./use-actor-bound-send";

type Confirming = "withdraw" | "link" | null;
const dangerButton =
  "inline-flex h-11 items-center justify-center rounded-md bg-danger px-4 text-sm font-semibold text-danger-foreground shadow-xs transition-colors hover:bg-danger/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-danger disabled:cursor-not-allowed disabled:opacity-60";

/** Withdraw an open request, or replace its link. Both stop the current link working. */
export function RequestActions({
  orgId,
  projectSlug,
  request,
  meId,
  onCheckActor,
  onChanged,
  onStale,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  request: ApprovalRequestDetail;
  meId: string | null;
  onCheckActor: () => Promise<string | null>;
  onChanged: (request: ApprovalRequestDetail) => void;
  onStale: (message: string) => void;
  onLogin: () => void;
}) {
  const context = `${orgId}|${projectSlug}|${request.id}|${meId ?? "signed-out"}`;
  const currentContext = useRef(context);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    currentContext.current = context;
    mounted.current = true;
    return () => { mounted.current = false; };
  }, [context]);
  const operationLock = useRef(false);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [newLink, setNewLink] = useState<string | null>(null);
  const [emailNewLink, setEmailNewLink] = useState(false);
  const [newLinkEmail, setNewLinkEmail] = useState<ApprovalLinkEmailStatus | null>(null);
  const [linkPending, setLinkPending] = useState(false);
  const [rotationUncertain, setRotationUncertain] = useState(false);
  const withdraw = useActorBoundSend(
    (requestId: string, actorId: string) => withdrawApprovalRequest(orgId, projectSlug, requestId, actorId),
    { scope: `${context}|withdraw`, actorId: meId },
  );
  const busy = withdraw.pending || linkPending;

  function fail(outcome: Exclude<ApprovalApiOutcome<unknown>, { status: "success" }>) {
    setConfirming(null);
    if (outcome.status === "unauthorized") return onLogin();
    if (outcome.status === "not-found" || (outcome.status === "conflict" && outcome.code === "APPROVAL_NOT_OPEN")) {
      return onStale("This request changed since the page loaded. It was read again.");
    }
    if (outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH") {
      return setMessage("The signed-in account changed. Check the signed-in account before trying again.");
    }
    setMessage(outcome.status === "unavailable" ? UNCONFIRMED_LINK_MESSAGE : outcome.message);
  }

  async function confirmAction() {
    const action = confirming;
    const actorId = meId;
    const startedIn = context;
    if (!action || !actorId || busy || operationLock.current) return;
    operationLock.current = true;
    setMessage(null);
    setConfirming(null);
    // Any outstanding capability is unsafe once a rotation or withdrawal starts.
    setNewLink(null);
    setNewLinkEmail(null);

    try {
      if (action === "withdraw") {
        const outcome = await withdraw.send(request.id, actorId);
        if (!mounted.current || currentContext.current !== startedIn || !outcome || outcome.status === "unavailable") return;
        if (outcome.status === "success") return onChanged(outcome.data.request);
        return fail(outcome);
      }

      setLinkPending(true);
      setRotationUncertain(false);
      const outcome = await replaceApprovalLink(orgId, projectSlug, request.id, actorId, emailNewLink);
      if (!mounted.current || currentContext.current !== startedIn) return;
      setLinkPending(false);
      if (outcome.status === "success" && outcome.data.link) {
        setRotationUncertain(false);
        setNewLink(outcome.data.link);
        setNewLinkEmail(outcome.data.linkEmail);
        return onChanged(outcome.data.request);
      }
      if (outcome.status === "success" || outcome.status === "unavailable") {
        setRotationUncertain(true);
        setMessage("The rotation may have succeeded. The link shown earlier may no longer work. Make another link to get one you can safely share.");
        return;
      }
      fail(outcome);
    } finally {
      operationLock.current = false;
      if (mounted.current && currentContext.current === startedIn) setLinkPending(false);
    }
  }

  function withdrawn(outcome: Awaited<ReturnType<typeof withdraw.send>>) {
    if (!outcome || outcome.status === "unavailable") return;
    if (outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH") return;
    if (outcome.status === "success") return onChanged(outcome.data.request);
    fail(outcome);
  }

  if (withdraw.unconfirmed) {
    return (
      <SendRecovery
        message="We couldn’t confirm the request was withdrawn. Send it again to check."
        pending={withdraw.pending}
        actorMismatch={withdraw.actorMismatch}
        onResend={() => void withdraw.resend().then(withdrawn)}
        onReconcile={() => void withdraw.reconcile(onCheckActor)}
      />
    );
  }

  return (
    <div className="space-y-3">
      {message ? <FormAlert>{message}</FormAlert> : null}

      {newLink ? (
        <div className="space-y-2">
          <p className="text-sm leading-6 text-foreground">
            New link ready. <strong className="font-semibold">It won’t be shown again.</strong> The previous link no
            longer works. This one works until {formatDateTime(request.expiresAt)}.
          </p>
          <LinkEmailNotice notice={linkEmailNotice(newLinkEmail, request.approverEmail)} />
          <LinkReveal key={newLink} id={request.id} link={newLink} />
        </div>
      ) : null}

      {rotationUncertain ? (
        <button type="button" disabled={busy || !meId} onClick={() => setConfirming("link")} className={`${primaryButton} h-11`}>
          Make another link
        </button>
      ) : null}

      {confirming ? (
        <div role="alertdialog" aria-label={confirming === "withdraw" ? "Withdraw this request?" : "Make a new link?"}
          className="space-y-3 rounded-lg border border-danger/40 bg-danger/5 p-4">
          <p className="text-sm leading-6 text-foreground">
            {confirming === "withdraw"
              ? `Withdraw this request? ${request.approverName} won’t be able to approve or ask for changes.`
              : rotationUncertain
                ? "The last rotation may have invalidated the earlier link. Make another link to get a link you can share."
                : `Make a new link? The link ${request.approverName} has now stops working.`}
          </p>
          {confirming === "link" ? (
            <label className="flex items-start gap-2 text-sm text-foreground">
              <input type="checkbox" checked={emailNewLink} disabled={busy}
                onChange={(event) => setEmailNewLink(event.currentTarget.checked)} className="mt-1 accent-accent" />
              Also email the new link to {request.approverEmail}
            </label>
          ) : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" disabled={busy || !meId} aria-busy={busy} className={dangerButton} onClick={() => void confirmAction()}>
              {busy ? "Working…" : confirming === "withdraw" ? "Withdraw request" : "Make a new link"}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(null)} className={`${secondaryButton} sm:w-auto`}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">
          {!rotationUncertain ? (
            <button type="button" disabled={busy} onClick={() => { setMessage(null); setConfirming("link"); }} className={`${primaryButton} h-11`}>
              Make a new link
            </button>
          ) : null}
          <button type="button" disabled={busy} onClick={() => { setMessage(null); setConfirming("withdraw"); }} className={`${secondaryButton} sm:w-auto`}>
            Withdraw request
          </button>
        </div>
      )}
    </div>
  );
}
