"use client";

import { useId, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { FILE_ACCEPT, namePastedFile } from "@/lib/attachments/attachment-values";

/**
 * Choose files, drop them here, or focus the area and paste a screenshot.
 * The button is the keyboard and touch path; the other two are shortcuts.
 */
export function FilePicker({
  label,
  hint,
  accept = FILE_ACCEPT,
  disabled,
  onFiles,
}: {
  label: string;
  hint: string;
  accept?: string;
  disabled: boolean;
  onFiles: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const [over, setOver] = useState(false);

  function take(list: FileList | null) {
    const files = list ? Array.from(list) : [];
    if (files.length > 0 && !disabled) onFiles(files);
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setOver(false);
    take(event.dataTransfer.files);
  }

  function paste(event: ClipboardEvent<HTMLDivElement>) {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0 || disabled) return;
    event.preventDefault();
    onFiles(files.map((file) => namePastedFile(file)));
  }

  return (
    <div
      tabIndex={disabled ? -1 : 0}
      aria-label={`${label}: drop files or paste a screenshot here`}
      aria-describedby={hintId}
      onDragOver={(event) => { event.preventDefault(); if (!disabled) setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
      onPaste={paste}
      className={`flex flex-col items-start gap-2 rounded-md border border-dashed px-3 py-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:flex-row sm:items-center ${over ? "border-accent bg-accent/5" : "border-border-strong"}`}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={() => input.current?.click()}
        className="inline-flex h-10 shrink-0 items-center rounded-md border border-border-strong bg-surface-raised px-3 text-sm font-semibold text-foreground shadow-xs hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
      >
        {label}
      </button>
      <p id={hintId} className="text-xs leading-5 text-muted-foreground">{hint}</p>
      <input
        ref={input}
        type="file"
        multiple
        accept={accept}
        hidden
        onChange={(event) => {
          take(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
    </div>
  );
}
