import { workRoleSchema, type WorkRole } from "@pinforth/shared";
import { apiFetch, type ApiResult } from "@/lib/auth/api";
import type { OrganizationMember } from "./members-api";

/** Work roles and the QA test policy: docs/contracts/team-and-integrations-v1.md §3. */

export type WorkRoleOutcome<Data> =
  | { status: "success"; data: Data }
  | { status: "unauthorized" }
  | { status: "not-found" }
  /** QA_MEMBER_REQUIRED, AUTH_ACTOR_MISMATCH and permission or validation refusals. */
  | { status: "rejected"; message: string; code: string | null }
  /** The request may or may not have landed. */
  | { status: "unavailable"; message: string };

export const QA_MEMBER_REQUIRED_MESSAGE = "Keep at least one QA member while this setting is on.";
const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isWorkRoleList(value: unknown): value is WorkRole[] {
  return Array.isArray(value) && value.every((role) => workRoleSchema.safeParse(role).success);
}

function mapOutcome<Data>(res: ApiResult<unknown>, pick: (data: unknown) => Data | null): WorkRoleOutcome<Data> {
  if (res.ok) {
    const data = pick(res.data);
    return data === null ? { status: "unavailable", message: MALFORMED_MESSAGE } : { status: "success", data };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 0 || res.status >= 500) return { status: "unavailable", message: res.message };
  const code = res.code ?? null;
  return { status: "rejected", message: code === "QA_MEMBER_REQUIRED" ? QA_MEMBER_REQUIRED_MESSAGE : res.message, code };
}

const orgPath = (orgId: string) => `/api/v1/organizations/${encodeURIComponent(orgId)}`;

/** Returns the member's saved work roles. Setting the same roles again is a no-op, so a retry is safe. */
export async function updateMemberWorkRoles(orgId: string, memberId: string, workRoles: WorkRole[], expectedActorId: string) {
  const res = await apiFetch(`${orgPath(orgId)}/members/${encodeURIComponent(memberId)}/work-roles`, {
    method: "PATCH",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
    body: JSON.stringify({ workRoles }),
  });
  return mapOutcome(res, (data) => {
    const member = isRecord(data) ? data.member : undefined;
    return isRecord(member) && member.id === memberId && isWorkRoleList(member.workRoles)
      ? { workRoles: member.workRoles }
      : null;
  });
}

/** Returns the saved setting. Repeating the same value is safe. */
export async function updateQaRequiredForTests(orgId: string, qaRequiredForTests: boolean, expectedActorId: string) {
  const res = await apiFetch(orgPath(orgId), {
    method: "PATCH",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
    body: JSON.stringify({ qaRequiredForTests }),
  });
  return mapOutcome(res, (data) => {
    const organization = isRecord(data) ? data.organization : undefined;
    return isRecord(organization) && typeof organization.qaRequiredForTests === "boolean"
      ? { qaRequiredForTests: organization.qaRequiredForTests }
      : null;
  });
}

export const withWorkRoles = (member: OrganizationMember, workRoles: WorkRole[]): OrganizationMember => ({ ...member, workRoles });
