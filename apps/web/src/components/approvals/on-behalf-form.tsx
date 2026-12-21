"use client";

import { useState, type FormEvent } from "react";
import { onBehalfDecisionSchema, onBehalfMethodLabels, onBehalfMethodSchema, type OnBehalfMethod } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import { recordDecisionOnBehalf, type ApprovalRequestDetail } from "@/lib/approvals/api";
import { uploadPendingFile } from "@/lib/attachments/api";
import { newMutationId } from "@/lib/issues/verification-values";

const MAX_FILES = 5;
const box =
  "block w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";
const button = "inline-flex h-10 items-center justify-center rounded-md px-4 text-sm font-semibold shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60";

type Approver = NonNullable<ApprovalRequestDetail["approvers"]>[number];

/**
 * Records an approver's decision for them, when they agreed by email, call or
 * meeting. The approver is emailed that it was recorded in their name.
 */
export function OnBehalfForm({
  orgId,
  projectSlug,
  request,
  approver,
  meId,
  onRecorded,
  onCancel,
  onLogin,
}: {
  orgId: string;
  projectSlug: string;
  request: ApprovalRequestDetail;
  approver: Approver;
  meId: string;
  onRecorded: (message: string) => void;
  onCancel: () => void;
  onLogin: () => void;
}) {
  const [decision, setDecision] = useState<"APPROVED" | "CHANGES_REQUESTED">("APPROVED");
  const [method, setMethod] = useState<OnBehalfMethod>("EMAIL");
  const [evidenceNote, setEvidenceNote] = useState("");
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  // Uploaded ids and upload keys survive a retry, so a file is never sent twice.
  const [uploaded, setUploaded] = useState<Record<string, string>>({});
  const [uploadKeys] = useState(() => new Map<File, string>());
  const [mutationId, setMutationId] = useState(newMutationId);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function uploadAll(): Promise<string[] | null> {
    const ids: string[] = [];
    for (const file of files) {
      const key = uploadKeys.get(file) ?? newMutationId();
      uploadKeys.set(file, key);
      if (uploaded[key]) { ids.push(uploaded[key]); continue; }
      const outcome = await uploadPendingFile(orgId, projectSlug, { purpose: "APPROVAL_EVIDENCE", approvalRequestId: request.id },
        file, key, meId, () => {});
      if (outcome.status === "unauthorized") { onLogin(); return null; }
      if (outcome.status !== "success") {
        setMessage(`“${file.name}” couldn’t be uploaded. ${"message" in outcome ? outcome.message : ""}`);
        return null;
      }
      ids.push(outcome.attachment.id);
      setUploaded((current) => ({ ...current, [key]: outcome.attachment.id }));
    }
    return ids;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const draft = { decision, method, evidenceNote, note, evidenceIds: [], clientMutationId: mutationId };
    if (!onBehalfDecisionSchema.safeParse(draft).success) {
      return setMessage(decision === "CHANGES_REQUESTED" && !note.trim()
        ? "Add the changes the approver asked for. The client sees this note."
        : "Say how the approver gave their decision, up to 2,000 characters.");
    }
    setPending(true);
    setMessage(null);
    const evidenceIds = await uploadAll();
    if (!evidenceIds) return setPending(false);
    const outcome = await recordDecisionOnBehalf(orgId, projectSlug, request.id, approver.id, { ...draft, evidenceIds }, meId);
    setPending(false);
    if (outcome.status === "unavailable") {
      return setMessage("We couldn’t confirm the decision was recorded. Send it again to check; it won’t be recorded twice.");
    }
    setMutationId(newMutationId());
    if (outcome.status === "success") {
      const email = outcome.data.approverEmail === "SENT" ? `${approver.name} was emailed about it.`
        : `${approver.name} couldn’t be emailed about it; let them know yourself.`;
      return onRecorded(`Decision recorded for ${approver.name}. ${email}`);
    }
    if (outcome.status === "unauthorized") return onLogin();
    setMessage(outcome.message);
  }

  return (
    <form noValidate onSubmit={submit} className="space-y-3 rounded-md border border-border-strong bg-surface p-4">
      <p className="text-sm font-semibold text-foreground">Record {approver.name}’s decision</p>
      <p className="text-xs leading-5 text-muted-foreground">
        Use this only when {approver.name} gave their decision outside Pinforth. It’s labelled as recorded by you, and they’re emailed about it.
      </p>
      <fieldset className="flex flex-wrap gap-4 text-sm text-foreground">
        <legend className="sr-only">Decision</legend>
        {(["APPROVED", "CHANGES_REQUESTED"] as const).map((value) => (
          <label key={value} className="flex items-center gap-2">
            <input type="radio" name="on-behalf-decision" checked={decision === value} disabled={pending}
              onChange={() => setDecision(value)} className="accent-accent" />
            {value === "APPROVED" ? `Approved ${request.deployment.label}` : "Asked for changes"}
          </label>
        ))}
      </fieldset>
      <label className="block text-sm text-foreground">
        How they told you
        <select className={`${box} mt-1 w-56`} value={method} disabled={pending}
          onChange={(event) => setMethod(onBehalfMethodSchema.parse(event.currentTarget.value))}>
          {onBehalfMethodSchema.options.map((option) => <option key={option} value={option}>{onBehalfMethodLabels[option]}</option>)}
        </select>
      </label>
      <label className="block text-sm text-foreground">
        What they said, and when <span className="text-muted-foreground">(team only)</span>
        <textarea className={`${box} mt-1`} rows={3} maxLength={2000} value={evidenceNote} disabled={pending}
          placeholder="For example: Ana replied “approved, go ahead” to our email on 9 Dec at 14:05."
          onChange={(event) => setEvidenceNote(event.currentTarget.value)} />
      </label>
      <label className="block text-sm text-foreground">
        Note for the client {decision === "APPROVED" ? <span className="text-muted-foreground">(optional)</span> : null}
        <textarea className={`${box} mt-1`} rows={2} maxLength={5000} value={note} disabled={pending}
          onChange={(event) => setNote(event.currentTarget.value)} />
      </label>
      <label className="block text-sm text-foreground">
        Evidence <span className="text-muted-foreground">(optional, up to {MAX_FILES} files, team only)</span>
        <input type="file" multiple disabled={pending} className="mt-1 block text-sm"
          onChange={(event) => setFiles([...(event.currentTarget.files ?? [])].slice(0, MAX_FILES))} />
      </label>
      {message ? <FormAlert>{message}</FormAlert> : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={pending} aria-busy={pending} className={`${button} bg-accent text-accent-foreground hover:bg-accent-hover`}>
          {pending ? "Recording…" : "Record decision"}
        </button>
        <button type="button" disabled={pending} onClick={onCancel} className={`${button} border border-border-strong bg-surface-raised text-foreground hover:bg-surface-muted`}>
          Cancel
        </button>
      </div>
    </form>
  );
}
