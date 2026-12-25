import { afterEach, describe, expect, it, vi } from "vitest";
import { exchangeHandoff, signOutSession, submitIssue } from "../src/api";
import { clearSession, isWidgetSession, loadSession, saveSession, sessionExpired, type WidgetSession } from "../src/session";
import { mountWidget, type WidgetController } from "../src/widget";

/** Invited clients and the one-box report: docs/contracts/client-experience-v1.md §3.4, FE-3, FE-4. */

const reviewer: WidgetSession = {
  kind: "REVIEWER",
  token: "pf_rs_Qm9vZ2xlU2Vzc2lvblRva2VuMTIzNDU2",
  expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  projectName: "Portal",
  environment: { name: "Staging", url: "https://staging.acme.com" },
  roundName: null,
  reviewer: { name: "Priya", email: "priya@client.com" },
};
const guest: WidgetSession = {
  kind: "GUEST",
  token: "pf_ws_7e930182417df8a95628103759247190",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  projectName: "Portal",
  environment: { name: "Staging", url: "https://staging.acme.com" },
  roundName: "Sprint 14",
  reviewer: { name: "Alice", email: null },
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let widget: WidgetController | null = null;

afterEach(() => {
  widget?.destroy();
  widget = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearSession();
  document.body.replaceChildren();
});

const host = () => document.querySelector("[data-pinforth-widget]");
const shadow = () => host()!.shadowRoot!;
const panelText = () => shadow().querySelector(".panel")?.textContent ?? "";
const button = (label: string) =>
  [...shadow().querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

function describeProblem(value: string) {
  const box = shadow().querySelector<HTMLTextAreaElement>("textarea[name='description']")!;
  box.value = value;
  box.dispatchEvent(new Event("input"));
}
const submit = () => shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

function record(...responses: Array<() => Response | Promise<Response>>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let index = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return responses[Math.min(index++, responses.length - 1)]();
  }));
  return calls;
}

describe("reviewer sessions", () => {
  it("keep the device signed in through localStorage", () => {
    saveSession(reviewer);
    expect(window.localStorage.getItem("pinforth:reviewer-session")).not.toBeNull();
    expect(window.sessionStorage.getItem("pinforth:widget-session")).toBeNull();
    // A reload: nothing in this tab, the device's session comes back.
    expect(loadSession()).toEqual(reviewer);
  });

  it("let this tab's one-off review come first", () => {
    saveSession(reviewer);
    saveSession(guest);
    expect(loadSession()?.kind).toBe("GUEST");
    clearSession("GUEST");
    expect(loadSession()?.kind).toBe("REVIEWER");
  });

  it("only pair each token with its kind", () => {
    expect(isWidgetSession({ ...reviewer, kind: "GUEST", roundName: "Sprint 14" })).toBe(false);
    expect(isWidgetSession({ ...guest, kind: "REVIEWER" })).toBe(false);
    window.localStorage.setItem("pinforth:reviewer-session", JSON.stringify({ ...reviewer, token: guest.token }));
    expect(loadSession()).toBeNull();
    expect(window.localStorage.getItem("pinforth:reviewer-session")).toBeNull();
  });

  it("still read a guest session saved before sessions had a kind", () => {
    const { kind: _kind, ...legacy } = guest;
    window.sessionStorage.setItem("pinforth:widget-session", JSON.stringify(legacy));
    expect(loadSession()).toEqual(guest);
  });

  it("come from an exchange that says REVIEWER, and only with a pf_rs_ token", async () => {
    const data = {
      kind: "REVIEWER",
      sessionToken: reviewer.token,
      expiresAt: reviewer.expiresAt,
      project: { id: "p", name: "Portal", slug: "portal" },
      environment: { id: "e", name: "Staging", slug: "staging", url: "https://staging.acme.com" },
      reviewRound: null,
      reviewer: { name: "Priya", email: "priya@client.com" },
    };
    record(() => json({ success: true, data }, 200));
    expect(await exchangeHandoff("http://api.test", "pf_rh_code")).toEqual({ status: "success", session: reviewer });

    record(() => json({ success: true, data: { ...data, kind: "GUEST" } }, 200));
    expect((await exchangeHandoff("http://api.test", "pf_rh_code")).status).toBe("unavailable");
  });

  it("sign out with a DELETE, forget the device and remove the widget", async () => {
    saveSession(reviewer);
    const calls = record(() => new Response(null, { status: 204 }));
    widget = mountWidget({ apiBase: "http://api.test", session: reviewer, view: { kind: "home" } });

    expect(panelText()).toContain("Portal · Staging · reviewing as Priya");
    expect(panelText()).toContain("You stay signed in on this device.");
    button("Sign out on this device")!.click();
    await flush();

    expect(calls[0].url).toBe("http://api.test/api/v1/widget/sessions/current");
    expect(calls[0].init).toMatchObject({ method: "DELETE", credentials: "omit" });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${reviewer.token}`);
    expect(window.localStorage.getItem("pinforth:reviewer-session")).toBeNull();
    expect(host()).toBeNull();
  });

  it("forget the device on a 401 and say so only while the client is using the panel", async () => {
    saveSession(reviewer);
    record(() => json({ success: false, message: "Session has expired" }, 401));
    widget = mountWidget({ apiBase: "http://api.test", session: reviewer, view: { kind: "home" } });

    button("Report the whole page")!.click();
    describeProblem("Late report");
    submit();
    await flush();

    expect(window.localStorage.getItem("pinforth:reviewer-session")).toBeNull();
    expect(panelText()).toContain("You’re signed out of this review");
    expect(shadow().querySelector(".launcher")).toBeNull();
  });

  it("keep a device session past its first 30 days, since the server extends it on use", () => {
    const extended = { ...reviewer, expiresAt: new Date(Date.now() - 1000).toISOString() };
    expect(sessionExpired(extended)).toBe(false);
    expect(sessionExpired({ ...extended, kind: "GUEST", token: "pf_ws_x", roundName: "R" })).toBe(true);
  });

  it("leave quietly when a device session is past the 90-day cap", () => {
    const expired = { ...reviewer, expiresAt: new Date(Date.now() - 61 * 24 * 60 * 60 * 1000).toISOString() };
    window.localStorage.setItem("pinforth:reviewer-session", JSON.stringify(expired));
    widget = mountWidget({ apiBase: "http://api.test", session: expired, view: { kind: "collapsed" } });
    button("Feedback")!.click();
    expect(host()).toBeNull();
    expect(window.localStorage.getItem("pinforth:reviewer-session")).toBeNull();
  });
});

describe("one-box report", () => {
  it("sends only what the client wrote, the page and the time it took", async () => {
    const calls = record(() => json({ success: true, data: { issue: { number: 31 } } }, 201));
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_000_000);
    widget = mountWidget({ apiBase: "http://api.test", session: reviewer, view: { kind: "collapsed" } });

    button("Feedback")!.click();
    button("Report the whole page")!.click();
    now.mockReturnValue(1_042_500);
    describeProblem("  The menu covers the logo on my phone  ");
    submit();
    await flush();

    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown> & { context: Record<string, unknown> };
    expect(body.description).toBe("The menu covers the logo on my phone");
    for (const field of ["title", "type", "priority"]) expect(body).not.toHaveProperty(field);
    expect(body.context.composeMs).toBe(42_500);
    expect(panelText()).toContain("Sent as #31.");
  });

  it("asks for a description before sending anything", () => {
    const calls = record(() => json({}, 500));
    widget = mountWidget({ apiBase: "http://api.test", session: reviewer, view: { kind: "home" } });
    button("Report the whole page")!.click();
    describeProblem("   ");
    submit();
    expect(shadow().querySelector(".err")?.textContent).toBe("Describe the problem first.");
    expect(calls).toHaveLength(0);
  });

  it("keeps the draft and the same id while reviews are paused", async () => {
    const calls = record(
      () => json({ success: false, code: "REVIEW_PAUSED", message: "No active review" }, 409),
      () => json({ success: true, data: { issue: { number: 32 } } }, 201),
    );
    widget = mountWidget({ apiBase: "http://api.test", session: reviewer, view: { kind: "home" } });
    button("Report the whole page")!.click();
    describeProblem("Footer link is broken");
    submit();
    await flush();

    expect(panelText()).toContain("The team has paused reviews on this site. Your message is saved here.");
    expect(shadow().querySelector<HTMLTextAreaElement>("textarea[name='description']")!.value).toBe("Footer link is broken");

    button("Try again")!.click();
    await flush();
    const ids = calls.map((call) => (JSON.parse(String(call.init.body)) as { clientMutationId: string }).clientMutationId);
    expect(ids[1]).toBe(ids[0]);
    expect(panelText()).toContain("Sent as #32.");
  });

  it("tells a paused review from another conflict", async () => {
    record(() => json({ success: false, code: "REVIEW_PAUSED", message: "x" }, 409));
    const outcome = await submitIssue("http://api.test", reviewer.token, {
      description: "x", pageUrl: "https://staging.acme.com/", context: { viewport: { width: 1, height: 1 } }, clientMutationId: "m",
    });
    expect(outcome).toEqual({ status: "conflict", message: "x", code: "REVIEW_PAUSED" });
  });
});

describe("sign-out call", () => {
  it("never throws when Pinforth can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(signOutSession("http://api.test", reviewer.token)).resolves.toBeUndefined();
  });
});
