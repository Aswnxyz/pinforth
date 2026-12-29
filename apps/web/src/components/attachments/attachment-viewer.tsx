"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { AttachmentDetails } from "@/lib/attachments/api";
import { formatBytes, kindOfType } from "@/lib/attachments/attachment-values";

const button =
  "inline-flex h-10 items-center justify-center rounded-md px-4 text-sm font-semibold shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** Fetch new links this long before the current ones stop working. */
const REFRESH_AHEAD_MS = 20_000;

/**
 * A modal view of one file. Escape, the close button or a click outside closes
 * it. Signed links last five minutes, so they're renewed while it stays open.
 */
export function AttachmentViewer({
  details,
  refresh,
  onClose,
}: {
  details: AttachmentDetails;
  /** New details with fresh links, or null when they couldn't be read. */
  refresh: () => Promise<AttachmentDetails | null>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [links, setLinks] = useState(details);
  // The image or video already loaded; only the download link needs renewing.
  const [mediaSrc] = useState(details.fileUrl);
  const kind = kindOfType(details.contentType);
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const wait = Math.max(0, Date.parse(links.linksExpireAt) - Date.now() - REFRESH_AHEAD_MS);
    const timer = setTimeout(() => {
      void latest.current().then((next) => {
        if (next && !cancelled) setLinks(next);
      });
    }, wait);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [links.linksExpireAt]);

  /** Timers can be paused (a sleeping laptop), so a click checks the link too. */
  async function download(event: MouseEvent<HTMLAnchorElement>) {
    if (Date.parse(links.linksExpireAt) - Date.now() > 5_000) return;
    event.preventDefault();
    const next = await latest.current();
    if (!next) return;
    setLinks(next);
    window.location.assign(next.fileUrl);
  }

  return (
    <dialog
      ref={dialog}
      aria-label={details.originalFilename}
      onClose={(event) => {
        // Effect replay can reopen the dialog before the queued close event arrives.
        if (!event.currentTarget.open) onClose();
      }}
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
          <img src={mediaSrc} alt={details.originalFilename} className="max-h-[calc(100dvh-10rem)] max-w-full object-contain" />
        ) : kind === "video" ? (
          <video src={mediaSrc} controls className="max-h-[calc(100dvh-10rem)] max-w-full">
            <track kind="captions" />
          </video>
        ) : (
          <div className="space-y-3 py-8 text-center">
            <p className="text-sm text-muted-foreground">PDFs open in your own viewer after downloading.</p>
            <a href={links.fileUrl} download={details.originalFilename} onClick={(event) => void download(event)}
              className={`${button} bg-accent text-accent-foreground`}>
              Download PDF
            </a>
          </div>
        )}
      </div>
      <p className="px-4 py-2 text-xs text-muted-foreground">
        {kind === "document" ? "" : (
          <a href={links.fileUrl} download={details.originalFilename} onClick={(event) => void download(event)}
            className="underline underline-offset-4 hover:no-underline">
            Download the original
          </a>
        )}
      </p>
    </dialog>
  );
}
