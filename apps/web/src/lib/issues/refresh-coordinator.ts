/**
 * Keeps background re-reads of an issue (after a file is added or removed)
 * out of the way of issue saves. A re-read never invalidates a save in
 * progress: it waits for the save to finish, and a re-read that started
 * before a save is never applied over the save's newer result.
 */
export type RefreshToken = { epoch: number; seq: number };

export function createRefreshCoordinator() {
  let epoch = 0;
  let saving = 0;
  let seq = 0;
  let deferred = false;

  return {
    saveStarted() {
      epoch++;
      saving++;
    },
    /** True when a re-read was held back and should run now. */
    saveFinished(): boolean {
      saving = Math.max(0, saving - 1);
      if (saving > 0 || !deferred) return false;
      deferred = false;
      return true;
    },
    /** A token to re-read with, or null when a save is running and the re-read waits for it. */
    begin(): RefreshToken | null {
      if (saving > 0) {
        deferred = true;
        return null;
      }
      return { epoch, seq: ++seq };
    },
    /** What to do with a re-read's answer: apply it, run again, or drop it. */
    settle(token: RefreshToken): "apply" | "again" | "drop" {
      if (token.seq !== seq) return "drop";
      if (saving > 0) {
        deferred = true;
        return "drop";
      }
      return token.epoch === epoch ? "apply" : "again";
    },
  };
}
