"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { downloadRequestSignoff } from "@/lib/approvals/api";
import { saveFile } from "./client/signoff-download";

/** The team's sign-off record for one request. Open requests come out marked as awaiting a decision. */
export function TeamSignoffDownload({
  orgId,
  projectSlug,
  requestId,
  open,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  requestId: string;
  open: boolean;
  onLogin: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function download() {
    setPending(true);
    setMessage(null);
    const outcome = await downloadRequestSignoff(orgId, projectSlug, requestId);
    setPending(false);
    if (outcome.status === "success") return saveFile(outcome.file, outcome.filename);
    if (outcome.status === "unauthorized") return onLogin();
    setMessage(outcome.message);
  }

  return (
    <div className="space-y-2">
      <button type="button" onClick={() => void download()} disabled={pending} aria-busy={pending}
        className="inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60">
        {pending ? "Preparing…" : "Download sign-off (PDF)"}
      </button>
      {open ? <p className="text-xs text-muted-foreground">The request is still open, so the PDF is marked as awaiting a decision.</p> : null}
      {message ? <FormAlert>{message}</FormAlert> : null}
    </div>
  );
}
