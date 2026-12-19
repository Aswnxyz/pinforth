import type {
  ChecklistEntry,
  ChecklistItem,
  CreateChecklistItemInput,
  DeploymentChecklistResponse,
  UpdateChecklistItemInput,
} from "@pinforth/shared";
import { apiFetch, type ApiResult } from "@/lib/auth/api";

/**
 * Release checklists (release-signoff-v1 §2): the project's items, managed by
 * owners and admins, and ticks that belong to one deployment.
 */

export type { ChecklistEntry, ChecklistItem };

export type ChecklistOutcome<Data> =
  | { status: "success"; data: Data }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string }
  | { status: "not-found" }
  /** CHECKLIST_LIMIT, DEPLOYMENT_ENVIRONMENT_MISMATCH, AUTH_ACTOR_MISMATCH, … */
  | { status: "conflict"; message: string; code: string | null }
  | { status: "rejected"; message: string }
  | { status: "unavailable"; message: string };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown) => value === null || isString(value);

function isItem(value: unknown): value is ChecklistItem {
  return isRecord(value) && isString(value.id) && isString(value.title) && isNullableString(value.description) &&
    typeof value.required === "boolean" && typeof value.visibleToClient === "boolean" &&
    Number.isInteger(value.position) && isNullableString(value.archivedAt);
}

function isEntry(value: unknown): value is ChecklistEntry {
  if (!isRecord(value) || !isItem(value.item)) return false;
  const check = value.check;
  return check === null || (isRecord(check) && isString(check.id) && isString(check.checkedAt) && isNullableString(check.note) &&
    (check.checkedBy === null || (isRecord(check.checkedBy) && isNullableString(check.checkedBy.name))) &&
    (check.copiedFrom === null || (isRecord(check.copiedFrom) && isString(check.copiedFrom.label))));
}

const listOf = <T>(guard: (value: unknown) => value is T) => (value: unknown): value is T[] =>
  Array.isArray(value) && value.every(guard);

function map<Data>(res: ApiResult<unknown>, pick: (data: Record<string, unknown>) => unknown, guard: (value: unknown) => value is Data): ChecklistOutcome<Data> {
  if (res.ok) {
    const data = isRecord(res.data) ? pick(res.data) : undefined;
    return guard(data) ? { status: "success", data } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message: res.message };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code ?? null };
  if (res.status === 0 || res.status >= 500) return { status: "unavailable", message: res.message };
  return { status: "rejected", message: res.message };
}

const projectPath = (orgId: string, projectSlug: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectSlug)}`;
const itemsPath = (orgId: string, projectSlug: string) => `${projectPath(orgId, projectSlug)}/checklist`;
const deploymentPath = (orgId: string, projectSlug: string, environmentId: string, deploymentId: string) =>
  `${projectPath(orgId, projectSlug)}/environments/${encodeURIComponent(environmentId)}/deployments/${encodeURIComponent(deploymentId)}/checklist`;
const write = (method: string, actor: string, body: unknown) =>
  ({ method, headers: { "X-Pinforth-Expected-Actor": actor }, body: JSON.stringify(body) });

const items = (data: Record<string, unknown>) => data.items;
const item = (data: Record<string, unknown>) => data.item;

export async function listChecklistItems(orgId: string, projectSlug: string) {
  return map(await apiFetch(itemsPath(orgId, projectSlug), { method: "GET" }), items, listOf(isItem));
}

export async function addChecklistItem(orgId: string, projectSlug: string, input: CreateChecklistItemInput, actor: string) {
  return map(await apiFetch(itemsPath(orgId, projectSlug), write("POST", actor, input)), item, isItem);
}

export async function updateChecklistItem(orgId: string, projectSlug: string, itemId: string, input: UpdateChecklistItemInput, actor: string) {
  return map(await apiFetch(`${itemsPath(orgId, projectSlug)}/${encodeURIComponent(itemId)}`, write("PATCH", actor, input)), item, isItem);
}

/** Every active item exactly once, in the new order. */
export async function reorderChecklist(orgId: string, projectSlug: string, itemIds: string[], actor: string) {
  return map(await apiFetch(`${itemsPath(orgId, projectSlug)}/order`, write("POST", actor, { itemIds })), items, listOf(isItem));
}

/** Archived items keep their history; archiving twice returns the same item. */
export async function archiveChecklistItem(orgId: string, projectSlug: string, itemId: string, actor: string) {
  return map(await apiFetch(`${itemsPath(orgId, projectSlug)}/${encodeURIComponent(itemId)}/archive`, write("POST", actor, {})), item, isItem);
}

export async function getDeploymentChecklist(orgId: string, projectSlug: string, environmentId: string, deploymentId: string) {
  const res = await apiFetch(deploymentPath(orgId, projectSlug, environmentId, deploymentId), { method: "GET" });
  return map(res, (data) => data.entries, listOf(isEntry));
}

/** Setting a tick it already has is a no-op, so a retry is safe. */
export async function setChecklistTick(
  orgId: string, projectSlug: string, environmentId: string, deploymentId: string, itemId: string,
  input: { checked: boolean; note?: string | null }, actor: string,
) {
  const res = await apiFetch(`${deploymentPath(orgId, projectSlug, environmentId, deploymentId)}/${encodeURIComponent(itemId)}`, write("PUT", actor, input));
  return map(res, (data) => data.entry, isEntry);
}

/** Ticks what's ticked on another deployment of the same environment and not yet ticked here. */
export async function copyChecklistTicks(
  orgId: string, projectSlug: string, environmentId: string, deploymentId: string, fromDeploymentId: string, actor: string,
) {
  const res = await apiFetch(`${deploymentPath(orgId, projectSlug, environmentId, deploymentId)}/copy`, write("POST", actor, { fromDeploymentId }));
  const isCopy = (value: unknown): value is { entries: ChecklistEntry[]; copied: number } =>
    isRecord(value) && listOf(isEntry)(value.entries) && Number.isInteger(value.copied);
  return map(res, (data) => data, isCopy);
}

export type { DeploymentChecklistResponse };
