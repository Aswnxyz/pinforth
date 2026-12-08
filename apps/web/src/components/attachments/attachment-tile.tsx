"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { getAttachmentDetails, type Attachment, type AttachmentDetails } from "@/lib/attachments/api";
import { formatBytes, kindOfType } from "@/lib/attachments/attachment-values";
import { AttachmentViewer } from "./attachment-viewer";

type Links = { kind: "loading" } | { kind: "ready"; details: AttachmentDetails } | { kind: "failed" };

// Fresh links are fetched a little before they stop working.
const fresh = (details: AttachmentDetails) => Date.parse(details.linksExpireAt) - Date.now() > 20_000;

/**
 * One file: a thumbnail (or a type badge) that opens the viewer. Signed links
 * last five minutes, so they're read when shown and again before opening.
 */
export function AttachmentTile({
  orgId,
  projectSlug,
  attachment,
  onLogin,
  removeAction,
}: {
  orgId: string;
  projectSlug: string;
  attachment: Attachment;
  onLogin: () => void;
  removeAction?: ReactNode;
}) {
  const [links, setLinks] = useState<Links>({ kind: "loading" });
  const [viewing, setViewing] = useState(false);
  const kind = kindOfType(attachment.contentType);
  const live = useRef(true);
  // One fresh link per tile when a thumbnail fails; after that, show the type badge.
  const thumbnailRetried = useRef(false);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  /** Fresh links. A failure marks the tile unless the viewer asked, so an open viewer stays open. */
  async function load(markFailure = true): Promise<AttachmentDetails | null> {
    const outcome = await getAttachmentDetails(orgId, projectSlug, attachment.id);
    if (!live.current) return null;
    if (outcome.status === "success") {
      setLinks({ kind: "ready", details: outcome.data });
      return outcome.data;
    }
    if (outcome.status === "unauthorized") onLogin();
    if (markFailure) setLinks({ kind: "failed" });
    return null;
  }

  useEffect(() => {
    let cancelled = false;
    void getAttachmentDetails(orgId, projectSlug, attachment.id).then((outcome) => {
      if (cancelled) return;
      setLinks(outcome.status === "success" ? { kind: "ready", details: outcome.data } : { kind: "failed" });
    });
    return () => { cancelled = true; };
  }, [orgId, projectSlug, attachment.id]);

  async function open() {
    const details = links.kind === "ready" && fresh(links.details) ? links.details : await load();
    if (details) setViewing(true);
  }

  const thumbnail = links.kind === "ready" && !thumbnailFailed ? links.details.thumbnailUrl : null;

  function thumbnailError() {
    if (thumbnailRetried.current) return setThumbnailFailed(true);
    thumbnailRetried.current = true;
    void load();
  }

  return (
    <li className="flex flex-col overflow-hidden rounded-md border border-border bg-surface">
      <button
        type="button"
        onClick={() => void open()}
        className="relative flex aspect-[4/3] items-center justify-center bg-surface-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        {thumbnail ? (
          // Signed, short-lived and private: next/image can't optimise or cache it.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumbnail} alt="" className="h-full w-full object-cover" onError={thumbnailError} />
        ) : (
          <span className="rounded-md border border-border bg-surface px-2 py-1 text-xs font-semibold uppercase text-muted-foreground">
            {links.kind === "loading" ? "…" : kind === "document" ? "PDF" : kind === "video" ? "Video" : "Image"}
          </span>
        )}
        <span className="sr-only">Open {attachment.originalFilename}</span>
      </button>
      <div className="flex items-start justify-between gap-2 px-2 py-1.5">
        <span className="min-w-0 text-xs">
          <span className="block truncate text-foreground" title={attachment.originalFilename}>{attachment.originalFilename}</span>
          <span className="text-muted-foreground">
            {formatBytes(attachment.size)}
            {links.kind === "failed" ? " · couldn’t load" : ""}
          </span>
        </span>
        {removeAction}
      </div>
      {viewing && links.kind === "ready" ? (
        <AttachmentViewer details={links.details} refresh={() => load(false)} onClose={() => setViewing(false)} />
      ) : null}
    </li>
  );
}
