"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SimilarIssues } from "@/components/ai/similar-issues";
import { WriteUpPanel } from "@/components/ai/write-up-panel";
import { CloseIssueCard, IssueClosedSummary, IssueDuplicates } from "@/components/issues/close-issue-card";
import { IssueStatusBadge, IssuePriorityBadge } from "@/components/issues/issue-badges";
import { IssueFiles } from "@/components/attachments/issue-files";
import { IssueContext } from "@/components/issues/issue-context";
import { IssueDeleteCard } from "@/components/issues/issue-delete-card";
import { IssueFieldsPanel } from "@/components/issues/issue-fields-panel";
import { IssuePlan } from "@/components/issues/issue-plan";
import { BackLink, IssuePageShell, LoadStateView } from "@/components/issues/issue-page-shell";
import { IssueTextEditor } from "@/components/issues/issue-text-editor";
import { IssueTimeline } from "@/components/issues/timeline/issue-timeline";
import { IssueVerification } from "@/components/issues/verification/issue-verification";
import { useRetrySafeSend } from "@/components/issues/verification/use-retry-safe-send";
import { FormAlert } from "@/components/ui/form-alert";
import { canGenerate, getAiSettings } from "@/lib/ai/api";
import { useAuth } from "@/lib/auth/context";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { canManageProjects } from "@/lib/organizations/organization-access";
import {
  deleteIssue,
  getIssue,
  updateIssue,
  type Issue,
  type IssueFieldErrors,
  type UpdateIssueInput,
} from "@/lib/issues/api";
import {
  assigneeOptions,
  loadIssueWorkspace,
  parseIssueNumber,
  resolveLoadState,
} from "@/lib/issues/issue-loading";
import {
  describeIssueFailure,
  issueReflects,
  prepareTextUpdate,
  UNCONFIRMED_DELETE_MESSAGE,
  UNCONFIRMED_SAVE_MESSAGE,
} from "@/lib/issues/issue-values";
import { issueReference, ISSUE_TYPE_LABELS } from "@/lib/issues/labels";
import { createRefreshCoordinator } from "@/lib/issues/refresh-coordinator";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import { qaOnlyBlocks } from "@/lib/issues/verification-values";

export default function IssueDetailPage() {
  return (
    <IssuePageShell>
      {(organization, params) => (
        <IssueDetailSection
          key={`${organization.id}|${params.projectSlug}|${params.number}`}
          organization={organization}
          projectSlug={params.projectSlug}
          number={parseIssueNumber(params.number ?? "")}
        />
      )}
    </IssuePageShell>
  );
}

/** What the screen is doing with the loaded issue, bound to its load key. */
interface Session {
  key: string;
  pending: "save" | "delete" | null;
  editingText: boolean;
  /** Steps and acceptance criteria are being edited. */
  editingPlan: boolean;
  confirmingDelete: boolean;
  /** Closed was chosen; the reason step is open. */
  closing: boolean;
  /** "Close as a duplicate of #N" opened the close step with N filled in. */
  duplicateOf: number | null;
  message: string | null;
  notice: string | null;
  fields: IssueFieldErrors | null;
  /** The last change's outcome is unknown: no more changes until re-read. */
  unconfirmed: UpdateIssueInput | "delete" | null;
}

const idle = (key: string): Session => ({
  key,
  pending: null,
  editingText: false,
  editingPlan: false,
  confirmingDelete: false,
  closing: false,
  duplicateOf: null,
  message: null,
  notice: null,
  fields: null,
  unconfirmed: null,
});

const secondaryButtonClass =
  "inline-flex h-11 items-center justify-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60";

function IssueDetailSection({
  organization,
  projectSlug,
  number,
}: {
  organization: OrganizationSummary;
  projectSlug: string;
  /** Null for a segment that can't be an issue number: shown as not found. */
  number: number | null;
}) {
  const router = useRouter();
  const { user, checkSignedInUser } = useAuth();
  const meId = user?.id ?? null;
  const listHref = `/w/${organization.slug}/projects/${projectSlug}/issues`;

  const workspace = useGuardedLoad(`${organization.id}|${projectSlug}`, () =>
    loadIssueWorkspace(organization.id, projectSlug),
  );
  const issueLoad = useGuardedLoad<Issue>(`${organization.id}|${projectSlug}|${number}`, async () =>
    number === null
      ? { kind: "not-found" }
      : resolveLoadState(await getIssue(organization.id, projectSlug, number)),
  );

  // Only the switch matters here; a failed read just hides the AI actions.
  const aiSettings = useGuardedLoad(`${organization.id}|ai`, async () => {
    const outcome = await getAiSettings(organization.id);
    return outcome.status === "success" ? { kind: "ready" as const, data: outcome.data } : { kind: "unavailable" as const, message: "" };
  });
  // Bumped after a comment is posted outside the timeline, so it re-reads.
  const [timelineVersion, setTimelineVersion] = useState(0);
  const [stored, setSession] = useState<Session | null>(null);
  // Event handlers must see the lock before React renders the disabled controls.
  const currentSession = useRef<Session | null>(null);
  const session = stored && stored.key === issueLoad.key ? stored : idle(issueLoad.key);
  const key = issueLoad.key;
  const [refreshes] = useState(createRefreshCoordinator);
  const getSession = () => currentSession.current?.key === key ? currentSession.current : idle(key);
  const sender = useRetrySafeSend(
    meId,
    issueLoad.state.kind === "ready" ? `${organization.id}|${issueLoad.state.data.id}` : null,
    () => {
      const current = getSession();
      if (current.pending || current.unconfirmed || current.editingText || current.editingPlan || current.closing || current.confirmingDelete) return false;
      issueLoad.guard.start();
      return true;
    },
  );

  const sessionOver = workspace.state.kind === "login" || issueLoad.state.kind === "login";
  useEffect(() => {
    if (sessionOver) router.replace("/login");
  }, [sessionOver, router]);

  const back = { backHref: listHref, backLabel: "Back to issues" };
  if (workspace.state.kind !== "ready") {
    return <LoadStateView state={workspace.state} what="project" {...back} onRetry={workspace.retry} />;
  }
  if (issueLoad.state.kind !== "ready" || number === null) {
    return <LoadStateView state={issueLoad.state} what="issue" {...back} onRetry={issueLoad.retry} />;
  }

  const { project, members } = workspace.state.data;
  const issue = issueLoad.state.data;
  const issueNumber = number;
  const change = (patch: Partial<Session>) => {
    const next = { ...getSession(), ...patch };
    currentSession.current = next;
    setSession(next);
  };
  function canChangeIssue() {
    const current = getSession();
    return !current.pending && !current.unconfirmed && !sender.isLocked();
  }

  /** Marks a save, delete or check as running, so file refreshes wait for it. */
  async function tracked(run: () => Promise<unknown>) {
    refreshes.saveStarted();
    try {
      await run();
    } finally {
      if (refreshes.saveFinished()) void refreshFiles();
    }
  }

  function save(changes: UpdateIssueInput) {
    return tracked(() => saveNow(changes));
  }

  async function saveNow(changes: UpdateIssueInput) {
    if (!canChangeIssue()) return;
    // Nothing was edited, so there is no PATCH to send.
    if (Object.keys(changes).length === 0) {
      change({ editingText: false });
      return;
    }
    const token = issueLoad.guard.start();
    change({ pending: "save", message: null, notice: null, fields: null });

    const outcome = await updateIssue(organization.id, projectSlug, issueNumber, changes);
    if (!issueLoad.guard.accept(token)) return;

    if (outcome.status === "success") {
      issueLoad.update(key, () => outcome.data);
      change({ pending: null, editingText: false, editingPlan: false, closing: false, duplicateOf: null });
      return;
    }

    const failure = describeIssueFailure(outcome, UNCONFIRMED_SAVE_MESSAGE);
    if (failure.kind === "login") return router.replace("/login");
    if (failure.kind === "gone") return issueLoad.retry();

    // The selects fall back to the saved values; typed text stays in the editor.
    change({
      pending: null,
      message: failure.message,
      fields: failure.kind === "message" ? failure.fields ?? null : null,
      unconfirmed: failure.kind === "refresh" ? changes : null,
      // An unknown outcome is checked from the top of the page, not inside the close step.
      ...(failure.kind === "refresh" ? { closing: false } : {}),
    });
    // A 409 or 403 usually means someone else moved the issue on (a fix was
    // submitted, tested or withdrawn); show what it is now.
    if (outcome.status === "conflict" || outcome.status === "forbidden") void resync();
  }

  /**
   * Re-reads the issue after a file was added or removed. It has its own
   * sequence instead of the shared guard, so it can't cancel a save in flight.
   */
  async function refreshFiles() {
    const token = refreshes.begin();
    if (!token) return;
    const outcome = await getIssue(organization.id, projectSlug, issueNumber);
    const next = refreshes.settle(token);
    if (next === "again") return void refreshFiles();
    if (next === "drop") return;
    if (outcome.status === "success") issueLoad.update(key, () => outcome.data);
    else if (outcome.status === "unauthorized") router.replace("/login");
  }

  /** Re-reads the issue in place, keeping whatever message is shown. */
  async function resync() {
    const token = issueLoad.guard.start();
    const outcome = await getIssue(organization.id, projectSlug, issueNumber);
    if (!issueLoad.guard.accept(token)) return;
    if (outcome.status === "success") issueLoad.update(key, () => outcome.data);
    else if (outcome.status === "unauthorized") router.replace("/login");
    else if (outcome.status === "not-found") issueLoad.retry();
  }

  function remove() {
    return tracked(removeNow);
  }

  async function removeNow() {
    if (!canChangeIssue()) return;

    const token = issueLoad.guard.start();
    change({ pending: "delete", message: null });

    const outcome = await deleteIssue(organization.id, projectSlug, issueNumber);
    if (!issueLoad.guard.accept(token)) return;

    // Already deleted elsewhere counts as deleted.
    if (outcome.status === "success" || outcome.status === "not-found") {
      router.push(listHref);
      return;
    }

    const failure = describeIssueFailure(outcome, UNCONFIRMED_DELETE_MESSAGE);
    if (failure.kind === "login") return router.replace("/login");

    change({
      pending: null,
      message: failure.kind === "gone" ? null : failure.message,
      unconfirmed: failure.kind === "refresh" ? "delete" : null,
    });
  }

  /** Re-reads the issue after an unknown outcome; the change is never resent. */
  function refresh() {
    return tracked(refreshNow);
  }

  async function refreshNow() {
    const { pending, unconfirmed: submitted } = getSession();
    if (pending || !submitted || sender.isLocked()) return;
    const token = issueLoad.guard.start();
    change({ pending: "save", message: null });

    const outcome = await getIssue(organization.id, projectSlug, issueNumber);
    if (!issueLoad.guard.accept(token)) return;

    if (outcome.status === "success") {
      issueLoad.update(key, () => outcome.data);
      const landed = submitted !== null && submitted !== "delete" && issueReflects(outcome.data, submitted);
      change({
        ...idle(key),
        notice: landed ? "Your change was saved." : null,
        message:
          submitted && submitted !== "delete" && !landed
            ? "Your change wasn’t saved. You can try again."
            : null,
      });
      return;
    }
    if (outcome.status === "unauthorized") return router.replace("/login");
    // Gone (for a delete, that confirms it) or unreadable: the load decides.
    if (outcome.status === "not-found" && submitted === "delete") return router.push(listHref);
    if (outcome.status === "not-found") return issueLoad.retry();

    change({ pending: null, message: outcome.message });
  }

  const parentLocked = session.pending !== null || session.unconfirmed !== null;
  const locked = parentLocked || sender.state !== null;
  const editing = session.editingText || session.editingPlan || session.closing || session.confirmingDelete;
  const issueHref = (target: number) => `${listHref}/${target}`;
  const aiReady = aiSettings.state.kind === "ready" && canGenerate(aiSettings.state.data);

  return (
    <div className="space-y-6">
      <BackLink href={listHref}>Back to issues</BackLink>

      {session.notice ? (
        <p
          role="status"
          className="rounded-md border border-status-approved/40 bg-status-approved/10 px-3 py-2.5 text-sm text-status-approved"
        >
          {session.notice}
        </p>
      ) : null}

      {session.message && !session.confirmingDelete && !session.closing ? (
        <div className="space-y-3">
          <FormAlert>{session.message}</FormAlert>
          {session.unconfirmed ? (
            <button type="button" onClick={() => void refresh()} disabled={session.pending !== null} className={secondaryButtonClass}>
              Refresh issue
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0 space-y-6">
          {session.editingText ? (
            <IssueTextEditor
              initialTitle={issue.title}
              initialDescription={issue.description ?? ""}
              pending={session.pending === "save"}
              fieldErrors={session.fields}
              onCancel={() => change({ editingText: false, message: null, fields: null })}
              onSubmit={(values) => void save(prepareTextUpdate(issue, values))}
            />
          ) : (
            <div>
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {project.name} · {ISSUE_TYPE_LABELS[issue.type]}
              </p>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight wrap-break-word text-foreground sm:text-3xl">
                <span className="font-mono text-muted-foreground">{issueReference(issue.number)}</span>{" "}
                {issue.title}
              </h1>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <IssueStatusBadge status={issue.status} closeReason={issue.closeReason} />
                <IssuePriorityBadge priority={issue.priority} />
                <button
                  type="button"
                  onClick={() => {
                    if (canChangeIssue()) change({ editingText: true, editingPlan: false, confirmingDelete: false, closing: false, message: null });
                  }}
                  disabled={locked}
                  className="ml-auto inline-flex h-9 items-center rounded-md border border-border-strong bg-surface-raised px-3 text-sm font-semibold text-foreground shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Edit
                </button>
              </div>
              <IssueClosedSummary issue={issue} issueHref={issueHref} />
              <IssueDuplicates issue={issue} issueHref={issueHref} />

              <div className="mt-5 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
                {issue.source === "WIDGET" ? (
                  <p className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">The client’s words</p>
                ) : null}
                {issue.description ? (
                  <p className="text-sm leading-6 wrap-break-word whitespace-pre-wrap text-foreground">
                    {issue.description}
                  </p>
                ) : (
                  <p className="text-sm leading-6 text-muted-foreground">No description.</p>
                )}
              </div>
            </div>
          )}

          {!session.editingText ? (
            <IssuePlan
              key={`${issue.id}|${issue.updatedAt}`}
              issue={issue}
              editing={session.editingPlan}
              pending={session.pending === "save"}
              disabled={locked || editing}
              fieldErrors={session.editingPlan ? session.fields : null}
              onEdit={() => {
                if (canChangeIssue()) change({ editingPlan: true, editingText: false, closing: false, confirmingDelete: false, message: null, fields: null });
              }}
              onCancel={() => change({ editingPlan: false, message: null, fields: null })}
              onSave={(changes) => void save(changes)}
            />
          ) : null}

          <WriteUpPanel
            orgId={organization.id}
            projectSlug={projectSlug}
            issue={issue}
            aiReady={aiReady}
            meId={meId}
            locked={locked || editing}
            onApplied={() => void resync()}
            onCommentPosted={() => setTimelineVersion((version) => version + 1)}
            onLogin={() => router.replace("/login")}
          />

          {session.closing ? (
            <CloseIssueCard
              // A different "duplicate of" choice starts the step afresh.
              key={session.duplicateOf ?? "none"}
              number={issue.number}
              from={issue.status}
              duplicateOf={session.duplicateOf}
              pending={session.pending === "save"}
              message={session.message}
              serverErrors={session.fields}
              onConfirm={(input) => void save(input)}
              onCancel={() => change({ closing: false, duplicateOf: null, message: null, fields: null })}
            />
          ) : null}

          <IssueFiles
            orgId={organization.id}
            projectSlug={projectSlug}
            issueNumber={issue.number}
            attachments={issue.attachments ?? []}
            meId={meId}
            locked={parentLocked || session.confirmingDelete}
            onChanged={() => void refreshFiles()}
            onLogin={() => router.replace("/login")}
          />

          <IssueVerification
            orgId={organization.id}
            projectSlug={projectSlug}
            issue={issue}
            environments={project.environments}
            meId={meId}
            memberCount={members ? members.length : null}
            qaOnlyBlocksMe={qaOnlyBlocks(organization.qaRequiredForTests, members)}
            locked={parentLocked || editing}
            sender={sender}
            onCheckActor={async () => (await checkSignedInUser())?.id ?? null}
            onIssue={(next) => {
              change({ message: null, notice: null });
              issueLoad.update(key, () => next);
            }}
            onWithdraw={() => void save({ status: "IN_PROGRESS" })}
            onStale={(message) => {
              change({ message, notice: null });
              void resync();
            }}
            onGone={issueLoad.retry}
            onLogin={() => router.replace("/login")}
          />

          <IssueContext issue={issue} />

          <IssueTimeline
            key={timelineVersion}
            orgId={organization.id}
            projectSlug={projectSlug}
            issue={issue}
            isManager={canManageProjects(organization.role)}
            onIssueGone={() => {
              if (canChangeIssue()) issueLoad.retry();
            }}
            onLogin={() => router.replace("/login")}
          />

          {/* Fix, test and file history is permanent (verification §5.5, attachments contract). */}
          {canManageProjects(organization.role) && (issue.attemptCount > 0 || (issue.attachments?.length ?? 0) > 0) ? (
            <p className="text-sm text-muted-foreground">
              Issues with fix history or files can’t be deleted. Close it instead.
            </p>
          ) : canManageProjects(organization.role) ? (
            session.confirmingDelete ? (
              <IssueDeleteCard
                number={issue.number}
                title={issue.title}
                pending={session.pending === "delete"}
                message={session.message}
                // An unconfirmed DELETE is never resent: the button checks instead.
                confirmLabel={session.unconfirmed === "delete" ? "Check if it was deleted" : undefined}
                onConfirm={() => void (session.unconfirmed === "delete" ? refresh() : remove())}
                onCancel={() => change({ confirmingDelete: false, message: null, unconfirmed: null })}
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  if (canChangeIssue()) change({ confirmingDelete: true, editingText: false, editingPlan: false, closing: false, message: null });
                }}
                disabled={locked}
                className="text-sm font-medium text-danger underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-danger disabled:cursor-not-allowed disabled:opacity-60"
              >
                Delete issue
              </button>
            )
          ) : null}
        </div>

        <div className="space-y-6">
        <IssueFieldsPanel
          issue={issue}
          assignees={members ? assigneeOptions(members) : null}
          environments={project.environments}
          environmentLocked={issue.attemptCount > 0}
          projectHref={`/w/${organization.slug}/projects/${projectSlug}`}
          disabled={locked || editing}
          fieldErrors={session.editingText || session.editingPlan || session.closing ? null : session.fields}
          onSave={(changes) => {
            if (!canChangeIssue()) return;
            if (changes.status === "CLOSED") {
              change({ closing: true, duplicateOf: null, confirmingDelete: false, editingText: false, editingPlan: false, message: null, fields: null });
            } else {
              void save(changes);
            }
          }}
        />

        <SimilarIssues
          orgId={organization.id}
          projectSlug={projectSlug}
          issue={issue}
          issueHref={issueHref}
          aiReady={aiReady}
          meId={meId}
          onCloseAsDuplicate={
            issue.status !== "CLOSED" && !locked && !editing
              ? (target) => {
                  if (canChangeIssue()) change({ closing: true, duplicateOf: target, editingText: false, editingPlan: false, confirmingDelete: false, message: null, fields: null });
                }
              : null
          }
        />
        </div>
      </div>
    </div>
  );
}
