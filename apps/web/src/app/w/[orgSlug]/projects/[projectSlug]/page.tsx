"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AgentTokensSection } from "@/components/agents/agent-tokens-section";
import { AppHeader } from "@/components/app/app-header";
import { EnvironmentDeployments } from "@/components/deployments/environment-deployments";
import { EditProjectForm } from "@/components/projects/edit-project-form";
import { EnvironmentForm } from "@/components/projects/environment-form";
import { EnvironmentList } from "@/components/projects/environment-list";
import { ProjectOverview } from "@/components/projects/project-overview";
import { WidgetInstallCard } from "@/components/projects/widget-install-card";
import { EnvironmentInvite } from "@/components/review-rounds/environment-invite";
import { EnvironmentReviewers } from "@/components/review-rounds/environment-reviewers";
import { WorkspaceGate } from "@/components/workspace/workspace-gate";
import { WorkspaceLoading } from "@/components/workspace/workspace-states";
import { FormAlert } from "@/components/ui/form-alert";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { useWorkspaces } from "@/lib/organizations/context";
import {
  canManageProjects,
  resolveOrganizationAccess,
} from "@/lib/organizations/organization-access";
import {
  createEnvironment,
  updateEnvironment,
  updateProject,
  type UpdateProjectInput,
} from "@/lib/projects/api";
import {
  createEnvironmentCreationState,
  describeEnvironmentCreateFailure,
  describeCreationFollowUp,
  environmentListed,
  environmentMatches,
  type EnvironmentCreationState,
} from "@/lib/projects/environment-create";
import {
  createEnvironmentEditState,
  describeEnvironmentEditFailure,
  environmentChangesAreLive,
  prepareEnvironmentUpdate,
  ENVIRONMENT_NOT_REFLECTED_MESSAGE,
  ENVIRONMENT_SAVED_DETAILS_NOT_LOADED_MESSAGE,
  UNCONFIRMED_ENVIRONMENT_EDIT_MESSAGE,
  type EnvironmentEditState,
  type EnvironmentUpdateInput,
} from "@/lib/projects/environment-edit";
import type { EnvironmentValues } from "@/lib/projects/environment-validation";
import {
  createEditProjectState,
  describeEditProjectFailure,
  changesAreLive,
  EDIT_NOT_SAVED_MESSAGE,
  EDIT_SAVED_DETAILS_NOT_LOADED_MESSAGE,
  UNCONFIRMED_EDIT_MESSAGE,
  type EditProjectState,
} from "@/lib/projects/project-edit";
import {
  createRequestGuard,
  loadProjectDetail,
  type ProjectDetailState,
} from "@/lib/projects/project-detail";

export default function ProjectDetailPage() {
  return (
    <WorkspaceGate>
      {/* The slugs are only known at request time, so they are read behind a
          Suspense boundary and the shell can still be prerendered. */}
      <Suspense fallback={<WorkspaceLoading />}>
        <ProjectDetailView />
      </Suspense>
    </WorkspaceGate>
  );
}

function ProjectDetailView() {
  const params = useParams<{ orgSlug: string; projectSlug: string }>();
  const { organizations } = useWorkspaces();

  // The URL slug is never trusted: the workspace must be one the signed-in
  // user can actually reach, or the state is "unavailable".
  const access = resolveOrganizationAccess(organizations, params.orgSlug);

  if (access.kind === "unavailable") {
    return <UnavailableWorkspace />;
  }

  const { organization } = access;

  return (
    <div className="flex min-h-dvh flex-col bg-surface text-foreground">
      <AppHeader organization={organization} />

      <main className="flex-1 px-4 py-8 sm:px-6 sm:py-10">
        {/* Keyed by id so a different workspace always starts from a fresh
            load — project data from one organization is never carried over
            into another. */}
        <ProjectDetailSection
          key={organization.id}
          organization={organization}
          projectSlug={params.projectSlug}
        />
      </main>

      <footer className="border-t border-border px-5 py-6 text-center text-xs text-muted-foreground">
        Pinforth — from feedback to sign-off.
      </footer>
    </div>
  );
}

/**
 * The project itself, plus the state of the in-flight request.
 *
 * The request addresses the organization by its backend id (never the URL
 * slug), and `loadProjectDetail` never throws — every failure arrives as a
 * typed outcome. A response from a superseded request is dropped by the
 * guard, so switching projects or workspaces can never show stale data.
 */
function ProjectDetailSection({
  organization,
  projectSlug,
}: {
  organization: OrganizationSummary;
  projectSlug: string;
}) {
  const router = useRouter();

  const [retryToken, setRetryToken] = useState(0);

  // Identifies the request this render belongs to. When it changes (another
  // project, another organization, a retry) the derived state below is
  // loading again, so data fetched under one URL is never rendered under
  // another — no effect has to reset anything.
  const requestKey = `${organization.id}|${projectSlug}|${retryToken}`;

  const [result, setResult] = useState<{
    key: string;
    state: ProjectDetailState;
  } | null>(null);

  const guard = useRef(createRequestGuard());

  useEffect(() => {
    const token = guard.current.start();

    loadProjectDetail(organization.id, projectSlug).then((state) => {
      // A newer request has started; this result belongs to the past.
      if (guard.current.accept(token)) {
        setResult({ key: requestKey, state });
      }
    });
  }, [organization.id, projectSlug, requestKey]);

  const state: ProjectDetailState =
    result && result.key === requestKey ? result.state : { kind: "loading" };

  // The editing session of this exact request key. A different key (another
  // project, another organization, a retry) always derives as "not
  // editing", so a form, its values and its errors are never carried across
  // — and a late mutation response, which checks the key before writing,
  // can never reach another project's screen.
  const [edit, setEdit] = useState<EditProjectState | null>(null);
  const activeEdit = edit && edit.key === requestKey ? edit : null;

  // The environment-creation session, isolated by the same request key as
  // the editing session above. The two never share state: each is cleared by
  // its own key check, so a form or its errors cannot cross projects or
  // organizations, and a late POST response can never reach another screen.
  const [adding, setAdding] = useState<EnvironmentCreationState | null>(null);
  const activeAdding = adding && adding.key === requestKey ? adding : null;

  // The environment-editing session, isolated the same way and further tied
  // to the environment's backend id, so a form never shows another
  // environment's values and a late PATCH/GET response can never reach
  // another project's or environment's screen.
  const [environmentEdit, setEnvironmentEdit] =
    useState<EnvironmentEditState | null>(null);
  const activeEnvironmentEdit =
    environmentEdit && environmentEdit.key === requestKey
      ? environmentEdit
      : null;

  // The environment whose reviewer invite is open, bound to the request key
  // like the other sessions. The invite owns its own requests.
  const [inviting, setInviting] = useState<{ key: string; environmentId: string } | null>(null);
  const activeInviteId =
    inviting && inviting.key === requestKey ? inviting.environmentId : null;

  // Per environment: bumped when its invite closes, so a new link shows up.
  const [reviewerReloads, setReviewerReloads] = useState<Record<string, number>>({});

  useEffect(() => {
    // The session was confirmed invalid by the API's refresh flow.
    if (
      state.kind === "login" ||
      activeEdit?.sessionExpired ||
      activeAdding?.sessionExpired ||
      activeEnvironmentEdit?.sessionExpired
    ) {
      router.replace("/login");
    }
  }, [
    state.kind,
    activeEdit?.sessionExpired,
    activeAdding?.sessionExpired,
    activeEnvironmentEdit?.sessionExpired,
    router,
  ]);

  if (state.kind === "loading" || state.kind === "login") {
    return <WorkspaceLoading />;
  }

  const backLink = (
    <Link
      href={`/w/${organization.slug}`}
      className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 fill-current">
        <path d="M9.78 12.78a.75.75 0 0 1-1.06 0L4.47 8.53a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 1.06L6.81 8l2.97 2.97a.75.75 0 0 1 0 1.06Z" />
      </svg>
      Back to {organization.name}
    </Link>
  );

  if (state.kind === "not-found") {
    // Missing and inaccessible share this exact state, on purpose: the
    // response must not reveal whether a project exists.
    return (
      <div className="mx-auto w-full max-w-3xl">
        {backLink}
        <div className="mt-4 rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Project not available
          </h1>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            This project is not available. The link may be out of date, or
            you may not have access to it.
          </p>
        </div>
      </div>
    );
  }

  if (state.kind === "forbidden") {
    return (
      <div className="mx-auto w-full max-w-3xl">
        {backLink}
        <div className="mt-4 rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            You don’t have access to this project
          </h1>
          <div className="mt-4">
            <FormAlert>{state.message}</FormAlert>
          </div>
        </div>
      </div>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <div className="mx-auto w-full max-w-3xl">
        {backLink}
        <div className="mt-4 rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Project unavailable
          </h1>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            We could not load this project. This is usually temporary.
          </p>

          <div className="mt-4">
            <FormAlert>{state.message}</FormAlert>
          </div>

          <button
            type="button"
            onClick={() => setRetryToken((token) => token + 1)}
            className="mt-6 inline-flex h-11 w-full items-center justify-center rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground shadow-xs transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:w-auto"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  const { project } = state;

  /**
   * Reads the project back after a PATCH and reconciles the screen.
   *
   * `changes` is what was submitted (or null for a plain manual refresh);
   * when the refreshed project matches them the edit landed and the form
   * closes on backend-authoritative values, and when it does not the form
   * keeps the entered values for another try. No automatic PATCH retry ever
   * happens here — only this read.
   */
  async function runCheck(
    key: string,
    token: number,
    changes: UpdateProjectInput | null,
    patchConfirmed: boolean,
  ) {
    setEdit((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "checking",
            message: null,
            fields: null,
            offerRefresh: false,
            patchConfirmed,
          }
        : current,
    );

    const check = await loadProjectDetail(organization.id, projectSlug);

    if (!guard.current.accept(token)) return;

    if (check.kind === "login") {
      setEdit((current) =>
        current && current.key === key
          ? { ...current, sessionExpired: true }
          : current,
      );
      return;
    }

    if (check.kind === "ready") {
      setResult({ key, state: check });

      if (changes && !changesAreLive(changes, check.project)) {
        setEdit((current) =>
          current && current.key === key
            ? {
                ...current,
                phase: "editing",
                message: EDIT_NOT_SAVED_MESSAGE,
                offerRefresh: false,
              }
            : current,
        );
        return;
      }

      setEdit(null);
      return;
    }

    if (check.kind === "not-found") {
      setEdit(null);
      setRetryToken((token) => token + 1);
      return;
    }

    // The read-back failed. The entered values stay untouched, and the
    // message depends on whether the save itself was confirmed.
    setEdit((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "editing",
            message: patchConfirmed
              ? EDIT_SAVED_DETAILS_NOT_LOADED_MESSAGE
              : UNCONFIRMED_EDIT_MESSAGE,
            offerRefresh: true,
          }
        : current,
    );
  }

  async function handleSave(changes: UpdateProjectInput) {
    const key = requestKey;
    const token = guard.current.start();

    setEdit((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "saving",
            changes,
            patchConfirmed: false,
            message: null,
            fields: null,
            offerRefresh: false,
          }
        : current,
    );

    const outcome = await updateProject(organization.id, projectSlug, changes);

    // A newer request superseded this one (project or organization
    // switched); its response must not touch this screen.
    if (!guard.current.accept(token)) return;

    if (outcome.status === "success") {
      await runCheck(key, token, changes, true);
      return;
    }

    const failure = describeEditProjectFailure(outcome);

    if (failure.kind === "login") {
      setEdit((current) =>
        current && current.key === key
          ? { ...current, sessionExpired: true }
          : current,
      );
      return;
    }

    if (failure.kind === "gone") {
      setEdit(null);
      setRetryToken((token) => token + 1);
      return;
    }

    // The entered values are preserved either way: a rejected save can be
    // corrected, and an unconfirmed one must be checked before retrying.
    setEdit((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "editing",
            message: failure.message,
            fields: failure.kind === "message" ? failure.fields ?? null : null,
            offerRefresh: failure.kind === "refresh",
          }
        : current,
    );
  }

  function handleRefresh() {
    const key = requestKey;
    const token = guard.current.start();

    void runCheck(
      key,
      token,
      activeEdit?.changes ?? null,
      activeEdit?.patchConfirmed ?? false,
    );
  }

  /**
   * Reads the project back after a POST and reconciles the environment list.
   *
   * A confirmed creation is recognised by the returned environment's backend
   * id; an unconfirmed one only by exact name and URL, which suggests but
   * never proves which request created an environment. When the refreshed
   * details do not (yet) contain it — or cannot be read at all — the entered
   * values stay put and this read is offered again. The POST itself is never
   * repeated automatically.
   */
  async function runCreateCheck(
    key: string,
    token: number,
    values: EnvironmentValues | null,
    postConfirmed: boolean,
    createdId: string | null,
  ) {
    setAdding((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "checking",
            message: null,
            fields: null,
            offerRefresh: false,
            postConfirmed,
            createdId,
          }
        : current,
    );

    const check = await loadProjectDetail(organization.id, projectSlug);

    if (!guard.current.accept(token)) return;

    if (check.kind === "login") {
      setAdding((current) =>
        current && current.key === key
          ? { ...current, sessionExpired: true }
          : current,
      );
      return;
    }

    if (check.kind === "ready") {
      setResult({ key, state: check });

      const reflected = createdId
        ? environmentListed(createdId, check.project)
        : values
          ? environmentMatches(values, check.project)
          : true;

      if (reflected) {
        setAdding(null);
        return;
      }
    } else if (check.kind === "not-found") {
      setAdding(null);
      setRetryToken((token) => token + 1);
      return;
    }

    // The refreshed details do not (yet) show the environment, or could not
    // be read. Never a claim that the POST failed: the message depends on
    // whether the POST itself was confirmed, and on whether the read-back
    // even resolved.
    setAdding((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "filling",
            message: describeCreationFollowUp(
              postConfirmed,
              check.kind === "ready" ? "listed-missing" : "unreadable",
            ),
            offerRefresh: true,
          }
        : current,
    );
  }

  async function handleCreate(values: EnvironmentValues) {
    const key = requestKey;
    const token = guard.current.start();

    // A confirmed POST is never sent twice: while the created environment is
    // missing from the details, saving again only re-reads the project.
    if (activeAdding?.postConfirmed) {
      await runCreateCheck(
        key,
        token,
        activeAdding.values,
        true,
        activeAdding.createdId,
      );
      return;
    }

    setAdding((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "creating",
            values,
            postConfirmed: false,
            createdId: null,
            message: null,
            fields: null,
            offerRefresh: false,
          }
        : current,
    );

    const outcome = await createEnvironment(
      organization.id,
      projectSlug,
      values,
    );

    // A newer request superseded this one (project or organization
    // switched); its response must not touch this screen.
    if (!guard.current.accept(token)) return;

    if (outcome.status === "success") {
      await runCreateCheck(key, token, values, true, outcome.data.id);
      return;
    }

    const failure = describeEnvironmentCreateFailure(outcome);

    if (failure.kind === "login") {
      setAdding((current) =>
        current && current.key === key
          ? { ...current, sessionExpired: true }
          : current,
      );
      return;
    }

    if (failure.kind === "gone") {
      setAdding(null);
      setRetryToken((token) => token + 1);
      return;
    }

    // The entered values are preserved either way: a rejected creation can
    // be corrected, and an unconfirmed one must be checked before retrying.
    setAdding((current) =>
      current && current.key === key
        ? {
            ...current,
            phase: "filling",
            message: failure.message,
            fields: failure.kind === "message" ? failure.fields ?? null : null,
            offerRefresh: failure.kind === "refresh",
          }
        : current,
    );
  }

  function handleCreateRefresh() {
    const key = requestKey;
    const token = guard.current.start();

    void runCreateCheck(
      key,
      token,
      activeAdding?.values ?? null,
      activeAdding?.postConfirmed ?? false,
      activeAdding?.createdId ?? null,
    );
  }

  /**
   * Reads the project back after an environment PATCH and reconciles the
   * screen.
   *
   * The submitted `changes` name exactly the fields that were sent, so the
   * refreshed environment can be compared on those alone. A confirmed save
   * whose values are live closes editing on backend-authoritative data; a
   * refresh that still shows older values never claims the PATCH failed —
   * the read may be behind — so the form keeps its values and offers this
   * same read again. No automatic PATCH retry ever happens here.
   */
  async function runEnvironmentEditCheck(
    key: string,
    token: number,
    environmentId: string,
    changes: EnvironmentUpdateInput | null,
    patchConfirmed: boolean,
  ) {
    setEnvironmentEdit((current) =>
      current &&
      current.key === key &&
      current.environmentId === environmentId
        ? {
            ...current,
            phase: "checking",
            message: null,
            fields: null,
            offerRefresh: false,
            changes,
            patchConfirmed,
          }
        : current,
    );

    const check = await loadProjectDetail(organization.id, projectSlug);

    if (!guard.current.accept(token)) return;

    if (check.kind === "login") {
      setEnvironmentEdit((current) =>
        current &&
        current.key === key &&
        current.environmentId === environmentId
          ? { ...current, sessionExpired: true }
          : current,
      );
      return;
    }

    if (check.kind === "ready") {
      setResult({ key, state: check });

      const environment = check.project.environments.find(
        (candidate) => candidate.id === environmentId,
      );

      if (
        environment &&
        (!changes || environmentChangesAreLive(changes, environment))
      ) {
        setEnvironmentEdit(null);
        return;
      }
    } else if (check.kind === "not-found") {
      // The project is gone or inaccessible; reloading shows its state.
      setEnvironmentEdit(null);
      setRetryToken((token) => token + 1);
      return;
    }

    // Either the environment is no longer listed, its refreshed values do
    // not yet reflect the save, or the read-back failed entirely. The
    // entered values stay untouched and the same read is offered again.
    setEnvironmentEdit((current) =>
      current &&
      current.key === key &&
      current.environmentId === environmentId
        ? {
            ...current,
            phase: "editing",
            message: patchConfirmed
              ? check.kind === "ready"
                ? ENVIRONMENT_NOT_REFLECTED_MESSAGE
                : ENVIRONMENT_SAVED_DETAILS_NOT_LOADED_MESSAGE
              : UNCONFIRMED_ENVIRONMENT_EDIT_MESSAGE,
            offerRefresh: true,
          }
        : current,
    );
  }

  async function handleEnvironmentSave(values: EnvironmentValues) {
    if (!activeEnvironmentEdit) return;

    const key = requestKey;
    const environmentId = activeEnvironmentEdit.environmentId;
    const environment = project.environments.find(
      (candidate) => candidate.id === environmentId,
    );
    if (!environment) return;

    // The partial update is computed from the backend-authoritative values
    // the form was prefilled with, so only real changes are sent.
    const changes = prepareEnvironmentUpdate(
      { name: environment.name, url: environment.url },
      values,
    );

    // Nothing was edited, so there is no PATCH to send.
    if (Object.keys(changes).length === 0) {
      setEnvironmentEdit(null);
      return;
    }

    const token = guard.current.start();

    // A confirmed PATCH is never sent twice: while the refreshed details lag
    // behind, saving again only re-reads the project.
    if (activeEnvironmentEdit.patchConfirmed) {
      await runEnvironmentEditCheck(
        key,
        token,
        environmentId,
        changes,
        true,
      );
      return;
    }

    setEnvironmentEdit((current) =>
      current &&
      current.key === key &&
      current.environmentId === environmentId
        ? {
            ...current,
            phase: "saving",
            changes,
            patchConfirmed: false,
            message: null,
            fields: null,
            offerRefresh: false,
          }
        : current,
    );

    const outcome = await updateEnvironment(
      organization.id,
      projectSlug,
      environmentId,
      changes,
    );

    // A newer request superseded this one (project or organization
    // switched); its response must not touch this screen.
    if (!guard.current.accept(token)) return;

    if (outcome.status === "success") {
      // The response carries the authoritative environment; its id is what
      // the read-back is matched against.
      await runEnvironmentEditCheck(
        key,
        token,
        outcome.data.id,
        changes,
        true,
      );
      return;
    }

    const failure = describeEnvironmentEditFailure(outcome);

    if (failure.kind === "login") {
      setEnvironmentEdit((current) =>
        current &&
        current.key === key &&
        current.environmentId === environmentId
          ? { ...current, sessionExpired: true }
          : current,
      );
      return;
    }

    if (failure.kind === "gone") {
      setEnvironmentEdit(null);
      setRetryToken((token) => token + 1);
      return;
    }

    // The entered values are preserved either way: a rejected save can be
    // corrected, and an unconfirmed one must be checked before retrying.
    setEnvironmentEdit((current) =>
      current &&
      current.key === key &&
      current.environmentId === environmentId
        ? {
            ...current,
            phase: "editing",
            message: failure.message,
            fields: failure.kind === "message" ? failure.fields ?? null : null,
            offerRefresh: failure.kind === "refresh",
          }
        : current,
    );
  }

  function handleEnvironmentEditRefresh() {
    const key = requestKey;
    const token = guard.current.start();

    void runEnvironmentEditCheck(
      key,
      token,
      activeEnvironmentEdit?.environmentId ?? "",
      activeEnvironmentEdit?.changes ?? null,
      activeEnvironmentEdit?.patchConfirmed ?? false,
    );
  }

  const secondaryButtonClass =
    "inline-flex h-11 items-center justify-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      {backLink}

      {activeEdit ? (
        <div className="space-y-5">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            Edit project
          </h1>

          {activeEdit.message ? (
            <div className="space-y-3">
              <FormAlert>{activeEdit.message}</FormAlert>

              {activeEdit.offerRefresh ? (
                <button
                  type="button"
                  onClick={handleRefresh}
                  className={secondaryButtonClass}
                >
                  Refresh project
                </button>
              ) : null}
            </div>
          ) : null}

          {/* Remounts with the project, so reopening always prefills from
              the current values rather than an earlier session. */}
          <EditProjectForm
            key={requestKey}
            initialValues={{
              name: project.name,
              description: project.description,
            }}
            onSubmit={(changes) => {
              void handleSave(changes);
            }}
            pending={
              activeEdit.phase === "saving" || activeEdit.phase === "checking"
            }
            fieldErrors={activeEdit.fields}
            onCancel={() => setEdit(null)}
          />
        </div>
      ) : (
        <>
          {/* One form at a time: while an environment is being added, the
              project-edit action stays hidden so the two sessions cannot
              compete for the same request guard. */}
          {/* One form at a time: while an environment is being added or
              edited, the project-edit action stays hidden so the sessions
              cannot compete for the same request guard. */}
          {canManageProjects(organization.role) &&
          !activeAdding &&
          !activeEnvironmentEdit &&
          !activeInviteId ? (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setEdit(createEditProjectState(requestKey))}
                className={secondaryButtonClass}
              >
                Edit project
              </button>
            </div>
          ) : null}

          <ProjectOverview orgSlug={organization.slug} project={project} />

          <Link
            href={`/w/${organization.slug}/projects/${project.slug}/issues`}
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-raised p-5 shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span className="min-w-0">
              <span className="block text-base font-semibold text-foreground">Issues</span>
              <span className="mt-0.5 block text-sm leading-6 text-muted-foreground">
                Problems and requests found while reviewing this website.
              </span>
            </span>
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0 fill-current text-muted-foreground">
              <path d="M6.22 12.78a.75.75 0 0 0 1.06 0l4.25-4.25a.75.75 0 0 0 0-1.06L7.28 3.22a.75.75 0 0 0-1.06 1.06L9.19 8l-2.97 2.97a.75.75 0 0 0 0 1.06Z" />
            </svg>
          </Link>

          <Link
            href={`/w/${organization.slug}/projects/${project.slug}/clients`}
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-raised p-5 shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span className="min-w-0">
              <span className="block text-base font-semibold text-foreground">Clients</span>
              <span className="mt-0.5 block text-sm leading-6 text-muted-foreground">
                Invite clients to review the website and report problems from any device.
              </span>
            </span>
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0 fill-current text-muted-foreground">
              <path d="M6.22 12.78a.75.75 0 0 0 1.06 0l4.25-4.25a.75.75 0 0 0 0-1.06L7.28 3.22a.75.75 0 0 0-1.06 1.06L9.19 8l-2.97 2.97a.75.75 0 0 0 0 1.06Z" />
            </svg>
          </Link>

          <Link
            href={`/w/${organization.slug}/projects/${project.slug}/release`}
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-raised p-5 shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span className="min-w-0">
              <span className="block text-base font-semibold text-foreground">Release and approval</span>
              <span className="mt-0.5 block text-sm leading-6 text-muted-foreground">
                What is verified on each version, and the client’s sign-off.
              </span>
            </span>
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0 fill-current text-muted-foreground">
              <path d="M6.22 12.78a.75.75 0 0 0 1.06 0l4.25-4.25a.75.75 0 0 0 0-1.06L7.28 3.22a.75.75 0 0 0-1.06 1.06L9.19 8l-2.97 2.97a.75.75 0 0 0 0 1.06Z" />
            </svg>
          </Link>
        </>
      )}

      <section className="space-y-3">
        {/* flex-wrap lets the action drop to its own full-width line on
            narrow screens instead of overflowing the viewport. */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex-1 text-lg font-semibold tracking-tight text-foreground">
            Website environments
          </h2>

          {/* One form at a time: creation and project editing stay hidden
              while an environment edit is open. */}
          {canManageProjects(organization.role) &&
          !activeEdit &&
          !activeEnvironmentEdit &&
          !activeInviteId ? (
            <button
              type="button"
              onClick={() => setAdding(createEnvironmentCreationState(requestKey))}
              className={secondaryButtonClass}
            >
              Add environment
            </button>
          ) : null}
        </div>

        {/* The list stays visible while editing. Edit actions appear only for
            managers and only when no other form owns the screen; each is
            named by its environment's URL so duplicate names stay
            distinguishable. */}
        <EnvironmentList
          environments={project.environments}
          onEdit={
            canManageProjects(organization.role) &&
            !activeEdit &&
            !activeAdding &&
            !activeInviteId
              ? (environment) => {
                  if (!environment.id) return;
                  setEnvironmentEdit(
                    createEnvironmentEditState(requestKey, environment.id),
                  );
                }
              : undefined
          }
          // Guests reach the website through a personal link; the review
          // round the API needs is found or created behind the scenes.
          onInvite={
            canManageProjects(organization.role) &&
            !activeEdit &&
            !activeAdding &&
            !activeEnvironmentEdit &&
            !activeInviteId
              ? (environment) => {
                  if (!environment.id) return;
                  setInviting({ key: requestKey, environmentId: environment.id });
                }
              : undefined
          }
          panel={(environment) =>
            environment.id && environment.id === activeInviteId ? (
              <EnvironmentInvite
                key={environment.id}
                orgId={organization.id}
                projectSlug={projectSlug}
                environment={{ id: environment.id, name: environment.name }}
                onClose={() => {
                  const environmentId = environment.id as string;
                  setInviting(null);
                  setReviewerReloads((current) => ({
                    ...current,
                    [environmentId]: (current[environmentId] ?? 0) + 1,
                  }));
                }}
                onGone={() => {
                  setInviting(null);
                  setRetryToken((token) => token + 1);
                }}
                onLogin={() => router.replace("/login")}
              />
            ) : null
          }
          // Every member can record deployments and see who has access; only
          // managers can revoke.
          footer={(environment) =>
            environment.id ? (
              <div className="space-y-2">
                <EnvironmentDeployments
                  orgId={organization.id}
                  projectSlug={projectSlug}
                  environment={{ id: environment.id, name: environment.name }}
                  latest={
                    project.environments.find((candidate) => candidate.id === environment.id)
                      ?.latestDeployment
                  }
                  canManage={canManageProjects(organization.role)}
                  onGone={() => setRetryToken((token) => token + 1)}
                  onLogin={() => router.replace("/login")}
                />
                <EnvironmentReviewers
                  orgId={organization.id}
                  projectSlug={projectSlug}
                  environment={{ id: environment.id, name: environment.name }}
                  reloadToken={reviewerReloads[environment.id] ?? 0}
                  canRevoke={canManageProjects(organization.role)}
                  onGone={() => setRetryToken((token) => token + 1)}
                  onLogin={() => router.replace("/login")}
                />
              </div>
            ) : null
          }
        />

        {activeAdding ? (
          <div className="space-y-4">
            {activeAdding.message ? (
              <div className="space-y-3">
                <FormAlert>{activeAdding.message}</FormAlert>

                {activeAdding.offerRefresh ? (
                  <button
                    type="button"
                    onClick={handleCreateRefresh}
                    className={secondaryButtonClass}
                  >
                    Refresh project
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Create mode starts empty. Remounts with the project, so
                reopening never carries over an earlier session's values. */}
            <EnvironmentForm
              key={requestKey}
              mode="create"
              onSubmit={(values) => {
                void handleCreate(values);
              }}
              pending={
                activeAdding.phase === "creating" ||
                activeAdding.phase === "checking"
              }
              fieldErrors={activeAdding.fields}
              onCancel={() => setAdding(null)}
            />
          </div>
        ) : null}

        {activeEnvironmentEdit ? (
          <div className="space-y-4">
            {activeEnvironmentEdit.message ? (
              <div className="space-y-3">
                <FormAlert>{activeEnvironmentEdit.message}</FormAlert>

                {activeEnvironmentEdit.offerRefresh ? (
                  <button
                    type="button"
                    onClick={handleEnvironmentEditRefresh}
                    className={secondaryButtonClass}
                  >
                    Refresh project
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Prefilled from the backend-authoritative row rather than the
                user's earlier typing. Keyed by environment id, so picking a
                different row remounts with that environment's values and an
                in-progress edit is never overwritten by an effect. */}
            <EnvironmentForm
              key={activeEnvironmentEdit.environmentId}
              mode="edit"
              initialValues={(() => {
                const environment = project.environments.find(
                  (candidate) => candidate.id === activeEnvironmentEdit.environmentId,
                );
                return environment
                  ? { name: environment.name, url: environment.url }
                  : undefined;
              })()}
              onSubmit={(values) => {
                void handleEnvironmentSave(values);
              }}
              pending={
                activeEnvironmentEdit.phase === "saving" ||
                activeEnvironmentEdit.phase === "checking"
              }
              fieldErrors={activeEnvironmentEdit.fields}
              onCancel={() => setEnvironmentEdit(null)}
            />
          </div>
        ) : null}
      </section>

      {project.environments.length > 0 ? <WidgetInstallCard environments={project.environments} /> : null}

      <AgentTokensSection orgId={organization.id} projectSlug={project.slug} canManage={canManageProjects(organization.role)} />
    </div>
  );
}

function UnavailableWorkspace() {
  return (
    <div className="flex min-h-dvh flex-col bg-surface text-foreground">
      <AppHeader />

      <main className="flex flex-1 items-center justify-center px-4 py-12 sm:px-6">
        <div className="w-full max-w-md rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Workspace not available
          </h1>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            This workspace is not available. The link may be out of date, or
            you may not have access to it.
          </p>

          <Link
            href="/w"
            className="mt-6 inline-flex h-11 w-full items-center justify-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Back to your workspaces
          </Link>
        </div>
      </main>

      <footer className="border-t border-border px-5 py-6 text-center text-xs text-muted-foreground">
        Pinforth — from feedback to sign-off.
      </footer>
    </div>
  );
}
