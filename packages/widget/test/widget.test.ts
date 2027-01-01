import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizePickTarget } from "../src/capture";
import { mountWidget, type WidgetController } from "../src/widget";
import { SCREENSHOT_NOTICES, type ScreenshotRenderer } from "../src/screenshot-loader";
import type { WidgetSession } from "../src/session";

const session: WidgetSession = {
  token: "pf_ws_7e930182417df8a95628103759247190",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  projectName: "Portal",
  environment: { name: "Staging", url: "https://staging.acme.com" },
  roundName: "Sprint 14",
  reviewer: { name: "Alice", email: null },
};

let widget: WidgetController | null = null;

afterEach(() => {
  widget?.destroy();
  widget = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const shadow = () => document.querySelector("[data-pinforth-widget]")!.shadowRoot!;
const button = (label: string) =>
  [...shadow().querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function respond(...responses: Array<() => Response | Promise<Response>>) {
  const bodies: unknown[] = [];
  let index = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return responses[Math.min(index++, responses.length - 1)]();
    }),
  );
  return bodies;
}

const created = (number: number, status = 201) => () =>
  new Response(JSON.stringify({ success: true, data: { issue: { number } } }), { status });

function fillTitle(value: string) {
  const title = shadow().querySelector<HTMLInputElement>("input[name='title']")!;
  title.value = value;
  title.dispatchEvent(new Event("input"));
}

describe("widget", () => {
  it("shows only the launcher until opened, then the reviewer's round", () => {
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "collapsed" } });
    expect(shadow().querySelector(".panel")).toBeNull();

    button("Feedback").click();
    expect(shadow().querySelector(".panel")?.textContent).toContain("Sprint 14 · reviewing as Alice");
  });

  it("reports the whole page and confirms the issue number", async () => {
    const bodies = respond(created(15));
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });

    button("Report without selecting an element").click();
    button("Send").click();
    expect(shadow().querySelector(".err")?.textContent).toBe("Give the problem a short title.");
    expect(bodies).toHaveLength(0);

    fillTitle("  Checkout overlaps  ");
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();

    expect(shadow().querySelector(".panel")?.textContent).toContain("Sent as #15.");
    expect(bodies[0]).toMatchObject({ title: "Checkout overlaps", type: "BUG", priority: "MEDIUM" });
    expect((bodies[0] as { context: object }).context).not.toHaveProperty("element");
  });

  it("picks an element without triggering the website's own click", async () => {
    document.body.insertAdjacentHTML("beforeend", `<button id="buy">Add to cart</button>`);
    const buy = document.getElementById("buy")!;
    const siteClick = vi.fn();
    buy.addEventListener("click", siteClick);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(buy);

    const bodies = respond(created(16));
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });

    button("Report an issue").click();
    expect(shadow().querySelector(".banner")).not.toBeNull();
    buy.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));

    expect(siteClick).not.toHaveBeenCalled();
    expect(shadow().querySelector(".banner")).toBeNull();
    expect(shadow().querySelector(".picked")?.textContent).toContain("button");

    fillTitle("Button does nothing");
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();

    const context = (bodies[0] as { context: { selector: string; element: { tagName: string } } }).context;
    expect(document.querySelector(context.selector)).toBe(buy);
    expect(context.element.tagName).toBe("button");

    // Picking is over: the site works normally again.
    buy.click();
    expect(siteClick).toHaveBeenCalledTimes(1);
  });

  it("keeps a capture whose viewport changed while permission was granted, like a tab-sharing banner", async () => {
    document.body.insertAdjacentHTML("beforeend", `<button id="banner">Add to cart</button>`);
    const buy = document.getElementById("banner")!;
    vi.spyOn(document, "elementFromPoint").mockReturnValue(buy);

    const preview = document.createElement("canvas");
    preview.width = 4;
    preview.height = 4;
    // Like Edge: granting the current-tab capture shows a tab-sharing banner
    // that shrinks the page viewport and changes the reported pixel ratio
    // while the renderer holds the granted stream. The element never moves.
    const renderer: ScreenshotRenderer = async () => {
      vi.stubGlobal("innerHeight", 600);
      vi.stubGlobal("devicePixelRatio", 2);
      return {
        blob: new Blob([new Uint8Array(64)], { type: "image/png" }),
        preview, warnings: [], partial: false,
      };
    };
    widget = mountWidget({
      apiBase: "http://api.test", session, view: { kind: "home" },
      loadScreenshot: () => Promise.resolve(renderer),
    });

    button("Report an issue").click();
    buy.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    await flush();

    button("Capture selected area").click();
    await flush();
    await flush();

    expect(shadow().querySelector(".image-preview canvas")).toBe(preview);
    expect(shadow().querySelector(".panel")?.textContent).not.toContain("The page changed after you picked this element");
    expect(shadow().querySelector(".picked")?.textContent).toContain("button");
  });

  /** Picks the element, runs `change`, then sends. Resolves to the report. */
  async function reportAfter(element: Element, change: () => void, loadScreenshot?: () => Promise<ScreenshotRenderer>) {
    vi.spyOn(document, "elementFromPoint").mockReturnValue(element);
    const bodies = respond(created(16));
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" }, loadScreenshot });
    button("Report an issue").click();
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    await flush();
    change();
    fillTitle("Broken");
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    return bodies[0] as { pageUrl: string; context: { selector?: string; element?: { tagName: string } } };
  }

  it("still sends what was picked when the page changes before Send", async () => {
    const changes: Array<(buy: Element) => void> = [
      () => document.body.prepend(document.createElement("aside")), // A cookie banner or toast.
      (buy) => buy.replaceWith(buy.cloneNode(true)), // A re-render.
      (buy) => buy.remove(),
      () => window.history.replaceState(null, "", "/another-route?tab=2#top"),
    ];
    for (const change of changes) {
      window.history.replaceState(null, "", "/checkout");
      document.body.innerHTML = "<main><button>Buy</button></main>";
      const buy = document.querySelector("button")!;
      const report = await reportAfter(buy, () => change(buy), async () => vi.fn<ScreenshotRenderer>());
      expect(report.context).toMatchObject({ selector: ":root > :nth-child(2) > :nth-child(1) > :nth-child(1)", element: { tagName: "button" } });
      expect(report.pageUrl).toMatch(/\/checkout$/);
      expect(shadow().textContent).toContain("Sent as #16.");
      widget!.destroy();
    }
  });

  it("picks form fields and messages, without offering a screenshot of them", async () => {
    const loadScreenshot = vi.fn(async () => vi.fn<ScreenshotRenderer>());
    for (const selector of ["label", "input", ".error", "button", "p"]) {
      // Some sites wrap the whole page in one form.
      document.body.innerHTML = '<form><p>Welcome</p><label>Email</label><input value="secret"><span class="error">Required</span><button type="submit">Pay</button></form>';
      const element = document.querySelector(selector)!;
      const report = await reportAfter(element, () => {
        expect(shadow().textContent).toContain(SCREENSHOT_NOTICES.protected);
        expect(button("Capture selected area")).toBeUndefined();
      }, loadScreenshot);
      expect(document.querySelector(report.context.selector!)).toBe(element);
      expect(JSON.stringify(report)).not.toContain("secret");
      widget!.destroy();
    }
    expect(loadScreenshot).not.toHaveBeenCalled();
  });

  it("keeps the pick, but not the screenshot offer, once the picked element is gone", async () => {
    document.body.innerHTML = "<button>Buy</button>";
    const buy = document.querySelector("button")!;
    const renderer = vi.fn<ScreenshotRenderer>();
    const report = await reportAfter(buy, () => {
      buy.remove();
      button("Capture selected area").click();
      expect(shadow().textContent).toContain(SCREENSHOT_NOTICES.gone);
      expect(button("Capture selected area")).toBeUndefined();
      expect(shadow().querySelector(".picked")?.textContent).toContain("button");
    }, async () => renderer);
    expect(renderer).not.toHaveBeenCalled();
    expect(report.context.element?.tagName).toBe("button");
  });

  it("keeps the pick and offers another try when the element moves during capture", async () => {
    document.body.innerHTML = "<button>Buy</button>";
    const buy = document.querySelector("button")!;
    const bounds = vi.spyOn(buy, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 50, 20));
    const renderer: ScreenshotRenderer = async () => {
      bounds.mockReturnValue(new DOMRect(0, 300, 50, 20));
      return { blob: new Blob([new Uint8Array(64)], { type: "image/png" }), preview: document.createElement("canvas") };
    };
    vi.spyOn(document, "elementFromPoint").mockReturnValue(buy);
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" }, loadScreenshot: async () => renderer });
    button("Report an issue").click();
    buy.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flush();
    button("Capture selected area").click();
    await flush();
    expect(shadow().textContent).toContain(SCREENSHOT_NOTICES.changed);
    expect(shadow().querySelector(".image-preview")).toBeNull();
    expect(shadow().querySelector(".picked")?.textContent).toContain("button");
    expect(button("Capture selected area")).toBeDefined();
  });

  it("keeps private elements out of selection and offers whole-page reporting", () => {
    document.body.innerHTML = '<section data-pinforth-private><button>Private data</button></section>';
    const privateButton = document.querySelector("button")!;
    vi.spyOn(document, "elementFromPoint").mockReturnValue(privateButton);
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });

    button("Report an issue").click();
    privateButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(shadow().querySelector(".banner")?.textContent).toContain("Choose another element");
    button("Whole page").click();
    expect(shadow().querySelector("form")).not.toBeNull();
    expect(shadow().querySelector(".picked")?.textContent).toContain("no element selected");
  });

  it("normalizes decorative descendants inside controls while keeping standalone graphics selectable", () => {
    document.body.innerHTML = [
      '<button id="cta"><svg id="icon"><path id="icon-path"></path></svg><span id="label">Buy</span></button>',
      '<a id="docs" href="#"><span id="link-text">Docs</span></a>',
      '<img id="photo" alt="">',
      '<svg id="graphic"><circle id="dot"></circle></svg>',
      '<form><button id="form-button"><svg><path id="form-path"></path></svg></button></form>',
    ].join("");
    const button = document.getElementById("cta")!;
    expect(normalizePickTarget(document.getElementById("icon-path")!)).toBe(button);
    expect(normalizePickTarget(document.getElementById("icon")!)).toBe(button);
    expect(normalizePickTarget(document.getElementById("label")!)).toBe(button);
    expect(normalizePickTarget(button)).toBe(button);
    expect(normalizePickTarget(document.getElementById("link-text")!)).toBe(document.getElementById("docs"));
    expect(normalizePickTarget(document.getElementById("photo")!)).toBe(document.getElementById("photo"));
    expect(normalizePickTarget(document.getElementById("dot")!)).toBe(document.getElementById("graphic"));
    expect(normalizePickTarget(document.getElementById("form-path")!)).toBe(document.getElementById("form-button"));
  });

  it("cancels picking with Escape", () => {
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });
    button("Report an issue").click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(shadow().querySelector(".banner")).toBeNull();
    expect(button("Report an issue")).toBeDefined();
  });

  it("retries an unknown outcome with the same id, and a changed report with a new one", async () => {
    const bodies = respond(
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => Promise.reject(new TypeError("Failed to fetch")),
      created(17, 200),
    );
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });
    button("Report without selecting an element").click();
    fillTitle("First");
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();

    expect(shadow().querySelector(".alert")).not.toBeNull();
    button("Feedback").click();
    window.history.replaceState(null, "", "/different-route");
    button("Feedback").click();
    expect(shadow().querySelector<HTMLInputElement>("input[name=title]")?.value).toBe("First");
    button("Try again").click();
    await flush();
    expect(bodies[1]).toEqual(bodies[0]);

    fillTitle("First, edited");
    button("Try again").click();
    await flush();

    const ids = bodies.map((body) => (body as { clientMutationId: string }).clientMutationId);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(shadow().querySelector(".panel")?.textContent).toContain("Sent as #17.");
  });

  it("ends the review when the session is no longer accepted", async () => {
    window.sessionStorage.setItem("pinforth:widget-session", JSON.stringify(session));
    respond(() => new Response(JSON.stringify({ success: false, message: "Session has expired" }), { status: 401 }));
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });

    button("Report without selecting an element").click();
    fillTitle("Late report");
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();

    expect(shadow().querySelector(".panel")?.textContent).toContain("Your review session has ended");
    expect(shadow().querySelector(".launcher")).toBeNull();
    expect(window.sessionStorage.getItem("pinforth:widget-session")).toBeNull();
  });
});
