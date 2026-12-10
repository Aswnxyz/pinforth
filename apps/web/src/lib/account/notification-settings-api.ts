import { notificationKinds, type NotificationKind, type NotificationSettings } from "@pinforth/shared";
import { apiFetch, type ApiResult } from "@/lib/auth/api";

/**
 * The signed-in member's team email settings: docs/contracts/notifications-v1.md §6.
 * Settings are per person, across all their workspaces.
 */

export type { NotificationKind, NotificationSettings };

export type SettingsOutcome =
  | { status: "success"; settings: NotificationSettings }
  | { status: "unauthorized" }
  /** AUTH_ACTOR_MISMATCH: another account signed in since the page loaded. */
  | { status: "actor-changed"; message: string }
  | { status: "failed"; message: string };

const PATH = "/api/v1/account/notification-settings";
const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readSettings(data: unknown): NotificationSettings | null {
  if (!isRecord(data) || !isRecord(data.settings)) return null;
  const settings = data.settings;
  return notificationKinds.every((kind) => typeof settings[kind] === "boolean")
    ? (Object.fromEntries(notificationKinds.map((kind) => [kind, settings[kind]])) as NotificationSettings)
    : null;
}

function toOutcome(res: ApiResult<unknown>): SettingsOutcome {
  if (res.ok) {
    const settings = readSettings(res.data);
    return settings ? { status: "success", settings } : { status: "failed", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 409 && res.code === "AUTH_ACTOR_MISMATCH") {
    return { status: "actor-changed", message: "You’re signed in as someone else now. Refresh the page to see their settings." };
  }
  return { status: "failed", message: res.message };
}

export async function getNotificationSettings(): Promise<SettingsOutcome> {
  return toOutcome(await apiFetch(PATH, { method: "GET" }));
}

/** Setting a value it already has is harmless, so a retry is always safe. */
export async function updateNotificationSetting(
  kind: NotificationKind,
  enabled: boolean,
  expectedActorId: string,
): Promise<SettingsOutcome> {
  return toOutcome(await apiFetch(PATH, {
    method: "PATCH",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
    body: JSON.stringify({ [kind]: enabled }),
  }));
}
