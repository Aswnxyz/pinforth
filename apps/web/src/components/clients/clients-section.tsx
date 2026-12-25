"use client";

import { useState } from "react";
import { ClientRow } from "@/components/clients/client-row";
import { AddClientForm } from "@/components/clients/add-client-form";
import { InviteLinkOnce } from "@/components/clients/invite-link-once";
import { InlineLoading, LoadStateView } from "@/components/issues/issue-page-shell";
import { primaryButton } from "@/components/issues/verification/styles";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";
import type { ProjectDetail } from "@/lib/projects/api";
import { listReviewRounds, type ReviewRound } from "@/lib/review-rounds/api";
import { listReviewers, type ReviewerInviteResult, type ReviewerSummary } from "@/lib/reviewers/api";
import {
  defaultOpenEnvironmentIds,
  hasOpenReview,
  reviewableEnvironments,
  sortReviewers,
  widgetNeedsAttention,
  widgetStatusLine,
} from "@/lib/reviewers/reviewer-values";

interface ClientsData {
  reviewers: ReviewerSummary[];
  /** Null when the rounds couldn't be read; only the defaults and the notice use them. */
  rounds: ReviewRound[] | null;
}

async function loadClients(orgId: string, projectSlug: string): Promise<LoadState<ClientsData>> {
  const [reviewers, rounds] = await Promise.all([listReviewers(orgId, projectSlug), listReviewRounds(orgId, projectSlug)]);
  if (reviewers.status === "unauthorized" || rounds.status === "unauthorized") return { kind: "login" };
  if (reviewers.status === "not-found") return { kind: "not-found" };
  if (reviewers.status === "forbidden") return { kind: "forbidden", message: reviewers.message };
  if (reviewers.status !== "success") {
    return { kind: "unavailable", message: "message" in reviewers ? reviewers.message : "Clients couldn’t be loaded." };
  }
  return { kind: "ready", data: { reviewers: reviewers.data.reviewers, rounds: rounds.status === "success" ? rounds.data : null } };
}

/** The Clients page body: client-experience-v1 FE-1. */
export function ClientsSection({
  orgId,
  project,
  projectHref,
  canManage,
  userId,
  onGone,
  onLogin,
}: {
  orgId: string;
  project: ProjectDetail;
  projectHref: string;
  canManage: boolean;
  userId: string;
  onGone: () => void;
  onLogin: () => void;
}) {
  const clients = useGuardedLoad(`${orgId}|${project.slug}|clients`, () => loadClients(orgId, project.slug));
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<ReviewerInviteResult | null>(null);
  const environments = reviewableEnvironments(project.environments);
  const names = new Map(project.environments.map((environment) => [environment.id, environment.name]));
  const installHref = `${projectHref}#widget-install`;

  if (clients.state.kind === "loading") return <InlineLoading label="Loading clients…" />;
  if (clients.state.kind !== "ready") {
    return <LoadStateView state={clients.state} what="clients" backHref={projectHref} backLabel={`Back to ${project.name}`} onRetry={clients.retry} />;
  }

  const { reviewers, rounds } = clients.state.data;
  const key = clients.key;
  const upsert = (reviewer: ReviewerSummary) =>
    clients.update(key, (data) => ({ ...data, reviewers: [reviewer, ...data.reviewers.filter((item) => item.id !== reviewer.id)] }));
  const handleInviteResult = (result: ReviewerInviteResult) => {
    upsert(result.reviewer);
    setShown(result);
    setAdding(false);
    // Opened rounds change the defaults and the notice.
    if (result.openedRounds.length > 0) clients.retry();
  };

  return (
    <div className="space-y-6">
      <section className="space-y-2 rounded-xl border border-border bg-surface-raised p-5 shadow-xs">
        <h2 className="text-base font-semibold text-foreground">Websites</h2>
        {environments.length === 0 ? (
          <p className="text-sm text-muted-foreground">Add a website environment with an address before inviting clients.</p>
        ) : (
          <ul className="space-y-1">
            {environments.map((environment) => (
              <li key={environment.id} className="text-sm">
                <span className="font-medium text-foreground">{environment.name}</span>{" "}
                <span className={widgetNeedsAttention(environment.widget) ? "text-status-qa-pending-foreground" : "text-muted-foreground"}>
                  {widgetStatusLine(environment.widget) ?? ""}
                </span>
              </li>
            ))}
          </ul>
        )}
        {environments.some((environment) => widgetNeedsAttention(environment.widget)) ? (
          <p className="text-sm text-muted-foreground">
            Clients only see the Feedback button where the widget is installed.{" "}
            <a href={installHref} className="font-medium text-foreground underline underline-offset-4">How to install it</a>
          </p>
        ) : null}
        {rounds && environments.length > 0 && !hasOpenReview(environments, rounds) ? (
          <p className="text-sm text-muted-foreground">No website is open for review right now. Inviting a client opens the websites you choose.</p>
        ) : null}
      </section>

      {shown ? <InviteLinkOnce result={shown} environmentNames={names} onDone={() => setShown(null)} /> : null}

      {canManage && !adding && environments.length > 0 ? (
        <button type="button" onClick={() => { setShown(null); setAdding(true); }} className={primaryButton}>
          Add client
        </button>
      ) : null}

      {adding ? (
        <AddClientForm orgId={orgId} projectSlug={project.slug} environments={environments}
          defaultSelected={defaultOpenEnvironmentIds(environments, rounds ?? [])} expectedActorId={userId}
          installHref={installHref} onInvited={handleInviteResult} onUncertain={clients.retry}
          onCancel={() => setAdding(false)} onGone={onGone} onLogin={onLogin} />
      ) : null}

      {reviewers.length === 0 ? (
        <p className="text-sm text-muted-foreground">No clients yet. Invite one and they’ll get an email with a link to the website.</p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface-raised px-5 shadow-xs">
          {sortReviewers(reviewers).map((reviewer) => (
            <ClientRow key={reviewer.id} orgId={orgId} projectSlug={project.slug} reviewer={reviewer} canManage={canManage}
              expectedActorId={userId} onResent={handleInviteResult} onChanged={upsert}
              onRemoved={(reviewerId) => clients.update(key, (data) => ({
                ...data,
                reviewers: data.reviewers.map((item) => item.id === reviewerId ? { ...item, status: "REMOVED", activeDevices: 0 } : item),
              }))}
              onUncertain={clients.retry} onGone={onGone} onLogin={onLogin} />
          ))}
        </ul>
      )}
    </div>
  );
}
