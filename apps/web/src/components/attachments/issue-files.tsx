"use client";

import { useState } from "react";
import { removeIssueFile, uploadIssueFile, type Attachment } from "@/lib/attachments/api";
import { FILE_TYPES_LABEL, MAX_FILES } from "@/lib/attachments/attachment-values";
import { AttachmentTile } from "./attachment-tile";
import { FilePicker } from "./file-picker";
import { UploadList } from "./upload-list";
import { useUploadQueue } from "./use-upload-queue";

const link =
  "shrink-0 text-xs font-medium text-foreground underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

/**
 * Files on one issue, visible to the team only. Adding uploads straight onto
 * the issue; removing is for whoever added a file, or an owner or admin.
 */
export function IssueFiles({
  orgId,
  projectSlug,
  issueNumber,
  attachments,
  meId,
  locked,
  onChanged,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  issueNumber: number;
  attachments: readonly Attachment[];
  meId: string | null;
  /** Another change is saving or must be checked first. */
  locked: boolean;
  /** Re-read the issue: its files and timeline changed. */
  onChanged: () => void;
  onLogin: () => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const queue = useUploadQueue({
    scope: meId ? `${meId}|${orgId}|${projectSlug}|${issueNumber}` : null,
    send: (file, clientUploadId, onProgress) =>
      uploadIssueFile(orgId, projectSlug, issueNumber, file, clientUploadId, meId ?? "", onProgress),
    onUploaded: onChanged,
    onLogin,
    countDone: false,
  });
  const room = MAX_FILES - attachments.length;

  async function remove(file: Attachment) {
    if (!meId || removing) return;
    setRemoving(file.id);
    setMessage(null);
    const outcome = await removeIssueFile(orgId, projectSlug, issueNumber, file.id, meId);
    setRemoving(null);
    setConfirming(null);
    if (outcome.status === "success" || outcome.status === "not-found") return onChanged();
    if (outcome.status === "unauthorized") return onLogin();
    if (outcome.status === "forbidden") return setMessage("Only the person who added this file, or an owner or admin, can remove it.");
    if (outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH") {
      return setMessage("The signed-in account changed. Reload the page before trying again.");
    }
    setMessage(outcome.message);
  }

  return (
    <section aria-labelledby="files-heading" className="space-y-3 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
      <div>
        <h2 id="files-heading" className="text-base font-semibold text-foreground">
          Files <span className="font-normal text-muted-foreground">({attachments.length})</span>
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">Visible to your team only, never to clients.</p>
      </div>

      {message ? <p role="alert" className="text-sm text-danger">{message}</p> : null}

      {attachments.length > 0 ? (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-3">
          {attachments.map((file) => (
            <AttachmentTile
              key={file.id}
              orgId={orgId}
              projectSlug={projectSlug}
              attachment={file}
              onLogin={onLogin}
              removeAction={
                confirming === file.id ? (
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    <button type="button" disabled={removing !== null} onClick={() => void remove(file)} className={`${link} text-danger`}>
                      {removing === file.id ? "Removing…" : "Remove"}<span className="sr-only"> {file.originalFilename}</span>
                    </button>
                    <button type="button" disabled={removing !== null} onClick={() => setConfirming(null)} className={link}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button type="button" disabled={locked || removing !== null} onClick={() => { setMessage(null); setConfirming(file.id); }} className={link}>
                    Remove<span className="sr-only"> {file.originalFilename}</span>
                  </button>
                )
              }
            />
          ))}
        </ul>
      ) : null}

      <UploadList items={queue.items} showDone={false} disabled={locked} onRetry={(key) => queue.retry(key, room)} onRemove={queue.remove} />

      {room > 0 ? (
        <FilePicker
          label="Add files"
          hint={`${FILE_TYPES_LABEL}. Images and PDFs up to 10 MB, videos up to 50 MB. ${room} more can be added.`}
          disabled={locked || !meId}
          onFiles={(files) => queue.add(files, room)}
        />
      ) : (
        <p className="text-xs text-muted-foreground">This issue has the most files it can hold ({MAX_FILES}). Remove one to add another.</p>
      )}
    </section>
  );
}
