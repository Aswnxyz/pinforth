"use client";

import { useEffect, useRef } from "react";
import type { AttachmentDetails } from "@/lib/attachments/api";
import { formatBytes, kindOfType } from "@/lib/attachments/attachment-values";

const button =
  "inline-flex h-10 items-center justify-center rounded-md px-4 text-sm font-semibold shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** A modal view of one file. Escape, the close button or a click outside closes it. */
export function AttachmentViewer({ details, onClose }: { details: AttachmentDetails; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const kind = kindOfType(details.contentType);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={details.originalFilename}
      onClose={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}
      className="m-auto w-[min(64rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)] rounded-xl border border-border bg-surface-raised p-0 text-foreground shadow-lg backdrop:bg-black/60"
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <p className="min-w-0 truncate text-sm font-medium">
          {details.originalFilename} <span className="text-muted-foreground">· {formatBytes(details.size)}</span>
        </p>
        <button type="button" onClick={() => dialog.current?.close()} className={`${button} border border-border-strong bg-surface-raised`}>
          Close
        </button>
      </div>
      <div className="flex max-h-[calc(100dvh-8rem)] items-center justify-center overflow-auto bg-surface-muted p-4">
        {kind === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={details.fileUrl} alt={details.originalFilename} className="max-h-[calc(100dvh-10rem)] max-w-full object-contain" />
        ) : kind === "video" ? (
          <video src={details.fileUrl} controls className="max-h-[calc(100dvh-10rem)] max-w-full">
            <track kind="captions" />
          </video>
        ) : (
          <div className="space-y-3 py-8 text-center">
            <p className="text-sm text-muted-foreground">PDFs open in your own viewer after downloading.</p>
            <a href={details.fileUrl} download={details.originalFilename} className={`${button} bg-accent text-accent-foreground`}>
              Download PDF
            </a>
          </div>
        )}
      </div>
      <p className="px-4 py-2 text-xs text-muted-foreground">
        {kind === "document" ? "" : (
          <a href={details.fileUrl} download={details.originalFilename} className="underline underline-offset-4 hover:no-underline">
            Download the original
          </a>
        )}
      </p>
    </dialog>
  );
}
