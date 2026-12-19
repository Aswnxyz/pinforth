"use client";

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { SubmitButton } from "@/components/ui/submit-button";
import { TextArea } from "@/components/ui/text-area";
import { TextField } from "@/components/ui/text-field";
import { focusFirstInvalid } from "@/lib/auth/validation";
import {
  prepareDecision,
  recordDecision,
  type CurrentApproval,
  type CurrentOutcome,
  type DecisionField,
  type DecisionOutcome,
  type PublicApprovalDecisionInput,
} from "@/lib/approvals/public-api";
import { newMutationId } from "@/lib/issues/verification-values";

type Choice = "APPROVED" | "CHANGES_REQUESTED";
const choiceButton =
  "inline-flex h-11 w-full items-center justify-center rounded-md px-4 text-sm font-semibold shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const secondary =
  `${choiceButton} border border-border-strong bg-surface-raised text-foreground hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60`;

/** An uncertain decision is retried with the exact payload; conflicts trigger an authoritative read. */
export function DecisionForm({
  token,
  label,
  onDone,
  onReconcile,
  onCurrent,
}: {
  token: string;
  label: string;
  onDone: (outcome: Exclude<DecisionOutcome, { status: "rejected" | "email-mismatch" | "conflict" | "unavailable" | "rate-limited" }>) => void;
  onReconcile: () => Promise<CurrentOutcome>;
  onCurrent: (approval: CurrentApproval) => void;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [values, setValues] = useState({ note: "", confirmedName: "", confirmedEmail: "" });
  const [errors, setErrors] = useState<Partial<Record<DecisionField, string>>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<PublicApprovalDecisionInput | null>(null);
  const [mutationId, setMutationId] = useState(newMutationId);
  const heading = useRef<HTMLHeadingElement>(null);
  const busy = useRef(false);
  const mounted = useRef(true);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (choice) heading.current?.focus();
  }, [choice]);

  function edit(change: Partial<typeof values>) {
    setValues((current) => ({ ...current, ...change }));
    setErrors({});
  }

  async function reconcile() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setMessage("Checking the current approval status…");
    let current: CurrentOutcome;
    try {
      current = await onReconcile();
    } catch {
      current = { status: "unavailable", message: "We couldn’t check the current approval status." };
    }
    if (!mounted.current) return;
    busy.current = false;
    setPending(false);
    if (current.status !== "success") {
      if (current.status === "invalid" || current.status === "expired") return;
      return setMessage("We couldn’t confirm the current status. Your details are still here; check again before submitting.");
    }
    onCurrent(current.data);
    if (current.data.status !== "OPEN" || current.data.decision) return;
    setUnconfirmed(null);
    setMutationId(newMutationId());
    setMessage("The approval is still open. Review your details and submit your decision again.");
  }

  async function send(input: PublicApprovalDecisionInput) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setMessage(null);
    let outcome: DecisionOutcome;
    try {
      outcome = await recordDecision(token, input);
    } catch {
      outcome = { status: "unavailable", message: "We couldn’t confirm your decision was recorded." };
    }
    if (!mounted.current) return;
    busy.current = false;
    setPending(false);

    if (outcome.status === "unavailable" || outcome.status === "rate-limited") {
      setUnconfirmed(input);
      return setMessage(outcome.status === "unavailable"
        ? "We couldn’t confirm your decision was recorded. Send it again with the same details, or check the approval status."
        : outcome.message);
    }
    if (outcome.status === "not-open" || outcome.status === "conflict") {
      setUnconfirmed(null);
      setMessage(outcome.status === "conflict" && outcome.code === "IDEMPOTENCY_KEY_REUSED"
        ? "This decision ID was already used with different details. Checking the authoritative status."
        : "This approval may have changed. Checking the authoritative status.");
      return void reconcile();
    }

    setUnconfirmed(null);
    setMutationId(newMutationId());
    if (outcome.status === "email-mismatch") return setErrors({ confirmedEmail: outcome.message });
    if (outcome.status === "rejected") {
      if (outcome.fields) return setErrors(outcome.fields);
      return setMessage(outcome.message);
    }
    return onDone(outcome);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || pending || !choice) return;
    if (unconfirmed) return void send(unconfirmed);
    const prepared = prepareDecision({ decision: choice, ...values }, mutationId);
    if ("errors" in prepared) {
      setErrors(prepared.errors);
      return focusFirstInvalid(event.currentTarget, Object.keys(prepared.errors));
    }
    void send(prepared.input);
  }

  if (!choice) {
    return (
      <div className="space-y-3">
        <p className="text-sm leading-6 text-muted-foreground">
          Your decision covers version {label} only. A later version needs its own approval.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button type="button" onClick={() => setChoice("APPROVED")}
            className={`${choiceButton} bg-accent text-accent-foreground hover:bg-accent-hover`}>
            Approve {label}
          </button>
          <button type="button" onClick={() => setChoice("CHANGES_REQUESTED")} className={secondary}>
            Request changes
          </button>
        </div>
      </div>
    );
  }

  const approving = choice === "APPROVED";
  const locked = pending || unconfirmed !== null;

  return (
    <form noValidate onSubmit={submit} className="space-y-4">
      <div>
        <h3 ref={heading} tabIndex={-1} className="text-base font-semibold text-foreground focus:outline-none">
          {approving ? `Confirm your approval of ${label}` : `Ask for changes to ${label}`}
        </h3>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          {approving
            ? `The team is told you approved ${label}. It’s recorded with your name, email and the time, and can’t be changed afterwards.`
            : "The team gets your note and prepares a new version for you to review."}
        </p>
      </div>

      {message ? <FormAlert>{message}</FormAlert> : null}

      <TextArea label={approving ? "Note (optional)" : "What needs to change?"} name="note" rows={4} maxLength={5000}
        required={!approving} value={values.note} disabled={locked} error={errors.note} onChange={(note) => edit({ note })} />
      <TextField label="Your name" name="confirmedName" autoComplete="name" required maxLength={160}
        value={values.confirmedName} disabled={locked} error={errors.confirmedName}
        onChange={(confirmedName) => edit({ confirmedName })} />
      <TextField label="Your email" name="confirmedEmail" type="email" autoComplete="email" required maxLength={320}
        hint="The address this approval was sent to."
        value={values.confirmedEmail} disabled={locked} error={errors.confirmedEmail}
        onChange={(confirmedEmail) => edit({ confirmedEmail })} />

      <div className="space-y-2">
        <SubmitButton pending={pending} pendingLabel="Sending…">
          {unconfirmed ? "Send again" : approving ? `Approve ${label}` : "Send change request"}
        </SubmitButton>
        <button type="button" onClick={() => { setChoice(null); setMessage(null); setErrors({}); }}
          disabled={locked} className={secondary}>
          Back
        </button>
        {unconfirmed || message?.toLowerCase().includes("status") ? (
          <button type="button" onClick={() => void reconcile()} disabled={pending} className={secondary}>
            Check approval status
          </button>
        ) : null}
      </div>
    </form>
  );
}
