import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exchangeHandoff, submitIssue, type WidgetIssueInput } from "../src/api";
import { buildSelector, captureContext, reportablePageUrl } from "../src/capture";
import { fragmentWithoutHandoff, readHandoffCode, scrubHandoff } from "../src/handoff";
import {
  clearSession,
  loadSession,
  saveSession,
  sessionMatchesOrigin,
  type WidgetSession,
} from "../src/session";

const CODE = "pf_hc_SLPz_bJ4aVAT7LorHzROy0zCfVWW6XHX";

const session: WidgetSession = {
  token: "pf_ws_7e930182417df8a95628103759247190",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  projectName: "Portal",
  environment: { name: "Staging", url: "https://staging.acme.com" },
  roundName: "Sprint 14",
  reviewer: { name: "Alice", email: null },
};

const jsonResponse = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(responder: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return responder();
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  clearSession();
});

describe("widget entry point", () => {
  it("makes no request and mounts no widget for an ordinary visitor", async () => {
    clearSession();
    window.history.replaceState(null, "", "/ordinary-visitor?private=1#site-fragment");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("__PINFORTH_API__", "https://api.test");
    vi.resetModules();

    try {
      await import("../src/index");
      expect(window.__pinforthWidget).toBe(true);
      expect(window.location.hash).toBe("#site-fragment");
      expect(document.querySelector("[data-pinforth-widget]")).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      delete window.__pinforthWidget;
      window.history.replaceState(null, "", "/");
    }
  });
});

describe("handoff", () => {
  it("reads only a well-formed code", () => {
    expect(readHandoffCode(`#pf_handoff=${CODE}`)).toBe(CODE);
    expect(readHandoffCode(`#tab=2&pf_handoff=${CODE}`)).toBe(CODE);
    expect(readHandoffCode("#pf_handoff=pf_gr_notACodeButAnInvite1234")).toBeNull();
    expect(readHandoffCode("#/checkout")).toBeNull();
    expect(readHandoffCode("")).toBeNull();
  });

  it("removes the code and keeps the rest of the fragment", () => {
    expect(fragmentWithoutHandoff(`#pf_handoff=${CODE}`)).toBe("");
    expect(fragmentWithoutHandoff(`#tab=2&pf_handoff=${CODE}`)).toBe("#tab=2");
    expect(fragmentWithoutHandoff("#/checkout")).toBe("#/checkout");
  });

  it("scrubs the address bar without leaving the page", () => {
    window.history.replaceState(null, "", `/checkout?step=2#pf_handoff=${CODE}`);
    scrubHandoff();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/checkout?step=2");
  });
});

describe("session storage", () => {
  it("round-trips a session and drops an expired one", () => {
    saveSession(session);
    expect(loadSession()).toEqual(session);

    saveSession({ ...session, expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(loadSession()).toBeNull();
    expect(window.sessionStorage.getItem("pinforth:widget-session")).toBeNull();
  });

  it("ignores tampered storage", () => {
    window.sessionStorage.setItem("pinforth:widget-session", "{not json");
    expect(loadSession()).toBeNull();
    window.sessionStorage.setItem("pinforth:widget-session", JSON.stringify({ ...session, token: "x" }));
    expect(loadSession()).toBeNull();
  });

  it("only belongs to its environment's origin", () => {
    expect(sessionMatchesOrigin(session, "https://staging.acme.com")).toBe(true);
    expect(sessionMatchesOrigin(session, "https://evil.example")).toBe(false);
  });
});

describe("widget API client", () => {
  it("exchanges a code without cookies and keeps what the panel shows", async () => {
    const calls = stubFetch(() =>
      jsonResponse(
        {
          success: true,
          data: {
            sessionToken: session.token,
            expiresAt: session.expiresAt,
            project: { id: "p", name: "Portal", slug: "portal" },
            environment: { id: "e", name: "Staging", slug: "staging", url: "https://staging.acme.com" },
            reviewRound: { id: "r", name: "Sprint 14" },
            reviewer: { name: "Alice", email: null },
          },
        },
        200,
      ),
    );

    expect(await exchangeHandoff("http://api.test", CODE)).toEqual({ status: "success", session });
    expect(calls[0].url).toBe("http://api.test/api/v1/widget/sessions/exchange");
    expect(calls[0].init.credentials).toBe("omit");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ handoffCode: CODE });
  });

  it("maps a used code, a closed round and a blocked origin", async () => {
    stubFetch(() => jsonResponse({ success: false, message: "Invalid or already used handoff code" }, 401));
    expect((await exchangeHandoff("http://api.test", CODE)).status).toBe("denied");

    stubFetch(() => jsonResponse({ success: false, message: "Review round is not active" }, 403));
    expect((await exchangeHandoff("http://api.test", CODE)).status).toBe("closed");

    // A wrong origin: the API strips the CORS header, so fetch just fails.
    stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    expect((await exchangeHandoff("http://api.test", CODE)).status).toBe("unavailable");
  });

  const input: WidgetIssueInput = {
    title: "Overlap",
    type: "BUG",
    priority: "HIGH",
    pageUrl: "https://staging.acme.com/checkout",
    context: { viewport: { width: 390, height: 844 } },
    clientMutationId: "8b2f9a7e-6f0c-4d5e-9a1b-2c3d4e5f6a7b",
  };

  it("submits with the bearer token and tells a new report from a repeat", async () => {
    const calls = stubFetch(() => jsonResponse({ success: true, data: { issue: { number: 15 } } }, 201));
    expect(await submitIssue("http://api.test", session.token, input)).toEqual({ status: "created", number: 15 });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${session.token}`);
    expect(calls[0].init.credentials).toBe("omit");

    stubFetch(() => jsonResponse({ success: true, data: { issue: { number: 15 } } }, 200));
    expect(await submitIssue("http://api.test", session.token, input)).toEqual({ status: "duplicate", number: 15 });
  });

  it("maps every failure the screen handles differently", async () => {
    const cases: Array<[number, string]> = [
      [401, "ended"],
      [403, "closed"],
      [409, "conflict"],
      [429, "rate-limited"],
      [400, "rejected"],
      [413, "rejected"],
      [500, "unavailable"],
    ];
    for (const [status, expected] of cases) {
      stubFetch(() => jsonResponse({ success: false, message: "x" }, status));
      expect((await submitIssue("http://api.test", session.token, input)).status).toBe(expected);
    }
  });

  it("maps validation errors to fields", async () => {
    stubFetch(() =>
      jsonResponse(
        { success: false, message: "Request validation failed", details: [{ path: "title", message: "Title is required" }] },
        400,
      ),
    );
    expect(await submitIssue("http://api.test", session.token, input)).toEqual({
      status: "rejected",
      message: "Request validation failed",
      code: null,
      fields: { title: "Title is required" },
    });
  });
});

describe("capture", () => {
  it("captures a structural locator with no text or attributes from the element, ancestors, or descendants", () => {
    document.body.innerHTML = '<main id="private-id" aria-label="private-label"><button name="secret" class="private-class">Rendered secret<span data-pinforth-private>Private child</span></button></main>';
    const button = document.querySelector("button")!;
    const context = captureContext(button);
    expect(document.querySelector(buildSelector(button)!)).toBe(button);
    expect(context.element).toEqual({ tagName: "button", boundingBox: expect.any(Object) });
    expect(JSON.stringify(context)).not.toMatch(/private|secret/i);
    expect(context.viewport.width).toBeGreaterThan(0);
  });

  it("excludes regions the website marked private while allowing a page report", () => {
    document.body.innerHTML = '<div data-pinforth-private><span>Private</span><form><input></form></div>';
    for (const element of document.querySelectorAll("div, span, input")) {
      expect(buildSelector(element)).toBeUndefined();
      expect(captureContext(element).element).toBeUndefined();
    }
    expect(captureContext(null).element).toBeUndefined();
  });

  it("locates form fields without their labels, values or choices", () => {
    document.body.innerHTML = '<form name="secret-form"><label>Secret label</label><input name="secret" value="secret"><textarea>Secret draft</textarea><button type="submit">Secret</button></form><div contenteditable><span>Secret</span></div><select><option>Secret choice</option></select>';
    for (const element of document.querySelectorAll("form, label, input, textarea, button, span, select")) {
      const context = captureContext(element);
      expect(document.querySelector(context.selector!)).toBe(element);
      expect(context.element?.tagName).toBe(element.localName);
      expect(JSON.stringify(context)).not.toMatch(/secret/i);
    }
  });

  it("keeps the tag and position of an element nested too deeply for a locator", () => {
    let parent: Element = document.body;
    parent.replaceChildren();
    for (let depth = 0; depth < 80; depth++) parent = parent.appendChild(document.createElement("div"));
    const button = parent.appendChild(document.createElement("button"));
    const context = captureContext(button);
    expect(context).not.toHaveProperty("selector");
    expect(context.element).toEqual({ tagName: "button", boundingBox: expect.any(Object) });
  });

  it("strips query, fragment and userinfo, and allows sites to exclude the path", () => {
    expect(reportablePageUrl("https://user:pass@staging.acme.com/reset?step=2#secret")).toBe("https://staging.acme.com/reset");
    expect(reportablePageUrl("https://staging.acme.com/" + "a".repeat(3000))).toBe("https://staging.acme.com/");
    document.body.setAttribute("data-pinforth-private", "");
    try {
      expect(reportablePageUrl("https://staging.acme.com/private")).toBe("https://staging.acme.com/");
    } finally {
      document.body.removeAttribute("data-pinforth-private");
    }
  });
});
