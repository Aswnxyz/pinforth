"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { createComment } from "@/lib/issues/comments-api";
import { validateCommentBody } from "@/lib/issues/timeline";

/** The text a member starts from; they edit it before posting. */
export function questionsComment(questions: string[]): string {
  if (questions.length === 0) return "";
  return ["Could you help us with a few details?", ...questions.map((question) => `- ${question}`)].join("\n");
}

/**
 * Turns the AI's clarifying questions into a public comment a member posts.
 * The AI never posts anything itself.
 */
export function AskClient({
  orgId,
  projectSlug,
  number,
  questions,
  onPosted,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  number: number;
  questions: string[];
  onPosted: () => void;
  onLogin: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState(() => questionsComment(questions));
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [posted, setPosted] = useState(false);

  async function post() {
    const problem = validateCommentBody(body);
    if (problem) return setMessage(problem);
    setPending(true);
    setMessage(null);
    const outcome = await createComment(orgId, projectSlug, number, { body: body.trim(), visibility: "PUBLIC" });
    setPending(false);
    if (outcome.status === "success") {
      setPosted(true);
      setOpen(false);
      return onPosted();
    }
    if (outcome.status === "unauthorized") return onLogin();
    setMessage(outcome.status === "unavailable"
      ? "We couldn’t confirm the comment was posted. Check the activity below before posting again."
      : "message" in outcome ? outcome.message : "Refresh the page and try again.");
  }

  if (questions.length === 0) return null;
  return (
    <div className="space-y-2 rounded-md border border-border bg-surface p-3">
      <p className="text-sm font-medium text-foreground">Questions for the client</p>
      <ul className="list-disc space-y-0.5 pl-5 text-sm text-foreground">
        {questions.map((question) => <li key={question}>{question}</li>)}
      </ul>
      {posted ? <p role="status" className="text-sm text-muted-foreground">Posted as a public comment. The client sees it in their reports.</p> : null}
      {open ? (
        <div className="space-y-2">
          <label htmlFor="ask-client-body" className="text-sm text-muted-foreground">Public comment. The client will see this.</label>
          <textarea id="ask-client-body" rows={5} value={body} disabled={pending} onChange={(event) => setBody(event.currentTarget.value)}
            className="block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm leading-6 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" />
          {message ? <FormAlert>{message}</FormAlert> : null}
          <div className="flex gap-3">
            <button type="button" onClick={() => void post()} disabled={pending} aria-busy={pending}
              className="text-sm font-semibold text-accent underline-offset-4 hover:underline disabled:opacity-60">
              {pending ? "Posting…" : "Post to the client"}
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={pending} className="text-sm text-muted-foreground underline-offset-4 hover:underline">
              Cancel
            </button>
          </div>
        </div>
      ) : !posted ? (
        <button type="button" onClick={() => { setBody(questionsComment(questions)); setOpen(true); }}
          className="text-sm font-semibold text-accent underline-offset-4 hover:underline">
          Ask the client
        </button>
      ) : null}
    </div>
  );
}
