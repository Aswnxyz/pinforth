/**
 * Tells Pinforth the widget is installed on this site (client-experience-v1
 * D6). Sent for every visitor, signed in or not, at most once every 6 hours
 * per browser. It carries only the widget version; failures are ignored.
 */

// Mirrors WIDGET_SEEN_INTERVAL_HOURS in packages/shared/src/client-reviewers.ts.
export const SEEN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SEEN_KEY = "pinforth:widget-seen";

function local(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function sendSeen(apiBase: string, version: string, now = Date.now()): void {
  try {
    const store = local();
    const last = Number(store?.getItem(SEEN_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < SEEN_INTERVAL_MS && last <= now) return;
    // Recorded before sending, so a failure or a second tab doesn't resend straight away.
    store?.setItem(SEEN_KEY, String(now));
    void fetch(`${apiBase}/api/v1/widget/seen`, {
      method: "POST",
      credentials: "omit",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    }).catch(() => {});
  } catch {
    // Never let the install check affect the page.
  }
}
