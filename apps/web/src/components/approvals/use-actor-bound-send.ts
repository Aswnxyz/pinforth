"use client";

import { useRef, useState } from "react";
import type { ApprovalApiOutcome } from "@/lib/approvals/api";

type Sent<Input> = { input: Input; actorId: string };

/**
 * Sends a team write bound to the account that started it. An unconfirmed
 * send keeps its input and actor, so "Send again" repeats exactly that
 * request; a changed account must be reconciled before anything is resent.
 */
export function useActorBoundSend<Input, Data>(
  send: (input: Input, actorId: string) => Promise<ApprovalApiOutcome<Data>>,
) {
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<Sent<Input> | null>(null);
  const [actorMismatch, setActorMismatch] = useState(false);
  const busy = useRef(false);

  async function run(sent: Sent<Input>): Promise<ApprovalApiOutcome<Data> | null> {
    if (busy.current || actorMismatch) return null;
    busy.current = true;
    setPending(true);

    let outcome: ApprovalApiOutcome<Data>;
    try {
      outcome = await send(sent.input, sent.actorId);
    } catch {
      outcome = { status: "unavailable", message: "The request could not be confirmed." };
    }

    const mismatch = outcome.status === "conflict" && outcome.code === "AUTH_ACTOR_MISMATCH";
    setActorMismatch(mismatch);
    setUnconfirmed(mismatch || outcome.status === "unavailable" ? sent : null);
    setPending(false);
    busy.current = false;
    return outcome;
  }

  /** Clears the mismatch only when the original account is signed in again. */
  async function reconcile(checkActor: () => Promise<string | null>) {
    if (!unconfirmed || busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      setActorMismatch((await checkActor()) !== unconfirmed.actorId);
    } finally {
      setPending(false);
      busy.current = false;
    }
  }

  return {
    pending,
    unconfirmed,
    actorMismatch,
    /** A new send; ignored while one is pending or unresolved. */
    send: (input: Input, actorId: string) => (unconfirmed ? Promise.resolve(null) : run({ input, actorId })),
    /** Repeats the unconfirmed send, same input and actor. */
    resend: () => (unconfirmed ? run(unconfirmed) : Promise.resolve(null)),
    reconcile,
    /** Drops an unconfirmed send the user chose to abandon. */
    discard: () => {
      setUnconfirmed(null);
      setActorMismatch(false);
    },
  };
}
