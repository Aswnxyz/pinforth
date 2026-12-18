"use client";

import { useState } from "react";
import { FormAlert } from "@/components/ui/form-alert";
import { downloadSignoff } from "@/lib/approvals/public-api";

/** Saves a blob through a temporary link, so the token never appears in a URL. */
export function saveFile(file: Blob, filename: string) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The client's copy of the decided sign-off, as a PDF. */
export function SignoffDownload({ token }: { token: string }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function download() {
    setPending(true);
    setMessage(null);
    const outcome = await downloadSignoff(token);
    setPending(false);
    if (outcome.status === "success") return saveFile(outcome.file, outcome.filename);
    setMessage(
      outcome.status === "not-decided" ? "The sign-off record is available once everyone has decided."
        : outcome.status === "expired" ? "This link has expired. Ask the team for a copy of the sign-off record."
          : outcome.status === "invalid" ? "This link no longer works. Use the most recent link the team sent you."
            : outcome.message,
    );
  }

  return (
    <div className="space-y-2">
      <button type="button" onClick={() => void download()} disabled={pending} aria-busy={pending}
        className="inline-flex h-11 items-center justify-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60">
        {pending ? "Preparing…" : "Download sign-off (PDF)"}
      </button>
      {message ? <FormAlert>{message}</FormAlert> : null}
    </div>
  );
}
