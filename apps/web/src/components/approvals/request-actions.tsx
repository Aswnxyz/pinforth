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
import { keyedReplaceApprovalLinkSchema, type ApprovalLinkEmailStatus } from "@pinforth/shared";
import { z } from "zod";
import { newMutationId } from "@/lib/issues/verification-values";
import { LinkEmailNotice } from "./link-email-notice";
import { LinkReveal } from "./link-reveal";
import { SendRecovery } from "./send-recovery";
import { useActorBoundSend } from "./use-actor-bound-send";

const rotationIntent = keyedReplaceApprovalLinkSchema.extend({ approverId: z.uuid().optional() });
type RotationIntent = z.input<typeof rotationIntent>;
const validRotationIntent = (value: unknown): value is RotationIntent => rotationIntent.safeParse(value).success;

// An approver deciding after the page loaded also means the shown request is stale.
const STALE_CODES = ["APPROVAL_NOT_OPEN", "APPROVER_ALREADY_DECIDED"];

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
  const [selectedApproverId, setSelectedApproverId] = useState<string>();
  const [linkRecipient, setLinkRecipient] = useState<{ email: string; expiresAt: string } | null>(null);
  const approvers = request.approvers ?? [];
  const replaceableApprovers = approvers.filter((approver) => !approver.decision);
  // Legacy responses carry no approver list; the request-level decision still gates replacement.
  const canReplace = approvers.length ? replaceableApprovers.length > 0 : !request.decision;
  const visibleConfirming = confirming === "link" && !canReplace ? null : confirming;
  const target = replaceableApprovers.find(({ id }) => id === selectedApproverId) ?? replaceableApprovers[0] ?? approvers[0];
  const rotation = useActorBoundSend(
    ({ approverId, ...input }: RotationIntent, actorId) => replaceApprovalLink(orgId, projectSlug, request.id, actorId, input, approverId),
    { scope: `${context}|link`, actorId: meId, validInput: validRotationIntent },
  );
  const withdraw = useActorBoundSend(
    (requestId: string, actorId: string) => withdrawApprovalRequest(orgId, projectSlug, requestId, actorId),
    { scope: `${context}|withdraw`, actorId: meId },
  );
  const busy = withdraw.pending || rotation.pending;

  function fail(outcome: Exclude<ApprovalApiOutcome<unknown>, { status: "success" }>) {
    setConfirming(null);
    if (outcome.status === "unauthorized") return onLogin();
    if (outcome.status === "not-found" || (outcome.status === "conflict" && outcome.code !== null && STALE_CODES.includes(outcome.code))) {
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

      const intent: RotationIntent = {
        clientMutationId: newMutationId(), emailLink: emailNewLink,
        ...(approvers.length > 1 && target ? { approverId: target.id } : {}),
      };
      const outcome = await rotation.send(intent, actorId);
      if (mounted.current && currentContext.current === startedIn) rotated(outcome, intent);
    } finally {
      operationLock.current = false;
    }
  }

  function rotated(outcome: Awaited<ReturnType<typeof rotation.send>>, intent: RotationIntent) {
    if (!outcome || outcome.status === "unavailable") return;
    if (outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH") return;
    if (outcome.status !== "success") return fail(outcome);
    const { request: updated, link, linkEmail } = outcome.data;
    const recipient = updated.approvers?.find(({ id }) => id === intent.approverId);
    setLinkRecipient({ email: recipient?.email ?? updated.approverEmail, expiresAt: recipient?.expiresAt ?? updated.expiresAt });
    setNewLink(link);
    setNewLinkEmail(linkEmail);
    setMessage(link ? null : "The replacement was confirmed. Its link was shown only once. Make a new link only if you need another one.");
    onChanged(updated);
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

  if (rotation.unconfirmed) {
    const { input } = rotation.unconfirmed;
    return (
      <div className="space-y-3">
        <SendRecovery
          message="The rotation may have succeeded. Send it again to confirm the same replacement."
          pending={rotation.pending}
          actorMismatch={rotation.actorMismatch}
          onResend={() => void rotation.resend().then(outcome => rotated(outcome, input))}
          onReconcile={() => void rotation.reconcile(onCheckActor)}
        />
        <button type="button" disabled={busy} onClick={rotation.abandon} className={secondaryButton}>
          Abandon retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {message ? <FormAlert>{message}</FormAlert> : null}

      {newLink ? (
        <div className="space-y-2">
          <p className="text-sm leading-6 text-foreground">
            New link ready. <strong className="font-semibold">It won’t be shown again.</strong> The previous link no
            longer works. This one works until {formatDateTime(linkRecipient?.expiresAt ?? request.expiresAt)}.
          </p>
          <LinkEmailNotice notice={linkEmailNotice(newLinkEmail, linkRecipient?.email ?? request.approverEmail)} />
          <LinkReveal key={newLink} id={request.id} link={newLink} />
        </div>
      ) : null}

      {visibleConfirming ? (
        <div role="alertdialog" aria-label={visibleConfirming === "withdraw" ? "Withdraw this request?" : "Make a new link?"}
          className="space-y-3 rounded-lg border border-danger/40 bg-danger/5 p-4">
          <p className="text-sm leading-6 text-foreground">
            {visibleConfirming === "withdraw"
              ? `Withdraw this request? ${request.approverName} won’t be able to approve or ask for changes.`
              : `Make a new link? The link ${target?.name ?? request.approverName} has now stops working.`}
          </p>
          {visibleConfirming === "link" && replaceableApprovers.length > 1 ? (
            <label className="block text-sm text-foreground">
              Approver
              <select value={target?.id ?? ""} disabled={busy}
                onChange={(event) => setSelectedApproverId(event.currentTarget.value)}
                className="ml-2 rounded border border-border bg-background px-2 py-1">
                {replaceableApprovers.map(({ id, name, email }) => <option key={id} value={id}>{name} ({email})</option>)}
              </select>
            </label>
          ) : null}
          {visibleConfirming === "link" ? (
            <label className="flex items-start gap-2 text-sm text-foreground">
              <input type="checkbox" checked={emailNewLink} disabled={busy}
                onChange={(event) => setEmailNewLink(event.currentTarget.checked)} className="mt-1 accent-accent" />
              Also email the new link to {target?.email ?? request.approverEmail}
            </label>
          ) : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" disabled={busy || !meId} aria-busy={busy} className={dangerButton} onClick={() => void confirmAction()}>
              {busy ? "Working…" : visibleConfirming === "withdraw" ? "Withdraw request" : "Make a new link"}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(null)} className={`${secondaryButton} sm:w-auto`}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">
          {canReplace ? (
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
