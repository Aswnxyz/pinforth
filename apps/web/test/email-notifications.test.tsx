/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmailNotifications } from "@/components/account/email-notifications";
import { getNotificationSettings, updateNotificationSetting } from "@/lib/account/notification-settings-api";

/** Pins the settings half of docs/contracts/notifications-v1.md §6. */

const USER = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const allOn = { APPROVAL_DECIDED: true, GUEST_FEEDBACK: true, GUEST_REPLY: true };

type Call = { url: string; init: RequestInit };

function stubFetch(...answers: Array<() => Response>) {
  const calls: Call[] = [];
  let index = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answers[Math.min(index++, answers.length - 1)]();
  }));
  return calls;
}
const json = (body: unknown, status = 200) => () =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settings = (value: Record<string, unknown>) => json({ success: true, data: { settings: value } });

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const switchFor = (kind: string) => document.getElementById(`email-notifications-${kind}`) as HTMLInputElement;

async function render(onLogin = vi.fn()) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(createElement(EmailNotifications, { userId: USER, onLogin })));
  await flush();
  return onLogin;
}

describe("settings client", () => {
  it("reads every kind and refuses a partial answer", async () => {
    stubFetch(settings(allOn));
    expect(await getNotificationSettings()).toEqual({ status: "success", settings: allOn });

    stubFetch(settings({ APPROVAL_DECIDED: true }));
    expect((await getNotificationSettings()).status).toBe("failed");
  });

  it("changes one kind, bound to the signed-in person", async () => {
    const calls = stubFetch(settings({ ...allOn, GUEST_FEEDBACK: false }));
    expect(await updateNotificationSetting("GUEST_FEEDBACK", false, USER)).toMatchObject({ status: "success" });
    expect(calls[0].url).toContain("/api/v1/account/notification-settings");
    expect(calls[0].init.method).toBe("PATCH");
    expect(calls[0].init.body).toBe(JSON.stringify({ GUEST_FEEDBACK: false }));
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(USER);

    stubFetch(json({ success: false, code: "AUTH_ACTOR_MISMATCH", message: "Check" }, 409));
    expect((await updateNotificationSetting("GUEST_FEEDBACK", false, USER)).status).toBe("actor-changed");
  });
});

describe("email notifications section", () => {
  it("shows a switch per email and keeps a saved change", async () => {
    const calls = stubFetch(settings(allOn), settings({ ...allOn, GUEST_REPLY: false }));
    await render();
    expect(document.body.textContent).toContain("A client replies to an issue");
    expect(switchFor("GUEST_REPLY").checked).toBe(true);

    act(() => switchFor("GUEST_REPLY").click());
    await flush();
    expect(switchFor("GUEST_REPLY").checked).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("puts a switch back and says so when saving fails", async () => {
    stubFetch(settings(allOn), json({ success: false, code: "INTERNAL_ERROR", message: "Something went wrong." }, 500));
    await render();

    act(() => switchFor("APPROVAL_DECIDED").click());
    await flush();
    expect(switchFor("APPROVAL_DECIDED").checked).toBe(true);
    expect(document.body.textContent).toContain("Your change wasn’t saved.");
  });

  it("offers a retry when the settings can't be read", async () => {
    stubFetch(json({ success: false, code: "INTERNAL_ERROR", message: "Down." }, 500), settings(allOn));
    await render();
    expect(document.body.textContent).toContain("We couldn’t load your email settings.");

    const retry = [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
    act(() => retry.click());
    await flush();
    expect(switchFor("GUEST_FEEDBACK").checked).toBe(true);
  });
});
