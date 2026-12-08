"use client";

import { formatBytes } from "@/lib/attachments/attachment-values";
import type { QueueItem } from "./use-upload-queue";

const action =
  "text-sm font-medium text-foreground underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

/** Files being sent, with progress, and the reason when one couldn't be. */
export function UploadList({
  items,
  showDone,
  disabled = false,
  onRetry,
  onRemove,
}: {
  items: readonly QueueItem[];
  /** Keep finished files listed (held uploads) or drop them (attached ones show elsewhere). */
  showDone: boolean;
  /** Locks Retry and Remove while the form they belong to is being sent. */
  disabled?: boolean;
  onRetry: (key: string) => void;
  onRemove: (key: string) => void;
}) {
  const shown = showDone ? items : items.filter((item) => item.status !== "done");
  if (shown.length === 0) return null;

  return (
    <ul className="divide-y divide-border rounded-md border border-border text-sm">
      {shown.map((item) => (
        <li key={item.key} className="space-y-1.5 px-3 py-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="min-w-0 flex-1 basis-40 break-all text-foreground">{item.file.name}</span>
            <span className="text-xs text-muted-foreground">{formatBytes(item.file.size)}</span>
            <span className="text-xs text-muted-foreground" aria-live="polite">
              {item.status === "waiting" ? "Waiting" : item.status === "uploading" ? `Uploading ${Math.round(item.progress * 100)}%`
                : item.status === "done" ? "Ready" : "Not added"}
            </span>
            {item.status === "failed" && item.retryable ? (
              <button type="button" disabled={disabled} onClick={() => onRetry(item.key)} className={action}>
                Retry<span className="sr-only"> {item.file.name}</span>
              </button>
            ) : null}
            {item.status !== "uploading" ? (
              <button type="button" disabled={disabled} onClick={() => onRemove(item.key)} className={action}>
                Remove<span className="sr-only"> {item.file.name}</span>
              </button>
            ) : null}
          </div>
          {item.status === "uploading" ? (
            <div role="progressbar" aria-label={`Uploading ${item.file.name}`} aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={Math.round(item.progress * 100)} className="h-1.5 overflow-hidden rounded-full bg-surface-muted">
              <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.max(4, item.progress * 100)}%` }} />
            </div>
          ) : null}
          {item.error ? <p className="text-xs text-danger">{item.error}</p> : null}
        </li>
      ))}
    </ul>
  );
}
