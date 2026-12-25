/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewerInvite } from "@/app/review/reviewer-invite";
import { AddClientForm } from "@/components/clients/add-client-form";
import { ClientRow } from "@/components/clients/client-row";
import type { Environment } from "@/lib/projects/api";
import type { ReviewRound } from "@/lib/review-rounds/api";
import { inviteReviewer, isSafeSiteUrl, openReviewerSite, readReviewerInvite, type ReviewerSummary } from "@/lib/reviewers/api";
import {
  defaultOpenEnvironmentIds,
  reviewerStatusLine,
  widgetNeedsAttention,
  widgetState,
  widgetStatusLine,
} from "@/lib/reviewers/reviewer-values";

/** Pins docs/contracts/client-experience-v1.md §3.6 FE-1 and FE-2 (web). */

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ME = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const STAGING = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";
const PREVIEW = "1e2d3c4b-5a69-4788-9a0b-1c2d3e4f5a6b";
const REVIEWER = "3b0f4c52-8d0e-4a8c-9a37-0f7c7f2d6b11";
const ROUND = "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f";
const INVITE = `pf_rl_${"a".repeat(32)}`;
const NOW = Date.parse("2026-12-25T10:00:00.000Z");
const AT = "2026-12-25T09:00:00.000Z";

type Route = [method: string, path: RegExp, answer: (body: unknown) => [number, unknown]];
let calls: Array<{ method: string; url: string; body: unknown; headers: Headers }> = [];
function serve(...routes: Route[]) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: String(url), body, headers: new Headers(init.headers) });
    const route = routes.find(([m, path]) => m === method && path.test(String(url)));
    if (!route) throw new Error(`Unexpected ${method} ${url}`);
    const [status, data] = route[2](body);
    return new Response(JSON.stringify(status < 300 ? { success: true, data } : data), { status, headers: { "Content-Type": "application/json" } });
  }));
}

let root: Root | null = null;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function render(element: React.ReactElement) {
  await act(() => root?.render(element));
  await flush();
}
const button = (label: string) => {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim().startsWith(label));
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
};
const click = async (label: string) => { await act(() => button(label).click()); await flush(); };
async function type(name: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const text = () => container.textContent ?? "";

const environment = (over: Partial<Environment> = {}): Environment => ({
  id: STAGING, name: "Staging", slug: "staging", url: "https://staging.example.com", createdAt: AT, updatedAt: AT, ...over,
});
const round = (environmentId: string, status: ReviewRound["status"] = "ACTIVE"): ReviewRound => ({
  id: ROUND, name: "Staging review", description: null, status, activeLinksCount: 0, issuesCount: 0, createdAt: AT,
  environment: { id: environmentId, name: "Staging", url: "https://staging.example.com" },
});
const reviewer = (over: Partial<ReviewerSummary> = {}): ReviewerSummary => ({
  id: REVIEWER, email: "priya@example.com", name: "Priya", status: "ACTIVE", invitedAt: AT, lastSeenAt: AT,
  activeDevices: 2, emailUpdates: true, ...over,
});
const inviteResult = (over: Record<string, unknown> = {}) => ({
  reviewer: reviewer({ status: "INVITED", activeDevices: 0, lastSeenAt: null }),
  inviteUrl: `https://app.example.com/review#invite=${INVITE}`,
  emailStatus: "SENT",
  openedRounds: [],
  ...over,
});

describe("reviewer values", () => {
  it("tells an unknown widget status from a missing, stale or active one", () => {
    expect(widgetState(undefined, NOW)).toBe("unknown");
    expect(widgetStatusLine(undefined, NOW)).toBeNull();
    expect(widgetState(null, NOW)).toBe("missing");
    expect(widgetStatusLine(null, NOW)).toBe("Widget not detected yet");
    expect(widgetState({ lastSeenAt: "2026-12-10T10:00:00.000Z", version: "1.0.0" }, NOW)).toBe("stale");
    expect(widgetState({ lastSeenAt: AT, version: "1.0.0" }, NOW)).toBe("active");
    expect(widgetNeedsAttention(undefined, NOW)).toBe(false);
    expect(widgetNeedsAttention(null, NOW)).toBe(true);
  });

  it("pre-selects environments with an open review, or the first website when none is open", () => {
    const environments = [environment(), environment({ id: PREVIEW, name: "Preview", url: "https://preview.example.com" })];
    expect(defaultOpenEnvironmentIds(environments, [round(PREVIEW)])).toEqual([PREVIEW]);
    expect(defaultOpenEnvironmentIds(environments, [round(PREVIEW, "CLOSED")])).toEqual([STAGING]);
    expect(defaultOpenEnvironmentIds([environment({ url: "" })], [])).toEqual([]);
  });

  it("describes each client's status", () => {
    expect(reviewerStatusLine(reviewer({ status: "INVITED", activeDevices: 0 }))).toContain("hasn’t opened the site yet");
    expect(reviewerStatusLine(reviewer({ activeDevices: 1 }))).toContain("Signed in on 1 device");
    expect(reviewerStatusLine(reviewer({ status: "REMOVED" }))).toBe("Removed");
  });
});

describe("reviewer API", () => {
  it("reads only a well-formed invite token from the fragment", () => {
    expect(readReviewerInvite(`#invite=${INVITE}`)).toBe(INVITE);
    expect(readReviewerInvite("#invite=pf_rl_short")).toBeNull();
    expect(readReviewerInvite(`#token=${INVITE}`)).toBeNull();
  });

  it("follows only a web address carrying a reviewer handoff", () => {
    expect(isSafeSiteUrl("https://staging.example.com/#pf_handoff=pf_rh_abc")).toBe(true);
    expect(isSafeSiteUrl("javascript:alert(1)#pf_handoff=pf_rh_abc")).toBe(false);
    expect(isSafeSiteUrl("https://staging.example.com/#pf_handoff=pf_hc_abc")).toBe(false);
  });

  it("refuses a handoff response that would leave the website", async () => {
    serve(["POST", /\/guest\/reviewers\/handoff$/, () => [200, { siteUrl: "https://evil.example.com/", expiresAt: AT }]]);
    expect((await openReviewerSite(INVITE, STAGING)).status).toBe("unavailable");
  });

  it("invites with the expected actor and the environments to open", async () => {
    serve(["POST", /\/projects\/site\/reviewers$/, () => [201, inviteResult()]]);
    const outcome = await inviteReviewer(ORG, "site", { email: "priya@example.com", name: "Priya", openEnvironmentIds: [STAGING] }, ME);
    expect(outcome.status).toBe("success");
    expect(calls[0].headers.get("X-Pinforth-Expected-Actor")).toBe(ME);
    expect(calls[0].body).toEqual({ email: "priya@example.com", name: "Priya", openEnvironmentIds: [STAGING] });
  });
});

describe("add client form", () => {
  const props = (over: Partial<React.ComponentProps<typeof AddClientForm>> = {}) => ({
    orgId: ORG, projectSlug: "site", environments: [environment({ widget: null })], defaultSelected: [STAGING],
    expectedActorId: ME, installHref: "/w/acme/projects/site#widget-install", onInvited: vi.fn(), onUncertain: vi.fn(),
    onCancel: vi.fn(), onGone: vi.fn(), onLogin: vi.fn(), ...over,
  });

  it("asks before inviting to a site where the widget hasn't been seen, then invites", async () => {
    serve(["POST", /\/reviewers$/, () => [201, inviteResult()]]);
    const onInvited = vi.fn();
    await render(<AddClientForm {...props({ onInvited })} />);
    await type("email", "priya@example.com");
    await click("Send invite");
    expect(calls).toHaveLength(0);
    expect(text()).toContain("The widget hasn’t been detected on Staging");
    await click("Invite anyway");
    expect(calls).toHaveLength(1);
    expect(onInvited).toHaveBeenCalledTimes(1);
  });

  it("says when the email is already a client", async () => {
    serve(["POST", /\/reviewers$/, () => [409, { success: false, code: "REVIEWER_EXISTS", message: "Exists" }]]);
    await render(<AddClientForm {...props({ environments: [environment({ widget: { lastSeenAt: new Date().toISOString(), version: "1" } })] })} />);
    await type("email", "priya@example.com");
    await click("Send invite");
    expect(text()).toContain("This email is already a client on this project.");
  });

  it("needs a valid email and at least one website", async () => {
    serve();
    await render(<AddClientForm {...props({ defaultSelected: [] })} />);
    await click("Send invite");
    expect(text()).toContain("Enter a valid email address.");
    await type("email", "priya@example.com");
    await click("Send invite");
    expect(text()).toContain("Choose at least one website");
    expect(calls).toHaveLength(0);
  });
});

describe("client row", () => {
  const props = (over: Partial<React.ComponentProps<typeof ClientRow>> = {}) => ({
    orgId: ORG, projectSlug: "site", reviewer: reviewer(), canManage: true, expectedActorId: ME, onResent: vi.fn(),
    onChanged: vi.fn(), onRemoved: vi.fn(), onUncertain: vi.fn(), onGone: vi.fn(), onLogin: vi.fn(), ...over,
  });

  it("confirms before resending, then hands back the new link", async () => {
    serve(["POST", /\/reviewers\/[^/]+\/invite$/, () => [200, inviteResult()]]);
    const onResent = vi.fn();
    await render(<ul><ClientRow {...props({ onResent })} /></ul>);
    await click("Resend invite");
    expect(calls).toHaveLength(0);
    await click("Send new invite");
    expect(onResent).toHaveBeenCalledTimes(1);
  });

  it("treats a removal already done as removed", async () => {
    serve(["DELETE", /\/reviewers\/[^/]+$/, () => [404, { success: false, message: "Not found" }]]);
    const onRemoved = vi.fn();
    await render(<ul><ClientRow {...props({ onRemoved })} /></ul>);
    await click("Remove");
    await click("Remove client");
    expect(onRemoved).toHaveBeenCalledWith(REVIEWER);
  });

  it("shows members the status without the actions", async () => {
    serve();
    await render(<ul><ClientRow {...props({ canManage: false })} /></ul>);
    expect(text()).toContain("Signed in on 2 devices");
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("invite landing", () => {
  const landing = (environments: Array<{ id: string; name: string; url: string }>) => ({
    reviewer: { name: "Priya" }, project: { name: "Acme site" }, environments, target: null,
  });

  it("opens the only website straight away", async () => {
    const replace = vi.fn();
    vi.stubGlobal("location", { ...window.location, replace });
    serve(
      ["POST", /\/guest\/reviewers\/open$/, () => [200, landing([{ id: STAGING, name: "Staging", url: "https://staging.example.com" }])]],
      ["POST", /\/guest\/reviewers\/handoff$/, () => [200, { siteUrl: "https://staging.example.com/#pf_handoff=pf_rh_abc", expiresAt: AT }]],
    );
    await render(<ReviewerInvite token={INVITE} />);
    await flush();
    expect(replace).toHaveBeenCalledWith("https://staging.example.com/#pf_handoff=pf_rh_abc");
    expect(calls[1].body).toEqual({ token: INVITE, environmentId: STAGING });
  });

  it("asks which website to open when there are several", async () => {
    serve(["POST", /\/guest\/reviewers\/open$/, () => [200, landing([
      { id: STAGING, name: "Staging", url: "https://staging.example.com" },
      { id: PREVIEW, name: "Preview", url: "https://preview.example.com" },
    ])]]);
    await render(<ReviewerInvite token={INVITE} />);
    expect(button("Open Staging")).toBeTruthy();
    expect(button("Open Preview")).toBeTruthy();
    expect(text()).toContain("Hi Priya.");
  });

  it("offers a fresh link for a link that no longer works, without saying whether the email is invited", async () => {
    serve(
      ["POST", /\/guest\/reviewers\/open$/, () => [401, { success: false, message: "Invalid link" }]],
      ["POST", /\/guest\/reviewers\/link-request$/, () => [202, { sent: true }]],
    );
    await render(<ReviewerInvite token={INVITE} />);
    expect(text()).toContain("This invite link no longer works");
    await type("email", "priya@example.com");
    await click("Email me a new link");
    expect(calls.at(-1)?.body).toEqual({ email: "priya@example.com" });
    expect(text()).toContain("If priya@example.com has been invited, a new link is on its way.");
  });
});
