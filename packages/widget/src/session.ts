/**
 * The reviewer's widget session.
 *
 * Two kinds (docs/contracts/client-experience-v1.md §3.4):
 * - `GUEST` (`pf_ws_`): a one-off review link, kept in `sessionStorage` for
 *   this tab and a few hours.
 * - `REVIEWER` (`pf_rs_`): an invited client, kept in `localStorage` so the
 *   device stays signed in for up to 30 days.
 *
 * Either token only works from this website's origin; the website's own
 * scripts can read it, which is acceptable for that scope. Storage can be
 * unavailable (private mode, blocked site data), so every access is guarded
 * and the widget then lives for this page only.
 */

export type SessionKind = "GUEST" | "REVIEWER";

export interface WidgetSession {
  kind: SessionKind;
  token: string;
  expiresAt: string;
  projectName: string;
  environment: { name: string; url: string };
  /** Null for reviewers: the team's review rounds are not shown to clients. */
  roundName: string | null;
  reviewer: { name: string | null; email: string | null };
}

// Mirrors packages/shared/src/client-reviewers.ts; the widget doesn't bundle zod.
export const TOKEN_PREFIX: Record<SessionKind, string> = { GUEST: "pf_ws_", REVIEWER: "pf_rs_" };

const KEYS: Record<SessionKind, string> = {
  GUEST: "pinforth:widget-session",
  REVIEWER: "pinforth:reviewer-session",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNullableString = (value: unknown) => value === null || typeof value === "string";

export function isWidgetSession(value: unknown): value is WidgetSession {
  if (!isRecord(value) || (value.kind !== "GUEST" && value.kind !== "REVIEWER")) return false;
  const kind = value.kind;
  return (
    typeof value.token === "string" &&
    value.token.startsWith(TOKEN_PREFIX[kind]) &&
    typeof value.expiresAt === "string" &&
    !Number.isNaN(Date.parse(value.expiresAt)) &&
    typeof value.projectName === "string" &&
    isRecord(value.environment) &&
    typeof value.environment.name === "string" &&
    typeof value.environment.url === "string" &&
    (kind === "GUEST" ? typeof value.roundName === "string" : isNullableString(value.roundName)) &&
    isRecord(value.reviewer) &&
    isNullableString(value.reviewer.name) &&
    isNullableString(value.reviewer.email)
  );
}

// The server extends a reviewer session on use, up to 90 days from sign-in, without
// telling the widget; the stored expiry is the first 30 days, so only the 90-day cap
// is final here and a 401 is the real answer.
const REVIEWER_EXTENSION_MS = 60 * 24 * 60 * 60 * 1000;

export function sessionExpired(session: WidgetSession, now = Date.now()): boolean {
  const extra = session.kind === "REVIEWER" ? REVIEWER_EXTENSION_MS : 0;
  return Date.parse(session.expiresAt) + extra <= now;
}

function storage(kind: SessionKind): Storage | null {
  try {
    return kind === "REVIEWER" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function read(kind: SessionKind, now: number): WidgetSession | null {
  try {
    const raw = storage(kind)?.getItem(KEYS[kind]);
    if (!raw) return null;

    const parsed: unknown = JSON.parse(raw);
    // Guest sessions saved before sessions had a kind.
    const value = isRecord(parsed) && parsed.kind === undefined ? { ...parsed, kind: "GUEST" } : parsed;
    if (!isWidgetSession(value) || value.kind !== kind || sessionExpired(value, now)) {
      clearSession(kind);
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** This tab's one-off review comes first; otherwise the device's invited session. */
export function loadSession(now = Date.now()): WidgetSession | null {
  return read("GUEST", now) ?? read("REVIEWER", now);
}

export function saveSession(session: WidgetSession): void {
  try {
    storage(session.kind)?.setItem(KEYS[session.kind], JSON.stringify(session));
  } catch {
    // Kept in memory only; the review still works until the page reloads.
  }
}

/** Clears one kind, or both when none is given. */
export function clearSession(kind?: SessionKind): void {
  for (const each of kind ? [kind] : (["GUEST", "REVIEWER"] as const)) {
    try {
      storage(each)?.removeItem(KEYS[each]);
    } catch {
      // Nothing to clear.
    }
  }
}

/** Whether the session belongs to the website the widget is running on. */
export function sessionMatchesOrigin(session: WidgetSession, origin: string): boolean {
  try {
    return new URL(session.environment.url).origin === origin;
  } catch {
    return false;
  }
}
