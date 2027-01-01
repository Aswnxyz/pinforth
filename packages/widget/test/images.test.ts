import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseImage, uploadImage } from "../src/api";
import { checkImage, namePasted } from "../src/ui/images";
import { SCREENSHOT_NOTICES, type ScreenshotRenderer } from "../src/screenshot-loader";
import type { WidgetSession } from "../src/session";
import { mountWidget, type WidgetController } from "../src/widget";

/** Guest screenshots: docs/contracts/attachments-v1.md, widget uploads. */

const session: WidgetSession = {
  token: "pf_ws_7e930182417df8a95628103759247190",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  projectName: "Portal",
  environment: { name: "Staging", url: "https://staging.acme.com" },
  roundName: "Sprint 14",
  reviewer: { name: "Alice", email: null },
};
const IMAGE_ID = "6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aaaa";

const png = (name = "shot.png", size = 4) => new File([new Uint8Array(size)], name, { type: "image/png" });
const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const uploaded = (id = IMAGE_ID) => json({ success: true, data: { attachment: { id } } }, 201);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let widget: WidgetController | null = null;

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  widget?.destroy();
  widget = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  window.sessionStorage.removeItem("pinforth:offer-screenshot");
});

describe("checking images", () => {
  it("accepts JPEG, PNG and WebP up to 10 MB", () => {
    expect(checkImage({ name: "a.PNG", size: 10 * 1024 * 1024 })).toBeNull();
    expect(checkImage({ name: "a.jpeg", size: 1 })).toBeNull();
    expect(checkImage({ name: "a.gif", size: 1 })).toMatch(/Only JPEG, PNG or WebP/);
    expect(checkImage({ name: "a.pdf", size: 1 })).toMatch(/Only JPEG, PNG or WebP/);
    expect(checkImage({ name: "a.png", size: 10 * 1024 * 1024 + 1 })).toMatch(/too large/);
  });

  it("names a pasted screenshot", () => {
    const pasted = namePasted(new File([new Uint8Array(1)], "image", { type: "image/png" }), new Date("2026-12-02T10:11:12Z"));
    expect(pasted.name).toBe("screenshot-2026-12-02-10-11-12.png");
  });
});

describe("uploading an image", () => {
  it("sends one file and its id as multipart, with the session and no cookies", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return uploaded();
    }));
    expect(await uploadImage("http://api.test", session.token, png(), "u-1")).toEqual({ status: "uploaded", id: IMAGE_ID });
    const { url, init } = calls[0];
    expect(url).toBe("http://api.test/api/v1/widget/uploads");
    expect(init.credentials).toBe("omit");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${session.token}`);
    expect(new Headers(init.headers).has("Content-Type")).toBe(false);
    const form = init.body as FormData;
    expect(form.get("clientUploadId")).toBe("u-1");
    expect((form.get("file") as File).name).toBe("shot.png");
  });

  it("tells a refusal from a resend-worthy answer", async () => {
    const answer = (response: Response | Error) =>
      vi.stubGlobal("fetch", vi.fn(async () => { if (response instanceof Error) throw response; return response; }));
    answer(json({ success: false, code: "INVALID_FILE", message: "x" }, 400));
    expect(await uploadImage("http://api.test", "t", png(), "u")).toMatchObject({ status: "rejected", message: expect.stringMatching(/isn’t a JPEG/) });
    answer(json({ success: false, code: "ATTACHMENT_LIMIT", message: "x" }, 409));
    expect(await uploadImage("http://api.test", "t", png(), "u")).toMatchObject({ status: "rejected", message: expect.stringMatching(/three images/) });
    answer(json({ success: false, message: "expired" }, 401));
    expect((await uploadImage("http://api.test", "t", png(), "u")).status).toBe("ended");
    answer(json({ success: false, code: "UPLOAD_BUSY", message: "busy" }, 503));
    expect((await uploadImage("http://api.test", "t", png(), "u")).status).toBe("unavailable");
    answer(json({ success: false, code: "UPLOAD_IN_PROGRESS", message: "wait" }, 409));
    expect((await uploadImage("http://api.test", "t", png(), "u")).status).toBe("unavailable");
    answer(new TypeError("Failed to fetch"));
    expect((await uploadImage("http://api.test", "t", png(), "u")).status).toBe("unavailable");
    answer(json({ success: true, data: {} }, 201));
    expect((await uploadImage("http://api.test", "t", png(), "u")).status).toBe("unavailable");
  });
});

describe("screenshots in the report form", () => {
  const shadow = () => document.querySelector("[data-pinforth-widget]")!.shadowRoot!;
  const button = (label: string) => [...shadow().querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const submit = () => shadow().querySelector<HTMLButtonElement>("button[type=submit]")!;

  function choose(...files: File[]) {
    const input = shadow().querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(input, "files", { value: files, configurable: true });
    input.dispatchEvent(new Event("change"));
  }

  function fillTitle(value: string) {
    const title = shadow().querySelector<HTMLInputElement>("input[name='title']")!;
    title.value = value;
    title.dispatchEvent(new Event("input"));
    return title;
  }

  /** Routes uploads and reports; uploads wait for `release` when given. */
  function api(upload: () => Promise<Response> | Response) {
    const reports: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/widget/uploads")) return upload();
      reports.push(JSON.parse(String(init.body)));
      return json({ success: true, data: { issue: { number: 21 } } }, 201);
    }));
    return reports;
  }

  function openForm() {
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });
    button("Report without selecting an element")!.click();
  }

  const screenshot = async (_element?: Element, _point?: { x: number; y: number }, _signal?: AbortSignal) =>
    ({ blob: png(), preview: document.createElement("canvas") });

  function select(loadScreenshot: () => Promise<ScreenshotRenderer>) {
    const target = hTestTarget();
    vi.spyOn(document, "elementFromPoint").mockReturnValue(target);
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" }, loadScreenshot });
    return () => target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 12, clientY: 15 }));
  }

  function hTestTarget() {
    const target = document.createElement("button");
    target.textContent = "Site element";
    document.body.append(target);
    return target;
  }

  async function capture() {
    const control = await vi.waitFor(() => {
      const found = button("Capture selected area");
      if (!found) throw new Error("Capture button not ready");
      return found;
    });
    control.click();
  }

  it("previews the screenshot locally, removes it and retakes it while preserving the draft", async () => {
    const requests = vi.fn();
    vi.stubGlobal("fetch", requests);
    const renderer = vi.fn(screenshot);
    const loader = vi.fn(async () => renderer);
    const pick = select(loader);
    expect(loader).not.toHaveBeenCalled();
    button("Report an issue")!.click();
    expect(loader).not.toHaveBeenCalled();
    pick();
    expect(loader).toHaveBeenCalledTimes(1);
    await capture();
    await vi.waitFor(() => expect(shadow().querySelector(".image-preview > canvas")).not.toBeNull());
    expect(renderer).toHaveBeenCalledWith(expect.any(Element), { x: 12, y: 15 }, expect.any(AbortSignal));
    expect(shadow().textContent).toContain("Captured from the visible page");
    fillTitle("Keep this draft");
    button("Retake")!.click();
    pick();
    await capture();
    await vi.waitFor(() => expect(renderer).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(shadow().querySelector(".image-preview > canvas")).not.toBeNull());
    expect(shadow().querySelector<HTMLInputElement>("input[name=title]")?.value).toBe("Keep this draft");
    const remove = [...shadow().querySelectorAll("button")].find((b) => b.textContent?.startsWith("Remove"))!;
    remove.click();
    expect(shadow().querySelector(".image-preview")).toBeNull();
    expect(button("Capture selected area")).toBeDefined();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(requests).not.toHaveBeenCalled();
  });

  it("lets a reviewer disable capture before picking, without affecting manual uploads", async () => {
    const reports = api(() => uploaded());
    const loader = vi.fn(async () => screenshot);
    const pick = select(loader);
    shadow().querySelector<HTMLInputElement>(".screenshot-pref input")!.click();
    button("Report an issue")!.click();
    pick();
    await flush();
    expect(button("Capture selected area")).toBeUndefined();
    fillTitle("Review without automatic capture");
    choose(png("manual.png"));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ attachmentIds: [IMAGE_ID] }));
    expect(loader).not.toHaveBeenCalled();
  });

  it("keeps whole-page reports capture-free with a screenshot loader installed", async () => {
    const reports = api(() => uploaded());
    const loader = vi.fn(async () => screenshot);
    select(loader);
    button("Report without selecting an element")!.click();
    fillTitle("Whole page");
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Whole page" }));
    expect(reports[0]).not.toHaveProperty("attachmentIds");
    expect(loader).not.toHaveBeenCalled();
  });

  it("ignores an unfinished capture when a reviewer closes the form", async () => {
    let release!: (result: { blob: File; preview: HTMLCanvasElement }) => void;
    const renderer = vi.fn(() => new Promise<{ blob: File; preview: HTMLCanvasElement }>((resolve) => { release = resolve; }));
    const pick = select(async () => renderer);
    button("Report an issue")!.click();
    pick();
    await capture();
    expect(renderer).toHaveBeenCalledOnce();
    button("Feedback")!.click();
    release({ blob: png(), preview: document.createElement("canvas") });
    await flush();
    button("Feedback")!.click();
    expect(submit().disabled).toBe(false);
    expect(shadow().querySelector(".image-preview")).toBeNull();
  });

  it("shows screenshot warnings and keeps the manual attachment fallback available", async () => {
    const reports = api(() => uploaded());
    const renderer = vi.fn(async () => ({
      blob: png(),
      preview: document.createElement("canvas"),
      warnings: [
        { code: "partial" as const, message: "Only the part of the selected element inside the visible page area is shown. Attach a manual screenshot if you need the full element." },
      ],
    }));
    const pick = select(async () => renderer);
    button("Report an issue")!.click();
    pick();
    await capture();
    await vi.waitFor(() => expect(shadow().querySelector(".screenshot-warnings")).not.toBeNull());
    const warnings = shadow().querySelector(".screenshot-warnings")?.textContent ?? "";
    expect(warnings).toContain("Only the part of the selected element");
    expect(warnings).toContain("manual screenshot");
    expect(shadow().querySelector(".image-preview > canvas")).not.toBeNull();
    expect(button("Add image")).toBeDefined();
    fillTitle("Partial screenshot");
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Partial screenshot", attachmentIds: [IMAGE_ID] }));
  });

  it("normalizes an icon inside a button to the button for the label, selector and screenshot", async () => {
    const reports = api(() => uploaded());
    const renderer = vi.fn(screenshot);
    const loader = vi.fn(async () => renderer);
    const target = document.createElement("button");
    target.innerHTML = '<svg viewBox="0 0 24 24"><path id="icon" d="M0 0h10v10H0z"></path></svg><span>Buy</span>';
    document.body.append(target);
    const icon = target.querySelector("path")!;
    vi.spyOn(document, "elementFromPoint").mockReturnValue(icon);
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" }, loadScreenshot: loader });
    button("Report an issue")!.click();
    icon.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    await capture();
    await vi.waitFor(() => expect(renderer).toHaveBeenCalled());
    expect(renderer.mock.calls[0][0]).toBe(target);
    expect(shadow().querySelector(".picked")?.textContent).toContain("button");
    await vi.waitFor(() => expect(shadow().querySelector(".image-preview > canvas")).not.toBeNull());
    fillTitle("Icon button");
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Icon button", attachmentIds: [IMAGE_ID] }));
    const context = (reports[0] as { context: { selector: string; element: { tagName: string } } }).context;
    expect(document.querySelector(context.selector)).toBe(target);
    expect(context.element.tagName).toBe("button");
  });

  it("submits the captured element's selector after an invisible sibling is inserted during capture", async () => {
    const reports = api(() => uploaded());
    const renderer = vi.fn(async (element: Element) => {
      const sibling = document.createElement("span");
      sibling.style.display = "none";
      element.before(sibling);
      return screenshot();
    });
    const pick = select(async () => renderer);
    button("Report an issue")!.click();
    pick();
    fillTitle("Keep my draft");
    await capture();

    await vi.waitFor(() => expect(shadow().querySelector(".image-preview > canvas")).not.toBeNull());
    expect(shadow().querySelector(".picked")?.textContent).toContain("button");
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Keep my draft", attachmentIds: [IMAGE_ID] }));
    const { context } = reports[0] as { context: { selector: string } };
    expect(document.querySelector(context.selector) === renderer.mock.calls[0][0]).toBe(true);
  });

  it("explains capture failures and sends the issue without an image", async () => {
    const reports = api(() => uploaded());
    const pick = select(async () => async () => { throw new Error("Blocked by CSP"); });
    button("Report an issue")!.click();
    pick();
    await capture();
    await vi.waitFor(() => expect(shadow().textContent).toContain("A screenshot couldn’t be created"));
    fillTitle("Report still works");
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Report still works" }));
    expect(reports[0]).not.toHaveProperty("attachmentIds");
  });

  it("explains when the capture module cannot load and keeps manual uploads available", async () => {
    const reports = api(() => uploaded());
    const loader = vi.fn(async () => { throw new Error("Blocked by CSP"); });
    const pick = select(loader);
    button("Report an issue")!.click();
    pick();
    await vi.waitFor(() => expect(shadow().textContent).toContain(SCREENSHOT_NOTICES.loadFailed));
    expect(loader).toHaveBeenCalledTimes(1);
    expect(button("Capture selected area")).toBeUndefined();
    fillTitle("Manual fallback");
    choose(png("manual.png"));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Manual fallback", attachmentIds: [IMAGE_ID] }));
  });

  it.each([false, true])("keeps reporting available after iframe capture refusal (manual image: %s)", async (attachManually) => {
    const reports = api(() => uploaded());
    const pick = select(async () => async () => { throw new Error(SCREENSHOT_NOTICES.embeddedFrame); });
    button("Report an issue")!.click();
    pick();
    fillTitle("Embedded checkout");
    await capture();
    await vi.waitFor(() => expect(shadow().textContent).toContain(SCREENSHOT_NOTICES.embeddedFrame));
    expect(shadow().querySelector(".image-preview")).toBeNull();
    if (attachManually) choose(png("manual.png"));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Embedded checkout" }));
    if (attachManually) expect(reports[0]).toHaveProperty("attachmentIds", [IMAGE_ID]);
    else expect(reports[0]).not.toHaveProperty("attachmentIds");
  });

  it("shows a blocked-permission notice without losing the draft or manual attachment option", async () => {
    const reports = api(() => uploaded());
    const pick = select(async () => async () => { throw new Error(SCREENSHOT_NOTICES.denied); });
    button("Report an issue")!.click();
    pick();
    await capture();
    await vi.waitFor(() => expect(shadow().textContent).toContain(SCREENSHOT_NOTICES.denied));
    expect(shadow().querySelector(".image-preview")).toBeNull();
    fillTitle("Permission denied");
    submit().click();
    await vi.waitFor(() => expect(reports[0]).toMatchObject({ title: "Permission denied" }));
    expect(reports[0]).not.toHaveProperty("attachmentIds");
  });

  it("uploads the automatic image only on submit and reuses both upload and issue IDs on retry", async () => {
    const uploads: FormData[] = [];
    const reports: unknown[] = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/widget/uploads")) {
        uploads.push(init.body as FormData);
        if (uploads.length === 1) throw new TypeError("Upload response lost");
        return uploaded();
      }
      reports.push(JSON.parse(String(init.body)));
      if (reports.length === 1) throw new TypeError("Report response lost");
      return json({ success: true, data: { issue: { number: 21 } } }, 200);
    });
    vi.stubGlobal("fetch", request);
    const pick = select(async () => screenshot);
    button("Report an issue")!.click();
    pick();
    await capture();
    await vi.waitFor(() => expect(shadow().querySelector(".image-preview")).not.toBeNull());
    expect(request).not.toHaveBeenCalled();
    fillTitle("Send with screenshot");
    submit().click();
    await vi.waitFor(() => expect(shadow().textContent).toContain("The screenshot couldn’t be uploaded"));
    submit().click();
    await vi.waitFor(() => expect(shadow().textContent).toContain("Try again"));
    expect(uploads).toHaveLength(2);
    expect(uploads[0].get("clientUploadId")).toBe(uploads[1].get("clientUploadId"));
    expect((uploads[1].get("file") as File).name).toBe("Selected-area screenshot.png");
    expect(reports[0]).toMatchObject({ attachmentIds: [IMAGE_ID] });
    submit().click();
    await vi.waitFor(() => expect(shadow().textContent).toContain("Sent as #21"));
    expect(reports[1]).toEqual(reports[0]);
    expect(uploads).toHaveLength(2);
  });

  it("uploads on add, holds Send until done, keeps focus, and sends the image ids", async () => {
    let release: (response: Response) => void = () => {};
    const reports = api(() => new Promise<Response>((resolve) => { release = resolve; }));
    openForm();
    const title = fillTitle("Checkout overlaps");
    choose(png());
    title.focus();

    expect(shadow().querySelector(".images")?.textContent).toContain("Uploading…");
    expect(submit().disabled).toBe(true);
    expect(submit().textContent).toBe("Waiting for images…");

    release(uploaded());
    await flush();
    expect(shadow().querySelector(".images")?.textContent).toContain("Ready");
    expect(shadow().querySelector(".image-preview summary")?.textContent).toContain("Preview");
    expect(shadow().querySelector(".image-preview > img")?.getAttribute("src")).toBe("blob:preview");
    expect(shadow().activeElement).toBe(title);
    expect(submit().disabled).toBe(false);

    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(reports[0]).toMatchObject({ title: "Checkout overlaps", attachmentIds: [IMAGE_ID] });
    expect(shadow().querySelector(".panel")?.textContent).toContain("Sent as #21.");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("still sends the report when an image can't be added", async () => {
    const reports = api(() => json({ success: false, code: "INVALID_FILE", message: "x" }, 400));
    openForm();
    fillTitle("Logo is blurry");
    choose(png(), new File([new Uint8Array(1)], "notes.txt", { type: "text/plain" }));
    await flush();

    const text = shadow().querySelector(".image-field")?.textContent ?? "";
    expect(text).toMatch(/isn’t a JPEG, PNG or WebP image/);
    expect(text).toMatch(/Only JPEG, PNG or WebP images can be added/);
    expect(text).toContain("Images that couldn’t be added won’t be sent.");

    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(reports[0]).not.toHaveProperty("attachmentIds");
    expect(shadow().querySelector(".panel")?.textContent).toContain("Sent as #21.");
  });

  it("retries a lost upload with the same id, and stops at three images", async () => {
    const ids: string[] = [];
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      ids.push(String((init.body as FormData).get("clientUploadId")));
      if (call++ === 0) throw new TypeError("Failed to fetch");
      return uploaded(`6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa0${call}`);
    }));
    openForm();
    choose(png("a.png"));
    await flush();
    button("Retry a.png")!.click();
    await flush();
    expect(ids[0]).toBe(ids[1]);
    expect(shadow().querySelector(".images")?.textContent).toContain("Ready");

    choose(png("b.png"), png("c.png"), png("d.png"));
    await flush();
    const text = shadow().querySelector(".image-field")?.textContent ?? "";
    expect(text).toContain("You can add up to three images.");
    expect(text).toContain("That’s the most images for one report (3).");
    expect(button("Add image")).toBeUndefined();
  });

  /** Answers uploads in order, records releases, and lets a release be refused. */
  function routes({ uploads, releaseStatus = 200 }: { uploads: Array<() => Promise<Response> | Response>; releaseStatus?: number }) {
    const released: string[] = [];
    const reports: Array<Record<string, unknown>> = [];
    let next = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        released.push(decodeURIComponent(url.split("/").pop()!));
        return json(releaseStatus === 200 ? { success: true, data: { released: true } } : { success: false, message: "down" }, releaseStatus);
      }
      if (url.endsWith("/widget/uploads")) return uploads[Math.min(next++, uploads.length - 1)]();
      reports.push(JSON.parse(String(init.body)));
      return json({ success: true, data: { issue: { number: 22 } } }, 201);
    }));
    return { released, reports };
  }

  const uploadIds = () => (fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls
    .filter(([url, init]) => url.endsWith("/widget/uploads") && init.method === "POST")
    .map(([, init]) => String((init.body as FormData).get("clientUploadId")));

  it("W01: removing an image releases its place on the server, so another can be added", async () => {
    const { released } = routes({ uploads: [() => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa01"), () => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa02"), () => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa03"), () => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa04")] });
    openForm();
    choose(png("a.png"), png("b.png"), png("c.png"));
    await flush();
    expect(button("Add image")).toBeUndefined();

    button("Remove b.png")!.click();
    await flush();
    expect(released).toEqual([uploadIds()[1]]);
    expect(shadow().querySelector(".images")?.textContent).not.toContain("b.png");
    expect(button("Add image")).toBeDefined();

    choose(png("d.png"));
    await flush();
    expect([...shadow().querySelectorAll(".image-name")].map((n) => n.textContent)).toEqual(["a.png", "c.png", "d.png"]);
    expect(shadow().querySelector(".images")?.textContent).not.toContain("Not added");
  });

  it("W01: an image the server couldn't release keeps its place and is not sent", async () => {
    const { reports } = routes({ uploads: [() => uploaded()], releaseStatus: 503 });
    openForm();
    fillTitle("Logo");
    choose(png("a.png"));
    await flush();
    button("Remove a.png")!.click();
    await flush();
    expect(shadow().querySelector(".image-field")?.textContent).toContain("This image couldn’t be removed. Try again.");
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(reports[0]).not.toHaveProperty("attachmentIds");
  });

  it("W02: a failed upload still takes one of the three places, so Retry can't go past the limit", async () => {
    routes({ uploads: [() => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa01"), () => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa02"), () => Promise.reject(new TypeError("Failed to fetch")), () => uploaded("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa03")] });
    openForm();
    choose(png("a.png"), png("b.png"), png("c.png"));
    await flush();
    expect(button("Add image")).toBeUndefined();
    choose(png("d.png"));
    await flush();
    expect(shadow().querySelector(".image-field")?.textContent).toContain("You can add up to three images.");

    button("Retry c.png")!.click();
    await flush();
    const ready = [...shadow().querySelectorAll(".images li")].filter((li) => li.textContent?.includes("Ready"));
    expect(ready).toHaveLength(3);
    expect(uploadIds()).toHaveLength(4);
  });

  it("W03: a stalled upload times out, then can be removed, and the report still sends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The upload never answers; only the widget's own timeout ends it.
      const stalled = (init: RequestInit) => new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      const released: string[] = [];
      const reports: Array<Record<string, unknown>> = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
        if (init.method === "DELETE") {
          released.push(decodeURIComponent(url.split("/").pop()!));
          return json({ success: true, data: { released: true } }, 200);
        }
        if (url.endsWith("/widget/uploads")) return stalled(init);
        reports.push(JSON.parse(String(init.body)));
        return json({ success: true, data: { issue: { number: 23 } } }, 201);
      }));
      openForm();
      fillTitle("Stalled");
      choose(png("slow.png"));
      expect(submit().disabled).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(shadow().querySelector(".image-field")?.textContent).toContain("The upload took too long.");
      expect(submit().disabled).toBe(false);
      expect(button("Retry slow.png")).toBeDefined();

      button("Remove slow.png")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(released).toHaveLength(1);
      expect(shadow().querySelector(".images")).toBeNull();

      shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(reports[0]).toMatchObject({ title: "Stalled" });
      expect(reports[0]).not.toHaveProperty("attachmentIds");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("releasing an image", () => {
  it("addresses the widget's own upload id with the session and no cookies", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return json({ success: true, data: { released: true } }, 200);
    }));
    expect(await releaseImage("http://api.test", session.token, "id with/slash")).toEqual({ status: "released" });
    expect(calls[0].url).toBe("http://api.test/api/v1/widget/uploads/id%20with%2Fslash");
    expect(calls[0].init).toMatchObject({ method: "DELETE", credentials: "omit" });
    expect(new Headers(calls[0].init.headers).get("Authorization")).toBe(`Bearer ${session.token}`);
  });

  it("keeps the place when the server is still finishing or the session ended", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ success: false, code: "UPLOAD_IN_PROGRESS", message: "wait" }, 409)));
    expect(await releaseImage("http://api.test", "t", "u")).toMatchObject({ status: "unavailable", message: expect.stringMatching(/still finishing/) });
    vi.stubGlobal("fetch", vi.fn(async () => json({ success: false, message: "expired" }, 401)));
    expect((await releaseImage("http://api.test", "t", "u")).status).toBe("ended");
  });

  it("times out a stalled upload instead of waiting for ever", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))));
    expect(await uploadImage("http://api.test", "t", png(), "u", 20)).toMatchObject({ status: "unavailable", message: expect.stringMatching(/took too long/) });
  });
});
