"use client";

import { createReviewerSchema } from "@pinforth/shared";
import { useId, useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { TextField } from "@/components/ui/text-field";
import { primaryButton, secondaryButton } from "@/components/issues/verification/styles";
import type { Environment } from "@/lib/projects/api";
import { inviteReviewer, type ReviewerInviteResult } from "@/lib/reviewers/api";
import { widgetNeedsAttention, widgetStatusLine } from "@/lib/reviewers/reviewer-values";

const UNCONFIRMED = "We couldn’t confirm the invite. The list has been refreshed: check it before trying again.";

/**
 * Invites a client by email and opens the chosen environments for review
 * (client-experience-v1 D7). Inviting to a site where the widget hasn't been
 * seen asks first, because the client wouldn't see a Feedback button there.
 */
export function AddClientForm({
  orgId,
  projectSlug,
  environments,
  defaultSelected,
  expectedActorId,
  installHref,
  onInvited,
  onUncertain,
  onCancel,
  onGone,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  /** Environments with a website address. */
  environments: readonly Environment[];
  defaultSelected: readonly string[];
  expectedActorId: string;
  installHref: string;
  onInvited: (result: ReviewerInviteResult) => void;
  /** The outcome is unknown: the caller re-reads the list. */
  onUncertain: () => void;
  onCancel: () => void;
  onGone: () => void;
  onLogin: () => void;
}) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(defaultSelected));
  const [emailError, setEmailError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);

  const chosen = environments.filter((environment) => selected.has(environment.id));
  const undetected = chosen.filter((environment) => widgetNeedsAttention(environment.widget));

  function toggle(environmentId: string) {
    setConfirming(false);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(environmentId)) next.delete(environmentId);
      else next.add(environmentId);
      return next;
    });
  }

  async function submit(confirmed: boolean) {
    if (pending) return;
    const parsed = createReviewerSchema.safeParse({
      email,
      name: name.trim() || null,
      openEnvironmentIds: chosen.map((environment) => environment.id),
    });
    setMessage(null);
    if (!parsed.success) return setEmailError("Enter a valid email address.");
    setEmailError(null);
    if (chosen.length === 0) return setMessage("Choose at least one website for the client to review.");
    if (undetected.length > 0 && !confirmed) return setConfirming(true);

    setPending(true);
    const outcome = await inviteReviewer(orgId, projectSlug, parsed.data, expectedActorId);
    setPending(false);
    setConfirming(false);

    switch (outcome.status) {
      case "success":
        return onInvited(outcome.data);
      case "unauthorized":
        return onLogin();
      case "not-found":
        return onGone();
      case "conflict":
        if (outcome.code === "REVIEWER_EXISTS") return setEmailError("This email is already a client on this project.");
        return setMessage(outcome.message);
      case "unavailable":
        onUncertain();
        return setMessage(UNCONFIRMED);
      default:
        return setMessage(outcome.message);
    }
  }

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit(false);
      }}
      className="space-y-4 rounded-lg border border-border bg-surface p-4"
    >
      <h3 className="text-sm font-semibold text-foreground">Add a client</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField label="Email" name="email" type="email" value={email} onChange={setEmail} error={emailError ?? undefined}
          autoComplete="off" required maxLength={320} />
        <TextField label="Name (optional)" name="name" value={name} onChange={setName} autoComplete="off" maxLength={160} />
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-foreground">Websites to review</legend>
        {environments.map((environment) => {
          const status = widgetStatusLine(environment.widget);
          return (
            <label key={environment.id} className="flex items-start gap-3 rounded-md border border-border p-3">
              <input type="checkbox" checked={selected.has(environment.id)} onChange={() => toggle(environment.id)}
                aria-describedby={status ? `${id}-${environment.id}` : undefined} className="mt-1 size-4 accent-accent" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">{environment.name}</span>
                <span className="block break-all text-xs text-muted-foreground">{environment.url}</span>
                {status ? (
                  <span id={`${id}-${environment.id}`}
                    className={`block text-xs ${widgetNeedsAttention(environment.widget) ? "text-status-qa-pending-foreground" : "text-muted-foreground"}`}>
                    {status}
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </fieldset>

      {message ? <FormAlert>{message}</FormAlert> : null}

      {confirming ? (
        <div role="alertdialog" aria-label="Invite before the widget is detected?" className="space-y-3 rounded-lg border border-status-qa-pending/40 bg-status-qa-pending-bg p-4">
          <p className="text-sm leading-6 text-foreground">
            The widget hasn’t been detected on {undetected.map((environment) => environment.name).join(", ")}. The client
            won’t see a Feedback button there until it’s installed. <a href={installHref} className="font-medium underline underline-offset-4">See how to install it</a>.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={() => void submit(true)} disabled={pending} className={primaryButton}>
              {pending ? "Inviting…" : "Invite anyway"}
            </button>
            <button type="button" onClick={() => setConfirming(false)} disabled={pending} className={`${secondaryButton} sm:w-auto`}>
              Back
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">
          <button type="submit" disabled={pending} aria-busy={pending} className={primaryButton}>
            {pending ? "Inviting…" : "Send invite"}
          </button>
          <button type="button" onClick={onCancel} disabled={pending} className={`${secondaryButton} sm:w-auto`}>
            Cancel
          </button>
        </div>
      )}
    </form>
  );
}
