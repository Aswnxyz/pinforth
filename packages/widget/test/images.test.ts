import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseImage, uploadImage } from "../src/api";
import { checkImage, namePasted } from "../src/ui/images";
import type { WidgetSession } from "../src/session";
import { mountWidget, type WidgetController } from "../src/widget";

/** Guest screenshots: docs/contracts/attachments-v1.md, widget uploads. */

const session: WidgetSession = {
  kind: "GUEST",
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

  function fillDescription(value: string) {
    const box = shadow().querySelector<HTMLTextAreaElement>("textarea[name='description']")!;
    box.value = value;
    box.dispatchEvent(new Event("input"));
    return box;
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
    button("Report the whole page")!.click();
  }

  it("uploads on add, holds Send until done, keeps focus, and sends the image ids", async () => {
    let release: (response: Response) => void = () => {};
    const reports = api(() => new Promise<Response>((resolve) => { release = resolve; }));
    openForm();
    const box = fillDescription("Checkout overlaps");
    choose(png());
    box.focus();

    expect(shadow().querySelector(".images")?.textContent).toContain("Uploading…");
    expect(submit().disabled).toBe(true);
    expect(submit().textContent).toBe("Waiting for images…");

    release(uploaded());
    await flush();
    expect(shadow().querySelector(".images")?.textContent).toContain("Ready");
    expect(shadow().activeElement).toBe(box);
    expect(submit().disabled).toBe(false);

    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(reports[0]).toMatchObject({ description: "Checkout overlaps", attachmentIds: [IMAGE_ID] });
    expect(shadow().querySelector(".panel")?.textContent).toContain("Sent as #21.");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("still sends the report when an image can't be added", async () => {
    const reports = api(() => json({ success: false, code: "INVALID_FILE", message: "x" }, 400));
    openForm();
    fillDescription("Logo is blurry");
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
    expect(button("Add photo")).toBeUndefined();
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
    expect(button("Add photo")).toBeUndefined();

    button("Remove b.png")!.click();
    await flush();
    expect(released).toEqual([uploadIds()[1]]);
    expect(shadow().querySelector(".images")?.textContent).not.toContain("b.png");
    expect(button("Add photo")).toBeDefined();

    choose(png("d.png"));
    await flush();
    expect([...shadow().querySelectorAll(".image-name")].map((n) => n.textContent)).toEqual(["a.png", "c.png", "d.png"]);
    expect(shadow().querySelector(".images")?.textContent).not.toContain("Not added");
  });

  it("W01: an image the server couldn't release keeps its place and is not sent", async () => {
    const { reports } = routes({ uploads: [() => uploaded()], releaseStatus: 503 });
    openForm();
    fillDescription("Logo");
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
    expect(button("Add photo")).toBeUndefined();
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
      fillDescription("Stalled");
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
      expect(reports[0]).toMatchObject({ description: "Stalled" });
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
