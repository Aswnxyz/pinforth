"use client";

import { useState } from "react";
import { workRoleLabels, workRoles, type WorkRole } from "@pinforth/shared";
import { useAuth } from "@/lib/auth/context";
import type { OrganizationMember } from "@/lib/organizations/members-api";
import { updateMemberWorkRoles } from "@/lib/organizations/work-roles-api";

/** Read-only work role chips, used wherever a member's name is shown. */
export function WorkRoleTags({ roles, inline = false }: { roles: readonly WorkRole[] | undefined; inline?: boolean }) {
  if (!roles || roles.length === 0) return null;
  return (
    <span className={inline ? "ml-1 inline-flex gap-1 align-middle" : "contents"}>
      {workRoles.filter((role) => roles.includes(role)).map((role) => (
        <span key={role} className="rounded-full border border-border px-1.5 py-px text-[0.6875rem] font-medium leading-4 text-muted-foreground">
          {workRoleLabels[role]}
        </span>
      ))}
    </span>
  );
}

/**
 * Developer and QA checkboxes for owners and admins; labels for everyone else.
 * Each change is saved straight away and only shown once the API confirms it.
 */
export function MemberWorkRoles({
  orgId,
  member,
  canEdit,
  onSaved,
  onLogin,
}: {
  orgId: string;
  member: OrganizationMember;
  canEdit: boolean;
  onSaved: (workRoles: WorkRole[]) => void;
  onLogin: () => void;
}) {
  const { user } = useAuth();
  const [pending, setPending] = useState<WorkRole | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const current = member.workRoles;
  if (!current) return null;
  if (!canEdit || !user) return <WorkRoleTags roles={current} />;

  async function toggle(role: WorkRole, on: boolean) {
    if (!user || pending || !current) return;
    const next = workRoles.filter((item) => (item === role ? on : current.includes(item)));
    setPending(role);
    setMessage(null);
    const outcome = await updateMemberWorkRoles(orgId, member.id, next, user.id);
    setPending(null);
    if (outcome.status === "success") return onSaved(outcome.data.workRoles);
    if (outcome.status === "unauthorized") return onLogin();
    setMessage(
      outcome.status === "not-found"
        ? "This member is no longer in the workspace. Refresh the page."
        : outcome.status === "unavailable"
          ? "We couldn’t confirm the change. Refresh the page to check it."
          : outcome.message,
    );
  }

  return (
    <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <legend className="sr-only">Work roles for {member.user.name}</legend>
      {workRoles.map((role) => (
        <label key={role} className="inline-flex items-center gap-1.5 text-xs text-foreground">
          <input
            type="checkbox"
            className="accent-accent"
            checked={current.includes(role)}
            disabled={pending !== null}
            onChange={(event) => void toggle(role, event.currentTarget.checked)}
          />
          {workRoleLabels[role]}
        </label>
      ))}
      {pending ? <span role="status" className="text-xs text-muted-foreground">Saving…</span> : null}
      {message ? <span role="alert" className="basis-full text-xs text-danger">{message}</span> : null}
    </fieldset>
  );
}
