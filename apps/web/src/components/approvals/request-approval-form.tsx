"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { createApprovalRequestSchema, createMultipleApproverRequestSchema, type ApprovalLinkEmailStatus, type ApprovalLinkEntry } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import { SubmitButton } from "@/components/ui/submit-button";
import { TextArea } from "@/components/ui/text-area";
import { TextField } from "@/components/ui/text-field";
import { focusFirstInvalid } from "@/lib/auth/validation";
import {
  createApprovalRequest,
  type ApprovalRequestDetail,
  type ApprovalRequestSummary,
  type ReadinessResponse,
} from "@/lib/approvals/api";
import {
  EMPTY_REQUEST_VALUES,
  prepareRequest,
  previewSnapshot,
  scopedIssues,
  UNCONFIRMED_REQUEST_MESSAGE,
  type RequestErrors,
  type RequestInput,
  type RequestValues,
} from "@/lib/approvals/approval-values";
import { newMutationId } from "@/lib/issues/verification-values";
import { secondaryButton } from "@/components/issues/verification/styles";
import { ClientSnapshot } from "./client-snapshot";
import { SendRecovery } from "./send-recovery";
import { useActorBoundSend } from "./use-actor-bound-send";
import { MoreApproversField } from "./more-approvers-field";
import { VisibleIssuesField } from "./visible-issues-field";

type Created = {
  request: ApprovalRequestDetail;
  link: string | null;
  linkEmail: ApprovalLinkEmailStatus | null;
  /** One per approver; empty on a replay. */
  links: ApprovalLinkEntry[];
  provisionalSnapshot: ReturnType<typeof previewSnapshot>;
};

const isCreateInput = (value: unknown): value is RequestInput =>
  createApprovalRequestSchema.safeParse(value).success || createMultipleApproverRequestSchema.safeParse(value).success;

/** 409s that mean the readiness or open request on screen is out of date. */
const STALE_CODES = ["APPROVAL_BLOCKERS_UNACKNOWLEDGED", "APPROVAL_ALREADY_OPEN", "APPROVAL_NOT_OPEN", "DEPLOYMENT_ENVIRONMENT_MISMATCH"];

export function RequestApprovalForm({
  orgId,
  projectSlug,
  projectName,
  readiness,
  openRequest,
  meId,
  refreshing,
  onCheckActor,
  onCreated,
  onCancel,
  onStale,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  projectName: string;
  readiness: ReadinessResponse;
  /** The environment's open request, which sending this one replaces. */
  openRequest: ApprovalRequestSummary | null;
  meId: string | null;
  /** Readiness or the open request is being re-read. */
  refreshing: boolean;
  onCheckActor: () => Promise<string | null>;
  onCreated: (created: Created) => void;
  onCancel: () => void;
  /** Re-read readiness and the open request, then say why. */
  onStale: (message: string) => void;
  onLogin: () => void;
}) {
  const [values, setValues] = useState<RequestValues>(EMPTY_REQUEST_VALUES);
  const [errors, setErrors] = useState<RequestErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [confirmedRequestId, setConfirmedRequestId] = useState<string | null>(null);
  const previousOpenRequestId = useRef(openRequest?.id ?? null);
  const [preview, setPreview] = useState(false);
  const [mutationId, setMutationId] = useState(newMutationId);
  const recoveryScope = meId
    ? [meId, orgId, projectSlug, readiness.environment.id].join("|")
    : null;
  const sender = useActorBoundSend(
    (input: RequestInput, actorId: string) =>
      createApprovalRequest(orgId, projectSlug, input, actorId),
    { scope: recoveryScope, actorId: meId, validInput: isCreateInput },
  );

  const issues = scopedIssues(readiness);
  // A hidden issue that left the environment isn't sent; the API would refuse it.
  const hidden = new Set([...values.hiddenIssueIds].filter((id) => issues.some((issue) => issue.id === id)));
  const blocking = readiness.totalBlockers ?? readiness.totalBlockingIssues;
  const issueBlockers = readiness.totalBlockingIssues;
  const checklistBlockers = readiness.checklist?.missingRequired ?? 0;
  const locked = sender.pending || sender.unconfirmed !== null || refreshing;

  useEffect(() => {
    const nextId = openRequest?.id ?? null;
    if (previousOpenRequestId.current !== nextId) {
      previousOpenRequestId.current = nextId;
      setConfirmedRequestId(null);
    }
  }, [openRequest?.id]);

  function edit(change: Partial<RequestValues>) {
    setValues((current) => ({ ...current, ...change }));
    setErrors({});
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || !meId) return;
    const form = event.currentTarget;
    if (openRequest && confirmedRequestId !== openRequest.id) {
      setMessage(`Confirm that this replaces the open request for ${openRequest.deployment.label}.`);
      return;
    }
    const prepared = prepareRequest(
      { ...values, hiddenIssueIds: hidden },
      { environmentId: readiness.environment.id, deploymentId: readiness.deployment.id, blocking, supersedeRequestId: openRequest?.id ?? null },
      mutationId,
    );
    if ("errors" in prepared) {
      setErrors(prepared.errors);
      focusFirstInvalid(form, Object.keys(prepared.errors));
      return;
    }
    setMessage(null);
    const provisional = previewSnapshot(readiness, projectName, values.message, hidden);
    handle(await sender.send(prepared.input, meId), provisional);
  }

  function handle(
    outcome: Awaited<ReturnType<typeof sender.send>>,
    provisional?: ReturnType<typeof previewSnapshot>,
  ) {
    if (!outcome || outcome.status === "unavailable") return;
    if (outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH") return;
    // A definite answer: the next send is a new action.
    setMutationId(newMutationId());
    switch (outcome.status) {
      case "success":
        setConfirmedRequestId(null);
        return onCreated({
          ...outcome.data,
          provisionalSnapshot: provisional ?? previewSnapshot(readiness, projectName, values.message, hidden),
        });
      case "unauthorized":
        return onLogin();
      case "not-found":
        return onStale(`${outcome.message}. The readiness below was checked again.`);
      case "conflict":
        if (STALE_CODES.includes(outcome.code ?? "")) {
          setConfirmedRequestId(null);
          return onStale(`${outcome.message}. The readiness below was checked again.`);
        }
        return setMessage(outcome.message);
      case "rejected":
        if (outcome.fields) return setErrors(outcome.fields);
        return setMessage(outcome.message);
      case "forbidden":
        return setMessage(outcome.message);
    }
  }

  if (sender.unconfirmed) {
    return (
      <SendRecovery
        message={UNCONFIRMED_REQUEST_MESSAGE}
        pending={sender.pending}
        actorMismatch={sender.actorMismatch}
        onResend={() => void sender.resend().then(handle)}
        onReconcile={() => void sender.reconcile(onCheckActor)}
      />
    );
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-5">
      <div>
        <h2 className="text-base font-semibold text-foreground">Ask the client to approve {readiness.deployment.label}</h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          You get a private link for the approver. They see a fixed copy of this version’s issues and either approve it or ask for changes.
        </p>
      </div>

      {message ? <FormAlert>{message}</FormAlert> : null}

      {openRequest ? (
        <label className="flex items-start gap-2 rounded-md border border-status-qa-pending/40 bg-status-qa-pending-bg px-3 py-2.5 text-sm text-status-qa-pending-foreground">
          <input type="checkbox" checked={confirmedRequestId === openRequest.id} disabled={locked}
            onChange={(event) => { setConfirmedRequestId(event.currentTarget.checked ? openRequest.id : null); setMessage(null); }}
            className="mt-1 accent-accent" />
          <span>
            Replace the open request for {openRequest.deployment.label} sent to {openRequest.approverName}. Their link stops working.
          </span>
        </label>
      ) : null}

      <TextArea label="Message to the client (optional)" name="message" rows={3} maxLength={5000}
        placeholder="What changed in this version, and what you’d like them to check"
        value={values.message} disabled={locked} error={errors.message} onChange={(message) => edit({ message })} />

      <VisibleIssuesField issues={issues} hidden={hidden} disabled={locked}
        onChange={(hiddenIssueIds) => edit({ hiddenIssueIds })} />

      {blocking > 0 ? (
        <fieldset className="space-y-3 rounded-md border border-status-blocked/40 bg-status-blocked/5 p-3">
          <legend className="px-1 text-sm font-semibold text-foreground">
            {checklistBlockers > 0
              ? (blocking === 1 ? "1 release blocker" : `${blocking} release blockers`)
              : (blocking === 1 ? "1 blocking issue is open" : `${blocking} blocking issues are open`)}
          </legend>
          {checklistBlockers > 0 ? (
            <p className="text-sm text-foreground">
              {issueBlockers > 0 ? `${issueBlockers} blocking ${issueBlockers === 1 ? "issue remains" : "issues remain"} open. ` : null}
              {checklistBlockers === 1
                ? "1 required release checklist item remains incomplete."
                : `${checklistBlockers} required release checklist items remain incomplete.`}
            </p>
          ) : null}
          <p className="text-xs leading-5 text-muted-foreground">
            {checklistBlockers > 0
              ? "The client sees a warning that some release checks or fixes are still outstanding."
              : "The client sees a warning that important issues are still open."} The note stays with the team.
          </p>
          <label className="flex items-start gap-2 text-sm text-foreground">
            <input type="checkbox" name="acknowledged" checked={values.acknowledged} disabled={locked}
              onChange={(event) => edit({ acknowledged: event.currentTarget.checked })}
              aria-describedby={errors.acknowledged ? "acknowledged-error" : undefined} className="mt-1 accent-accent" />
            Send it for approval with blockers open
          </label>
          {errors.acknowledged ? <p id="acknowledged-error" className="text-sm text-danger">{errors.acknowledged}</p> : null}
          <TextArea label="Internal note" name="blockerNote" rows={2} maxLength={5000} required
            placeholder="Why it can go to the client now"
            value={values.blockerNote} disabled={locked} error={errors.blockerNote} onChange={(blockerNote) => edit({ blockerNote })} />
        </fieldset>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <TextField label="Approver’s name" name="approverName" autoComplete="off" required maxLength={160}
          value={values.approverName} disabled={locked} error={errors.approverName} onChange={(approverName) => edit({ approverName })} />
        <TextField label="Approver’s email" name="approverEmail" type="email" autoComplete="off" required maxLength={320}
          hint="They confirm this email when they decide."
          value={values.approverEmail} disabled={locked} error={errors.approverEmail} onChange={(approverEmail) => edit({ approverEmail })} />
      </div>

      <MoreApproversField approvers={values.moreApprovers} disabled={locked} error={errors.moreApprovers}
        onChange={(moreApprovers) => edit({ moreApprovers })} />

      <label className="flex items-start gap-2 text-sm text-foreground">
        <input type="checkbox" name="emailLink" checked={values.emailLink} disabled={locked}
          onChange={(event) => edit({ emailLink: event.currentTarget.checked })}
          aria-describedby="email-link-hint" className="mt-1 accent-accent" />
        <span>
          {values.moreApprovers.length > 0 ? "Email each approver their link" : "Email the link to the approver"}
          <span id="email-link-hint" className="mt-0.5 block text-xs leading-5 text-muted-foreground">
            Pinforth sends it as soon as the request is created, before you see the final copy. The link is still shown here once.
          </span>
        </span>
      </label>

      <div className="space-y-3">
        <button type="button" onClick={() => setPreview((open) => !open)} aria-expanded={preview} className={secondaryButton}>
          {preview ? "Hide preview" : "Preview what the client sees"}
        </button>
        {preview ? (
          <div className="rounded-md border border-dashed border-border-strong p-4">
            <p className="mb-3 text-xs text-muted-foreground">Preview. The copy is fixed when you create the request.</p>
            <ClientSnapshot snapshot={previewSnapshot(readiness, projectName, values.message, hidden)} />
          </div>
        ) : null}
      </div>

      <div className="space-y-2">
        <SubmitButton pending={sender.pending} pendingLabel="Creating…" disabled={refreshing || !meId}>
          Create approval link
        </SubmitButton>
        <button type="button" onClick={onCancel} disabled={sender.pending} className={secondaryButton}>
          Cancel
        </button>
      </div>
    </form>
  );
}
