"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { SubmitButton } from "@/components/ui/submit-button";
import { TextArea } from "@/components/ui/text-area";
import { TextField } from "@/components/ui/text-field";
import { focusFirstInvalid } from "@/lib/auth/validation";
import {
  prepareDecision,
  recordDecision,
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

/**
 * Approve or request changes, then confirm with a name and email. A decision
 * whose answer was lost is resent unchanged, so it is never recorded twice.
 */
export function DecisionForm({
  token,
  label,
  onDone,
}: {
  token: string;
  /** The version being decided on, e.g. "v2". */
  label: string;
  /** Any definite answer the page must act on: recorded, or no longer open/valid. */
  onDone: (outcome: Exclude<DecisionOutcome, { status: "rejected" | "email-mismatch" | "conflict" | "unavailable" | "rate-limited" }>) => void;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [values, setValues] = useState({ note: "", confirmedName: "", confirmedEmail: "" });
  const [errors, setErrors] = useState<Partial<Record<DecisionField, string>>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<PublicApprovalDecisionInput | null>(null);
  const [mutationId, setMutationId] = useState(newMutationId);
  const heading = useRef<HTMLHeadingElement>(null);

  // Moving between steps moves focus with it, for keyboard and screen reader users.
  useEffect(() => {
    if (choice) heading.current?.focus();
  }, [choice]);

  function edit(change: Partial<typeof values>) {
    setValues((current) => ({ ...current, ...change }));
    setErrors({});
  }

  async function send(input: PublicApprovalDecisionInput) {
    setPending(true);
    setMessage(null);
    const outcome = await recordDecision(token, input);
    setPending(false);

    if (outcome.status === "unavailable") {
      setUnconfirmed(input);
      return setMessage("We couldn’t confirm your decision was recorded. Send it again: it won’t be recorded twice.");
    }
    if (outcome.status === "rate-limited") {
      setUnconfirmed(input);
      return setMessage(outcome.message);
    }
    setUnconfirmed(null);
    setMutationId(newMutationId());
    switch (outcome.status) {
      case "email-mismatch":
        return setErrors({ confirmedEmail: outcome.message });
      case "rejected":
        if (outcome.fields) return setErrors(outcome.fields);
        return setMessage(outcome.message);
      case "conflict":
        return setMessage(outcome.message);
      default:
        return onDone(outcome);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !choice) return;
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
      </div>
    </form>
  );
}
