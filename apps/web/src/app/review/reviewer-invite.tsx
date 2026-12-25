"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { TextField } from "@/components/ui/text-field";
import { FormAlert } from "@/components/ui/form-alert";
import {
  openReviewerInvite,
  openReviewerSite,
  requestReviewerLink,
  type ReviewerLanding,
  type ReviewerOutcome,
} from "@/lib/reviewers/api";
import { Message, primaryButton, Working } from "./review-messages";

type Environment = ReviewerLanding["environments"][number];

type State =
  | { kind: "checking" }
  | { kind: "choose"; landing: ReviewerLanding }
  | { kind: "opening"; landing: ReviewerLanding; environment: Environment }
  | { kind: "no-review"; landing: ReviewerLanding }
  | { kind: "paused"; landing: ReviewerLanding }
  | { kind: "denied" }
  | { kind: "failed"; message: string };

/**
 * A client's invite link: `/review#invite=pf_rl_…` (client-experience-v1 §3.3).
 * The link works on every device; it opens the website straight away when
 * there is one to review, and asks which one when there are several.
 */
export function ReviewerInvite({ token }: { token: string }) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  // Strict mode runs effects twice; one request per attempt is enough.
  const inFlight = useRef<{ attempt: number; request: Promise<ReviewerOutcome<ReviewerLanding>> } | null>(null);

  async function open(landing: ReviewerLanding, environment: Environment) {
    setState({ kind: "opening", landing, environment });
    const outcome = await openReviewerSite(token, environment.id);
    if (outcome.status === "success") {
      // Replace, so Back doesn't return to a page whose secret is gone.
      window.location.replace(outcome.data.siteUrl);
      return;
    }
    if (outcome.status === "unauthorized" || outcome.status === "not-found") return setState({ kind: "denied" });
    if (outcome.status === "conflict" && outcome.code === "REVIEW_PAUSED") return setState({ kind: "paused", landing });
    setState({ kind: "failed", message: "message" in outcome ? outcome.message : "Please try again." });
  }

  const openFromEffect = useEffectEvent(open);

  useEffect(() => {
    let cancelled = false;
    if (!inFlight.current || inFlight.current.attempt !== attempt) {
      inFlight.current = { attempt, request: openReviewerInvite(token) };
    }
    inFlight.current.request.then((outcome) => {
      if (cancelled) return;
      if (outcome.status === "success") {
        const landing = outcome.data;
        if (landing.environments.length === 0) return setState({ kind: "no-review", landing });
        if (landing.environments.length === 1) return void openFromEffect(landing, landing.environments[0]);
        return setState({ kind: "choose", landing });
      }
      if (outcome.status === "unauthorized" || outcome.status === "not-found" || outcome.status === "rejected") {
        return setState({ kind: "denied" });
      }
      setState({ kind: "failed", message: "message" in outcome ? outcome.message : "Please try again." });
    });
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  switch (state.kind) {
    case "checking":
      return <Working title="Checking your invite…" />;
    case "opening":
      return (
        <Working title={`Opening ${state.environment.name}…`}
          body={greeting(state.landing, "The website opens with a Feedback button. Tap it whenever you spot a problem.")} />
      );
    case "choose":
      return (
        <div className="space-y-4">
          <Message title={`Review ${state.landing.project.name}`} body={greeting(state.landing, "Which website do you want to open?")} />
          <div className="flex flex-col gap-2">
            {state.landing.environments.map((environment) => (
              <button key={environment.id} type="button" onClick={() => void open(state.landing, environment)} className={primaryButton}>
                Open {environment.name}
              </button>
            ))}
          </div>
        </div>
      );
    case "no-review":
    case "paused":
      return (
        <Message title="No review is open right now"
          body={`The team behind ${state.landing.project.name} isn’t collecting feedback at the moment. They’ll let you know when there’s something to review.`} />
      );
    case "denied":
      return (
        <div className="space-y-6">
          <Message title="This invite link no longer works"
            body="A newer invite may have been sent, or your access was removed. Enter your email and we’ll send you a fresh link." />
          <NewLinkForm />
        </div>
      );
    case "failed":
      return (
        <div className="space-y-4">
          <Message title="We couldn’t open your review" detail={state.message} />
          <button type="button" onClick={() => setAttempt((count) => count + 1)} className={primaryButton}>
            Try again
          </button>
        </div>
      );
  }
}

function greeting(landing: ReviewerLanding, next: string): string {
  return landing.reviewer.name ? `Hi ${landing.reviewer.name}. ${next}` : next;
}

/** Always answers the same way, so it never reveals whether an email is invited. */
function NewLinkForm() {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (state === "sending") return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setError("Enter the email address your invite was sent to.");
    setError(null);
    setState("sending");
    const outcome = await requestReviewerLink(email.trim());
    // A rate limit still means a link may be on its way; it isn't worth a different answer.
    setState(outcome.status === "success" || outcome.status === "rate-limited" ? "sent" : "failed");
  }

  if (state === "sent") {
    return (
      <p role="status" className="text-sm leading-6 text-foreground">
        If {email.trim()} has been invited, a new link is on its way. Check your inbox, and your spam folder.
      </p>
    );
  }

  return (
    <form noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }} className="space-y-3">
      <TextField label="Email" name="email" type="email" value={email} onChange={setEmail} error={error ?? undefined}
        autoComplete="email" required maxLength={320} />
      {state === "failed" ? <FormAlert>We couldn’t send that just now. Please try again.</FormAlert> : null}
      <button type="submit" disabled={state === "sending"} aria-busy={state === "sending"} className={primaryButton}>
        {state === "sending" ? "Sending…" : "Email me a new link"}
      </button>
    </form>
  );
}
