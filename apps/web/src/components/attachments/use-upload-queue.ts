"use client";

import { useEffect, useRef, useState } from "react";
import type { Attachment, UploadOutcome } from "@/lib/attachments/api";
import { checkFile, uploadErrorMessage } from "@/lib/attachments/attachment-values";
import { newMutationId } from "@/lib/issues/verification-values";

export interface QueueItem {
  key: string;
  file: File;
  /** Kept for every resend of this file, so it is stored once. */
  clientUploadId: string;
  status: "waiting" | "uploading" | "done" | "failed";
  progress: number;
  attachment: Attachment | null;
  error: string | null;
  /** Retry sends the same bytes under the same id; false when it can't help. */
  retryable: boolean;
}

type Send = (file: File, clientUploadId: string, onProgress: (fraction: number) => void) => Promise<UploadOutcome>;

const CONCURRENCY = 2;
const AUTO_RETRIES = 2;

/**
 * Uploads chosen files a couple at a time. A file whose answer was lost keeps
 * its id, so "Retry" can never store it twice.
 */
export function useUploadQueue({
  send,
  onUploaded,
  onLogin,
  countDone,
}: {
  send: Send;
  onUploaded?: (attachment: Attachment) => void;
  onLogin: () => void;
  /** Held uploads stay listed and count toward the limit until they're used. */
  countDone: boolean;
}) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const current = useRef<QueueItem[]>([]);
  const attempts = useRef(new Map<string, number>());
  const mounted = useRef(true);
  const latest = useRef({ send, onUploaded, onLogin });
  useEffect(() => {
    latest.current = { send, onUploaded, onLogin };
  });
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function commit(next: QueueItem[]) {
    current.current = next;
    if (mounted.current) setItems(next);
  }
  const patch = (key: string, change: Partial<QueueItem>) =>
    commit(current.current.map((item) => (item.key === key ? { ...item, ...change } : item)));

  function pump() {
    let running = current.current.filter((item) => item.status === "uploading").length;
    for (const item of current.current) {
      if (running >= CONCURRENCY) break;
      if (item.status !== "waiting") continue;
      running++;
      void start(item);
    }
  }

  async function start(item: QueueItem) {
    patch(item.key, { status: "uploading", progress: 0, error: null });
    const outcome = await latest.current.send(item.file, item.clientUploadId, (fraction) => {
      if (current.current.some((row) => row.key === item.key && row.status === "uploading")) patch(item.key, { progress: fraction });
    });
    if (!current.current.some((row) => row.key === item.key)) return pump();

    if (outcome.status === "success") {
      patch(item.key, { status: "done", progress: 1, attachment: outcome.attachment });
      latest.current.onUploaded?.(outcome.attachment);
    } else if (outcome.status === "retry") {
      const tries = (attempts.current.get(item.key) ?? 0) + 1;
      attempts.current.set(item.key, tries);
      if (outcome.afterMs > 0 && tries <= AUTO_RETRIES) {
        patch(item.key, { status: "uploading", error: null });
        setTimeout(() => {
          if (current.current.some((row) => row.key === item.key)) {
            patch(item.key, { status: "waiting" });
            pump();
          }
        }, outcome.afterMs);
        return;
      }
      patch(item.key, { status: "failed", error: outcome.message, retryable: true });
    } else if (outcome.status === "unauthorized") {
      patch(item.key, { status: "failed", error: "Your session ended. Sign in again.", retryable: true });
      latest.current.onLogin();
    } else if (outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH") {
      patch(item.key, { status: "failed", error: "The signed-in account changed. Reload the page, then add the file again.", retryable: false });
    } else if (outcome.status === "not-found") {
      patch(item.key, { status: "failed", error: "This issue is no longer available.", retryable: false });
    } else {
      patch(item.key, { status: "failed", error: uploadErrorMessage(outcome.code, outcome.message), retryable: false });
    }
    pump();
  }

  return {
    items,
    busy: items.some((item) => item.status === "waiting" || item.status === "uploading"),
    /** Adds files; ones that can't be sent are shown with the reason instead. */
    add(files: readonly File[], room: number) {
      const added: QueueItem[] = [];
      // Finished direct uploads already count in `room`; held ones only count here.
      let left = room - current.current.filter((item) =>
        item.status === "waiting" || item.status === "uploading" || (countDone && item.status === "done")).length;
      for (const file of files) {
        const problem = checkFile(file) ?? (left <= 0 ? "There’s no room for more files here." : null);
        if (!problem) left--;
        added.push({
          key: newMutationId(), file, clientUploadId: newMutationId(), status: problem ? "failed" : "waiting",
          progress: 0, attachment: null, error: problem, retryable: false,
        });
      }
      commit([...current.current, ...added]);
      pump();
    },
    retry(key: string) {
      const item = current.current.find((row) => row.key === key);
      if (!item || item.status !== "failed" || !item.retryable) return;
      attempts.current.delete(key);
      patch(key, { status: "waiting", error: null });
      pump();
    },
    /** Forgets a file. A held upload that's never used expires on its own. */
    remove(key: string) {
      if (current.current.some((row) => row.key === key && row.status === "uploading")) return;
      commit(current.current.filter((row) => row.key !== key));
    },
    clear: () => commit([]),
  };
}
