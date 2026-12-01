"use client";

import { useRef, useState } from "react";
import { primaryButton } from "@/components/issues/verification/styles";

/** A just-made approval link with a copy button; falls back to selecting it. */
export function LinkReveal({ id, link }: { id: string; link: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [copyState, setCopyState] = useState<{ link: string; status: "copied" | "manual" } | null>(null);
  const copy = copyState?.link === link ? copyState.status : "idle";

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopyState({ link, status: "copied" });
    } catch {
      inputRef.current?.select();
      setCopyState({ link, status: "manual" });
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-col gap-2 sm:flex-row">
        <label className="sr-only" htmlFor={`approval-link-${id}`}>Approval link</label>
        <input
          ref={inputRef}
          id={`approval-link-${id}`}
          readOnly
          value={link}
          onFocus={(event) => event.currentTarget.select()}
          className="h-11 min-w-0 flex-1 rounded-md border border-border-strong bg-surface px-3 font-mono text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        />
        <button type="button" onClick={() => void handleCopy()} className={`${primaryButton} h-11`}>
          {copy === "copied" ? "Copied" : "Copy link"}
        </button>
      </div>
      <p role="status" className="min-h-5 text-xs leading-5 text-muted-foreground">
        {copy === "copied" ? "Link copied to the clipboard." : null}
        {copy === "manual" ? "Copying was blocked. The link is selected — press Ctrl+C or ⌘C." : null}
      </p>
    </div>
  );
}
