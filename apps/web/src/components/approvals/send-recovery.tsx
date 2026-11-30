"use client";

import { FormAlert } from "@/components/ui/form-alert";
import { SubmitButton } from "@/components/ui/submit-button";
import { ACTOR_CHANGED_MESSAGE } from "@/lib/approvals/approval-values";

/** Shown while a write is unconfirmed: resend it as it was, or reconcile the account first. */
export function SendRecovery({
  message,
  pending,
  actorMismatch,
  onResend,
  onReconcile,
}: {
  message: string;
  pending: boolean;
  actorMismatch: boolean;
  onResend: () => void;
  onReconcile: () => void;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (actorMismatch) onReconcile();
        else onResend();
      }}
      className="space-y-3"
    >
      {pending ? null : <FormAlert>{actorMismatch ? ACTOR_CHANGED_MESSAGE : message}</FormAlert>}
      <SubmitButton pending={pending} pendingLabel="Confirming…">
        {actorMismatch ? "Check signed-in account" : "Send again"}
      </SubmitButton>
    </form>
  );
}
