"use client";

import type { Attachment } from "@/lib/attachments/api";
import { AttachmentTile } from "./attachment-tile";

/** A test's evidence: read-only, it stays with the result it was recorded with. */
export function EvidenceList({
  orgId,
  projectSlug,
  files,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  files: readonly Attachment[];
  onLogin: () => void;
}) {
  if (files.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">Evidence ({files.length})</p>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-2">
        {files.map((file) => (
          <AttachmentTile key={file.id} orgId={orgId} projectSlug={projectSlug} attachment={file} onLogin={onLogin} />
        ))}
      </ul>
    </div>
  );
}
