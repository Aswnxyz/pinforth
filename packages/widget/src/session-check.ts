import { clearSession, type WidgetSession } from "./session";

/**
 * Checks an invited client's device session when a page loads, at most every
 * 15 minutes, so a removed client loses the Feedback button on their next
 * visit rather than at their next send, and the team's "last seen" reflects
 * visits. Only a 401 ends the session; anything else counts as still working.
 */

export const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const CHECK_KEY = "pinforth:reviewer-checked";

function local(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export async function checkReviewerSession(
  apiBase: string,
  session: WidgetSession,
  onEnded: () => void,
  now = Date.now(),
): Promise<void> {
  if (session.kind !== "REVIEWER") return;
  try {
    const store = local();
    const last = Number(store?.getItem(CHECK_KEY));
    if (Number.isFinite(last) && last > 0 && last <= now && now - last < CHECK_INTERVAL_MS) return;
    store?.setItem(CHECK_KEY, String(now));
    const res = await fetch(`${apiBase}/api/v1/widget/reports?limit=1`, {
      method: "GET",
      credentials: "omit",
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (res.status === 401) {
      clearSession("REVIEWER");
      store?.removeItem(CHECK_KEY);
      onEnded();
    }
  } catch {
    // Offline or blocked: keep the session; the next real request will tell.
  }
}
