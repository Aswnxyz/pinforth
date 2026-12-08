"use client";

import { MAX_FILES } from "@/lib/attachments/attachment-values";
import { FilePicker } from "./file-picker";
import { UploadList } from "./upload-list";
import type { useUploadQueue } from "./use-upload-queue";

type Queue = ReturnType<typeof useUploadQueue>;

/** Ids of held uploads ready to send with the form. */
export const readyIds = (queue: Queue) =>
  queue.items.filter((item) => item.status === "done" && item.attachment).map((item) => item.attachment!.id);

/**
 * Files uploaded ahead of a form (a new issue, a test's evidence) and sent
 * with it by id. Unused ones expire on their own after a day.
 */
export function HeldFiles({
  queue,
  label,
  hint,
  disabled,
}: {
  queue: Queue;
  label: string;
  hint: string;
  disabled: boolean;
}) {
  const held = queue.items.filter((item) => item.status !== "failed").length;
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-foreground">{label}</p>
      <UploadList items={queue.items} showDone disabled={disabled} onRetry={(key) => queue.retry(key, MAX_FILES)} onRemove={queue.remove} />
      {held < MAX_FILES ? (
        <FilePicker label="Add files" hint={hint} disabled={disabled} onFiles={(files) => queue.add(files, MAX_FILES)} />
      ) : (
        <p className="text-xs text-muted-foreground">That’s the most files that can be added ({MAX_FILES}).</p>
      )}
    </div>
  );
}
