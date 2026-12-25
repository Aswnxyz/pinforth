import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECK_INTERVAL_MS, checkReviewerSession } from "../src/session-check";
import type { WidgetSession } from "../src/session";

/** The page-load check of an invited client's device session (client-experience-v1 FE-3). */

const reviewer: WidgetSession = {
  kind: "REVIEWER",
  token: "pf_rs_device",
  expiresAt: "2027-01-24T09:00:00.000Z",
  projectName: "Portal",
  environment: { name: "Staging", url: "http://localhost:3000" },
  roundName: null,
  reviewer: { name: "Priya", email: "priya@example.com" },
};
const START = Date.parse("2026-12-25T09:00:00.000Z");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("reviewer session check", () => {
  it("asks once with the device token, then waits 15 minutes", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const ended = vi.fn();

    await checkReviewerSession("http://api.test", reviewer, ended, START);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/api/v1/widget/reports?limit=1");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer pf_rs_device");
    expect(init.credentials).toBe("omit");

    await checkReviewerSession("http://api.test", reviewer, ended, START + CHECK_INTERVAL_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await checkReviewerSession("http://api.test", reviewer, ended, START + CHECK_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(ended).not.toHaveBeenCalled();
  });

  it("forgets a session the API has ended and hides the widget", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    localStorage.setItem("pinforth:reviewer-session", JSON.stringify(reviewer));
    const ended = vi.fn();
    await checkReviewerSession("http://api.test", reviewer, ended, START);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("pinforth:reviewer-session")).toBeNull();
  });

  it("keeps the session on any other answer or when offline", async () => {
    const ended = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    await checkReviewerSession("http://api.test", reviewer, ended, START);
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await checkReviewerSession("http://api.test", reviewer, ended, START);
    expect(ended).not.toHaveBeenCalled();
  });

  it("leaves one-off guest sessions alone", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await checkReviewerSession("http://api.test", { ...reviewer, kind: "GUEST", token: "pf_ws_tab", roundName: "R" }, vi.fn(), START);
    expect(fetch).not.toHaveBeenCalled();
  });
});
