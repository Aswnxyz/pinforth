"use client";

import { useEffect, useRef, useState } from "react";
import type { Attachment, UploadOutcome } from "@/lib/attachments/api";
import { checkFile, uploadErrorMessage } from "@/lib/attachments/attachment-values";
import { newMutationId } from "@/lib/issues/verification-values";

type Send = (file: File, clientUploadId: string, onProgress: (fraction: number) => void) => Promise<UploadOutcome>;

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
  /** The account, project and target the file was chosen for. */
  scope: string;
  /** Captured when the file was chosen, so a retry can't move to another account or issue. */
  send: Send;
}

const CONCURRENCY = 2;
const AUTO_RETRIES = 2;

/**
 * Uploads chosen files a couple at a time. A file whose answer was lost keeps
 * its id, so "Retry" can never store it twice. Files belong to the `scope`
 * they were chosen in: another scope (account, project, issue) never sees or
 * finishes them, and nothing runs after unmount.
 */
export function useUploadQueue({
  scope,
  send,
  onUploaded,
  onLogin,
  countDone,
}: {
  /** Null while the actor or target isn't known; nothing can be added then. */
  scope: string | null;
  send: Send;
  onUploaded?: (attachment: Attachment) => void;
  onLogin: () => void;
  /** Held uploads stay listed and count toward the limit until they're used. */
  countDone: boolean;
}) {
  const [allItems, setItems] = useState<QueueItem[]>([]);
  const current = useRef<QueueItem[]>([]);
  const attempts = useRef(new Map<string, number>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const live = useRef({ mounted: true, scope, onUploaded, onLogin });
  useEffect(() => {
    live.current = { ...live.current, scope, onUploaded, onLogin };
  });
  useEffect(() => {
    const state = live.current;
    const pending = timers.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const items = allItems.filter((item) => item.scope === scope);
  const inScope = () => current.current.filter((item) => item.scope === live.current.scope);
  // Answers for another scope, or after unmount, change nothing.
  const stillCurrent = (item: QueueItem) =>
    live.current.mounted && item.scope === live.current.scope && current.current.some((row) => row.key === item.key);

  function commit(next: QueueItem[]) {
    current.current = next;
    if (live.current.mounted) setItems(next);
  }
  const patch = (key: string, change: Partial<QueueItem>) =>
    commit(current.current.map((item) => (item.key === key ? { ...item, ...change } : item)));

  const holdsRoom = (item: QueueItem) =>
    item.status === "waiting" || item.status === "uploading" || (countDone && item.status === "done");

  function pump() {
    if (!live.current.mounted) return;
    const queue = inScope();
    let running = queue.filter((item) => item.status === "uploading").length;
    for (const item of queue) {
      if (running >= CONCURRENCY) break;
      if (item.status !== "waiting") continue;
      running++;
      void start(item);
    }
  }

  async function start(item: QueueItem) {
    patch(item.key, { status: "uploading", progress: 0, error: null });
    const outcome = await item.send(item.file, item.clientUploadId, (fraction) => {
      if (stillCurrent(item)) patch(item.key, { progress: fraction });
    });
    if (!stillCurrent(item)) return pump();

    if (outcome.status === "success") {
      patch(item.key, { status: "done", progress: 1, attachment: outcome.attachment });
      live.current.onUploaded?.(outcome.attachment);
    } else if (outcome.status === "retry") {
      const tries = (attempts.current.get(item.key) ?? 0) + 1;
      attempts.current.set(item.key, tries);
      if (outcome.afterMs > 0 && tries <= AUTO_RETRIES) {
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          if (!stillCurrent(item)) return;
          patch(item.key, { status: "waiting" });
          pump();
        }, outcome.afterMs);
        timers.current.add(timer);
        return;
      }
      patch(item.key, { status: "failed", error: outcome.message, retryable: true });
    } else if (outcome.status === "unauthorized") {
      patch(item.key, { status: "failed", error: "Your session ended. Sign in again.", retryable: true });
      live.current.onLogin();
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
      if (!scope || !live.current.mounted) return;
      const added: QueueItem[] = [];
      // Finished direct uploads already count in `room`; held ones only count here.
      let left = room - inScope().filter(holdsRoom).length;
      for (const file of files) {
        const problem = checkFile(file) ?? (left <= 0 ? "There’s no room for more files here." : null);
        if (!problem) left--;
        added.push({
          key: newMutationId(), file, clientUploadId: newMutationId(), status: problem ? "failed" : "waiting",
          progress: 0, attachment: null, error: problem, retryable: false, scope, send,
        });
      }
      commit([...current.current, ...added]);
      pump();
    },
    /** Resends a failed file, within the same room adding allows. */
    retry(key: string, room: number) {
      const item = inScope().find((row) => row.key === key);
      if (!item || item.status !== "failed" || !item.retryable) return;
      if (inScope().filter((row) => row.key !== key && holdsRoom(row)).length >= room) {
        patch(key, { error: "There’s no room for more files here. Remove one first." });
        return;
      }
      attempts.current.delete(key);
      patch(key, { status: "waiting", error: null });
      pump();
    },
    /** Forgets a file. A held upload that's never used expires on its own. */
    remove(key: string) {
      if (inScope().some((row) => row.key === key && row.status === "uploading")) return;
      commit(current.current.filter((row) => row.key !== key));
    },
    clear: () => commit(current.current.filter((item) => item.scope !== live.current.scope)),
  };
}
