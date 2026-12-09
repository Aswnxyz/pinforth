"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { HeldFiles, readyIds } from "@/components/attachments/held-files";
import { useUploadQueue } from "@/components/attachments/use-upload-queue";
import { IssueForm } from "@/components/issues/issue-form";
import { BackLink, IssuePageShell, LoadStateView } from "@/components/issues/issue-page-shell";
import { uploadPendingFile } from "@/lib/attachments/api";
import { FILE_TYPES_LABEL } from "@/lib/attachments/attachment-values";
import { useAuth } from "@/lib/auth/context";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { createIssue, type IssueFieldErrors } from "@/lib/issues/api";
import { assigneeOptions, loadIssueWorkspace } from "@/lib/issues/issue-loading";
import {
  describeIssueFailure,
  toCreateIssueInput,
  UNCONFIRMED_CREATE_MESSAGE,
  type IssueFormValues,
} from "@/lib/issues/issue-values";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

const FILES_USED_MESSAGE =
  "One of the files was already used or has expired, so this issue may already exist. Check the issue list, or remove the files and add them again.";

export default function NewIssuePage() {
  return (
    <IssuePageShell>
      {(organization, params) => (
        <NewIssueSection
          key={`${organization.id}|${params.projectSlug}`}
          organization={organization}
          projectSlug={params.projectSlug}
        />
      )}
    </IssuePageShell>
  );
}

interface Submission {
  pending: boolean;
  message: string | null;
  fields: IssueFieldErrors | null;
  /** The last POST's outcome is unknown; another one needs an explicit click. */
  unconfirmed: boolean;
}

function NewIssueSection({
  organization,
  projectSlug,
}: {
  organization: OrganizationSummary;
  projectSlug: string;
}) {
  const router = useRouter();
  const projectHref = `/w/${organization.slug}/projects/${projectSlug}`;
  const listHref = `${projectHref}/issues`;

  const workspace = useGuardedLoad(`${organization.id}|${projectSlug}`, () =>
    loadIssueWorkspace(organization.id, projectSlug),
  );
  const { user } = useAuth();
  const meId = user?.id ?? null;
  const files = useUploadQueue({
    scope: meId ? `${meId}|${organization.id}|${projectSlug}|new` : null,
    send: (file, clientUploadId, onProgress) =>
      uploadPendingFile(organization.id, projectSlug, { purpose: "ISSUE" }, file, clientUploadId, meId ?? "", onProgress),
    onLogin: () => router.replace("/login"),
    countDone: true,
  });
  const [submission, setSubmission] = useState<Submission | null>(null);
  const [formRevision, setFormRevision] = useState(0);
  const submitting = useRef(false);

  useEffect(() => {
    function handleHistoryNavigation() {
      if (submitting.current || submission?.pending || submission?.unconfirmed) return;
      setSubmission(null);
      setFormRevision((revision) => revision + 1);
    }
    window.addEventListener("popstate", handleHistoryNavigation);
    return () => window.removeEventListener("popstate", handleHistoryNavigation);
  }, [submission?.pending, submission?.unconfirmed]);

  useEffect(() => {
    if (workspace.state.kind === "login") router.replace("/login");
  }, [workspace.state.kind, router]);

  if (workspace.state.kind !== "ready") {
    return (
      <LoadStateView
        state={workspace.state}
        what="project"
        backHref={`/w/${organization.slug}`}
        backLabel={`Back to ${organization.name}`}
        onRetry={workspace.retry}
      />
    );
  }

  const { project, members } = workspace.state.data;

  function startFreshVisit() {
    if (submission?.pending || submission?.unconfirmed) return;
    files.clear();
    setSubmission(null);
    setFormRevision((revision) => revision + 1);
  }

  async function handleSubmit(values: IssueFormValues) {
    if (submitting.current) return;
    submitting.current = true;
    const token = workspace.guard.start();
    setSubmission((current) => ({
      pending: true,
      message: null,
      fields: null,
      unconfirmed: current?.unconfirmed ?? false,
    }));

    const attachmentIds = readyIds(files);
    const outcome = await createIssue(
      organization.id,
      projectSlug,
      { ...toCreateIssueInput(values), ...(attachmentIds.length > 0 ? { attachmentIds } : {}) },
      attachmentIds.length > 0 ? meId ?? undefined : undefined,
    );
    if (!workspace.guard.accept(token)) {
      submitting.current = false;
      if (outcome.status === "success") {
        setSubmission(null);
        setFormRevision((revision) => revision + 1);
      } else if (outcome.status === "unavailable") {
        setSubmission({ pending: false, message: UNCONFIRMED_CREATE_MESSAGE, fields: null, unconfirmed: true });
      } else {
        setSubmission(null);
        setFormRevision((revision) => revision + 1);
      }
      return;
    }

    if (outcome.status === "success") {
      submitting.current = false;
      files.clear();
      setSubmission(null);
      setFormRevision((revision) => revision + 1);
      router.push(`${listHref}/${outcome.data.number}`);
      return;
    }

    // Held files are used once: a refusal after an unconfirmed attempt means it landed.
    const failure =
      outcome.status === "rejected" && outcome.code === "INVALID_ATTACHMENT"
        ? { kind: "message" as const, message: FILES_USED_MESSAGE }
        : describeIssueFailure(outcome, UNCONFIRMED_CREATE_MESSAGE);

    if (failure.kind === "login") {
      submitting.current = false;
      router.replace("/login");
      return;
    }
    if (failure.kind === "gone") {
      submitting.current = false;
      // The project itself is gone; reloading shows that state.
      setSubmission(null);
      workspace.retry();
      return;
    }

    // The entered values stay in the form either way. A POST whose outcome is
    // unknown is never repeated automatically.
    setSubmission({
      pending: false,
      message: failure.message,
      fields: failure.kind === "message" ? failure.fields ?? null : null,
      unconfirmed: failure.kind === "refresh",
    });
    submitting.current = false;
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <BackLink href={listHref} onNavigate={startFreshVisit}>Back to issues</BackLink>

      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          {project.name} · Issues
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          New issue
        </h1>
      </div>

      <div className="rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8">
        <IssueForm
          key={formRevision}
          assignees={members ? assigneeOptions(members) : null}
          environments={project.environments}
          onSubmit={(values) => void handleSubmit(values)}
          pending={submission?.pending ?? false}
          errorMessage={submission?.message}
          fieldErrors={submission?.fields}
          submitLabel={submission?.unconfirmed ? "Create anyway" : "Create issue"}
          cancelHref={listHref}
          onCancelNavigate={startFreshVisit}
          blocked={files.busy}
          extra={
            <HeldFiles
              queue={files}
              label="Files (optional)"
              hint={`Screenshots, recordings or documents. ${FILE_TYPES_LABEL}. Visible to your team only.`}
              disabled={(submission?.pending ?? false) || !meId}
            />
          }
        />
      </div>
    </div>
  );
}
