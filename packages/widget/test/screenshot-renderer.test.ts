import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderScreenshot } from "../src/screenshot-renderer";
import { SCREENSHOT_NOTICES } from "../src/screenshot-loader";

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
const EMPTY: Rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
const rect = (left: number, top: number, right: number, bottom: number): Rect => ({
  left, top, right, bottom, width: right - left, height: bottom - top,
});

type HostCaptureConfig = { handle?: string; exposeOrigin?: boolean; permittedOrigins?: string[] };

const restores: Array<() => void> = [];
const rects = new WeakMap<Node, Rect>();
let drawCalls: string[] = [];
let encoded: Array<[width: number, height: number]> = [];

function setProperty(target: object, key: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value, writable: true });
  restores.push(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
}

function place<T extends Element>(element: T, box: Rect): T {
  rects.set(element, box);
  return element;
}

function placeText(text: Text, box: Rect): Text {
  rects.set(text, box);
  return text;
}

function iframeAt(box: Rect) {
  const iframe = document.createElement("iframe");
  iframe.srcdoc = "<form><input></form>";
  return place(iframe, box);
}

function selectable<T extends Element>(element: T, box = rect(10, 10, 210, 110)): T {
  document.body.append(element);
  return place(element, box);
}

function setupDom() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return (rects.get(this) ?? EMPTY) as unknown as DOMRect;
  });
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    const box = rects.get(this);
    return box && box.width > 0 && box.height > 0 ? [box] as unknown as DOMRectList : [] as unknown as DOMRectList;
  });
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    const box = rects.get(this.startContainer);
    return box && box.width > 0 && box.height > 0 ? [box] as unknown as DOMRectList : [] as unknown as DOMRectList;
  });
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    return (rects.get(this.startContainer) ?? EMPTY) as unknown as DOMRect;
  });
  vi.spyOn(window, "getComputedStyle").mockImplementation((element: Element) => {
    const style = (element as HTMLElement).style;
    const inline = element.getAttribute("style") ?? "";
    const value = (property: string, fallback: string) => {
      const fromStyle = style?.getPropertyValue(property);
      if (fromStyle) return fromStyle;
      const match = new RegExp("(?:^|;)\\s*" + property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:\\s*([^;]+)").exec(inline);
      return match?.[1].trim() || fallback;
    };
    return {
      display: value("display", "block"),
      visibility: value("visibility", "visible"),
      opacity: value("opacity", "1"),
      contentVisibility: value("content-visibility", "visible"),
      content: value("content", "none"),
      getPropertyValue: (property: string) =>
        property === "-webkit-text-security" ? value("-webkit-text-security", "") : value(property, ""),
    } as unknown as CSSStyleDeclaration;
  });
  const context = {
    fillStyle: "", strokeStyle: "", lineWidth: 0,
    fillRect: vi.fn(), drawImage: vi.fn(), strokeRect: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => context as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done, type) {
    encoded.push([this.width, this.height]);
    done(new Blob([new Uint8Array(64)], { type: type || "image/png" }));
  });
  setProperty(window, "isSecureContext", true);
  setProperty(window, "innerWidth", 1024);
  setProperty(window, "innerHeight", 768);
  setProperty(window, "devicePixelRatio", 2);
  setProperty(window, "visualViewport", null);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  return context;
}

interface CaptureOptions {
  surface?: string;
  audio?: boolean;
  tracks?: number;
  frame?: { width: number; height: number };
  hang?: Promise<void>;
  readyState?: string;
  cropError?: Error;
  onPrompt?: () => void;
  noCaptureHandleApi?: boolean;
  hostConfig?: HostCaptureConfig;
}

function captureFixture(options: CaptureOptions = {}) {
  const events: string[] = [];
  const stops: string[] = [];
  let hostConfig: HostCaptureConfig = options.hostConfig ?? {
    handle: "host-owned-capture-handle", exposeOrigin: true, permittedOrigins: [location.origin],
  };
  let optionsSeen: Record<string, unknown> | undefined;
  let widgetDisplayAtGrab: string | null = null;
  let grabs = 0;
  let frameClosed = false;
  const frame = options.frame ?? { width: 200, height: 100 };
  const track = {
    kind: "video",
    readyState: options.readyState ?? "live",
    stop: vi.fn(() => { events.push("stop"); stops.push("video"); }),
    getSettings: () => ({ displaySurface: options.surface ?? "browser" }),
    getCaptureHandle: vi.fn(() => ({ handle: hostConfig.handle, origin: location.origin })),
    cropTo: vi.fn(async () => {
      events.push("crop");
      if (options.cropError) throw options.cropError;
    }),
  };
  const audioTrack = { kind: "audio", stop: vi.fn(() => stops.push("audio")) };
  const videoTracks = options.tracks === 2 ? [track, track] : [track];
  const stream = {
    getTracks: () => options.audio ? [...videoTracks, audioTrack] : videoTracks,
    getVideoTracks: () => videoTracks,
    getAudioTracks: () => options.audio ? [audioTrack] : [],
  };
  const media: Record<string, unknown> = {
    getDisplayMedia: vi.fn(async (requested: Record<string, unknown>) => {
      events.push("permission");
      optionsSeen = requested;
      if (options.hang) await options.hang;
      options.onPrompt?.();
      return stream;
    }),
    setCaptureHandleConfig: vi.fn((next: HostCaptureConfig) => {
      hostConfig = next;
      events.push("handle");
    }),
  };
  if (options.noCaptureHandleApi) delete media.setCaptureHandleConfig;
  setProperty(navigator, "mediaDevices", media);
  setProperty(window, "CropTarget", {
    fromElement: vi.fn(async (element: Element) => {
      events.push("target");
      return { element };
    }),
  });
  setProperty(window, "ImageCapture", class {
    async grabFrame() {
      events.push("grab");
      grabs++;
      widgetDisplayAtGrab = document.querySelector<HTMLElement>("[data-pinforth-widget]")?.style.display ?? null;
      return {
        width: frame.width,
        height: frame.height,
        close: () => { frameClosed = true; },
      };
    }
  });
  return {
    media, track, audioTrack, stream, frame,
    events,
    stops,
    get optionsSeen() { return optionsSeen; },
    get hostConfig() { return hostConfig; },
    get grabs() { return grabs; },
    get frameClosed() { return frameClosed; },
    get widgetDisplayAtGrab() { return widgetDisplayAtGrab; },
  };
}

beforeEach(() => {
  drawCalls = [];
  encoded = [];
  document.body.replaceChildren();
});

afterEach(() => {
  while (restores.length) restores.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("selected-area native capture", () => {
  it("captures one cropped frame, hides the widget, stops every track and leaves host capture handles alone", async () => {
    const context = setupDom();
    const host = document.createElement("div");
    host.setAttribute("data-pinforth-widget", "");
    document.body.append(host);
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({ frame: { width: 400, height: 200 } });
    const hostConfigBefore = { ...fixture.hostConfig };
    const signal = new AbortController().signal;

    const result = await renderScreenshot(target, { x: 15, y: 15 }, signal);

    expect(result.blob.type).toBe("image/png");
    expect(result.blob.size).toBeGreaterThan(0);
    expect(result.warnings).toEqual([]);
    expect(result.partial).toBe(false);
    expect(result.preview.getAttribute("aria-label")).toBe("Selected-area screenshot");
    expect(fixture.optionsSeen).toMatchObject({
      video: { displaySurface: "browser" },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
      monitorTypeSurfaces: "exclude",
      systemAudio: "exclude",
      windowAudio: "exclude",
    });
    expect(fixture.events).toEqual(["target", "permission", "crop", "grab", "stop"]);
    expect(fixture.media.setCaptureHandleConfig).not.toHaveBeenCalled();
    expect(fixture.track.getCaptureHandle).not.toHaveBeenCalled();
    expect(fixture.hostConfig).toEqual(hostConfigBefore);
    expect(fixture.track.cropTo).toHaveBeenCalledWith({ element: target });
    expect(fixture.grabs).toBe(1);
    expect(fixture.widgetDisplayAtGrab).toBe("none");
    expect(fixture.stops).toEqual(["video"]);
    expect(fixture.track.stop).toHaveBeenCalledOnce();
    expect(fixture.frameClosed).toBe(true);
    expect(host.style.display).toBe("");
    expect(context.drawImage).toHaveBeenNthCalledWith(
      1, expect.objectContaining({ width: 400, height: 200 }), 0, 0, 400, 200,
    );
    expect(context.strokeRect).toHaveBeenCalledTimes(2);
    expect(encoded).toEqual([[400, 200]]);
  });

  it("works when the browser exposes no Capture Handle API and does not require it", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({ noCaptureHandleApi: true });
    const result = await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(fixture.media.getDisplayMedia).toHaveBeenCalledOnce();
    expect(fixture.grabs).toBe(1);
    expect(fixture.events).not.toContain("handle");
  });

  it("does not configure capture handles when the capture script loads", async () => {
    setupDom();
    const hostConfig: HostCaptureConfig = {
      handle: "host-owned-before-load", exposeOrigin: true, permittedOrigins: [location.origin],
    };
    let current = hostConfig;
    const setCaptureHandleConfig = vi.fn((next: HostCaptureConfig) => { current = next; });
    setProperty(navigator, "mediaDevices", { setCaptureHandleConfig, getDisplayMedia: vi.fn() });
    vi.resetModules();
    await import("../src/screenshot-renderer");
    expect(setCaptureHandleConfig).not.toHaveBeenCalled();
    expect(current).toEqual(hostConfig);
  });

  it("leaves host capture handle configuration untouched across capture, cancel and retake", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture();
    const hostConfigBefore = { ...fixture.hostConfig };
    await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(fixture.hostConfig).toEqual(hostConfigBefore);
    expect(fixture.media.setCaptureHandleConfig).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = renderScreenshot(target, { x: 15, y: 15 }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(fixture.hostConfig).toEqual(hostConfigBefore);
    expect(fixture.media.setCaptureHandleConfig).not.toHaveBeenCalled();

    const retake = await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(retake.blob.size).toBeGreaterThan(0);
    expect(fixture.hostConfig).toEqual(hostConfigBefore);
    expect(fixture.media.setCaptureHandleConfig).not.toHaveBeenCalled();
    expect(fixture.track.getCaptureHandle).not.toHaveBeenCalled();
  });

  it("downscales to the 960px edge limit and bounds the preview", async () => {
    setupDom();
    const target = selectable(document.createElement("section"), rect(10, 10, 970, 250));
    captureFixture({ frame: { width: 1920, height: 480 } });
    const result = await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(encoded).toEqual([[960, 240]]);
    expect(result.preview.width).toBe(480);
    expect(result.preview.height).toBe(120);
  });

  it("requires a secure context and region-capture-capable browser before prompting", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    captureFixture();
    setProperty(window, "isSecureContext", false);
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.insecure);

    setProperty(window, "isSecureContext", true);
    setProperty(window, "CropTarget", undefined);
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.unsupported);

    setProperty(window, "CropTarget", { fromElement: vi.fn() });
    setProperty(navigator, "mediaDevices", { setCaptureHandleConfig: undefined });
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.unsupported);
  });

  it("reports denied permission and keeps the manual workflow usable", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    captureFixture();
    const media = navigator.mediaDevices as MediaDevices;
    vi.spyOn(media, "getDisplayMedia").mockRejectedValue(new DOMException("Permission denied", "NotAllowedError"));
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.denied);
  });

  it("rejects other surfaces and tabs whose region crop fails, and stops the stream before any frame", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    for (const surface of ["monitor", "window", "application"]) {
      const fixture = captureFixture({ surface });
      const hostConfigBefore = { ...fixture.hostConfig };
      await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.wrongSource);
      expect(fixture.stops).toEqual(["video"]);
      expect(fixture.grabs).toBe(0);
      expect(fixture.track.cropTo).not.toHaveBeenCalled();
      expect(fixture.media.setCaptureHandleConfig).not.toHaveBeenCalled();
      expect(fixture.track.getCaptureHandle).not.toHaveBeenCalled();
      expect(fixture.hostConfig).toEqual(hostConfigBefore);
    }
    // Region Capture rejects a current-document CropTarget when the captured
    // surface belongs to another tab; no frame may be extracted first.
    const wrongTab = captureFixture({ cropError: new DOMException("Invalid target", "NotAllowedError") });
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.wrongSource);
    expect(wrongTab.track.cropTo).toHaveBeenCalledOnce();
    expect(wrongTab.grabs).toBe(0);
    expect(wrongTab.stops).toEqual(["video"]);
    expect(wrongTab.media.setCaptureHandleConfig).not.toHaveBeenCalled();
    expect(wrongTab.track.getCaptureHandle).not.toHaveBeenCalled();
    expect(wrongTab.events).not.toContain("grab");
  });

  it("rejects audio tracks and multiple video tracks and stops everything", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const withAudio = captureFixture({ audio: true });
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.failed);
    expect(withAudio.stops).toEqual(["video", "audio"]);
    const doubles = captureFixture({ tracks: 2 });
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.failed);
    expect(doubles.stops).toEqual(["video", "video"]);
  });

  it("fails closed for protected subtrees, descendants and composed content intersecting the selected area", async () => {
    setupDom();
    for (const build of [
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const secret = place(document.createElement("div"), rect(20, 20, 120, 80));
        secret.setAttribute("data-pinforth-private", "");
        section.append(secret);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        section.append(place(document.createElement("input"), rect(20, 20, 120, 60)));
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        section.append(place(document.createElement("textarea"), rect(20, 20, 120, 60)));
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const editable = place(document.createElement("div"), rect(20, 20, 120, 60));
        editable.setAttribute("contenteditable", "");
        section.append(editable);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const masked = place(document.createElement("div"), rect(20, 20, 120, 60));
        masked.setAttribute("style", "-webkit-text-security: disc");
        section.append(masked);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const shadow = place(document.createElement("div"), rect(20, 20, 120, 60)).attachShadow({ mode: "open" });
        shadow.append(place(document.createElement("input"), rect(20, 20, 120, 60)));
        section.append(shadow.host);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const contents = document.createElement("div");
        contents.setAttribute("data-pinforth-private", "");
        contents.style.display = "contents";
        contents.append(place(document.createElement("span"), rect(30, 30, 130, 70)));
        section.append(contents);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const contents = document.createElement("div");
        contents.setAttribute("data-pinforth-private", "");
        contents.style.display = "contents";
        contents.append(placeText(document.createTextNode("SECRET"), rect(30, 30, 130, 70)));
        section.append(contents);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const privateAncestor = place(document.createElement("div"), rect(-500, -500, -480, -480));
        privateAncestor.setAttribute("data-pinforth-private", "");
        const fixed = place(document.createElement("div"), rect(30, 30, 130, 70));
        fixed.style.position = "fixed";
        privateAncestor.append(fixed);
        section.append(privateAncestor);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const privateAncestor = document.createElement("div");
        privateAncestor.setAttribute("data-pinforth-private", "");
        privateAncestor.style.display = "contents";
        const privateDescendant = place(document.createElement("div"), rect(30, 30, 130, 70));
        privateDescendant.setAttribute("data-pinforth-private", "");
        privateAncestor.append(privateDescendant);
        section.append(privateAncestor);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const wrapper = place(document.createElement("div"), rect(10, 10, 210, 110));
        wrapper.setAttribute("data-pinforth-private", "");
        wrapper.style.visibility = "hidden";
        const visibleChild = place(document.createElement("span"), rect(30, 30, 130, 70));
        visibleChild.style.visibility = "visible";
        wrapper.append(visibleChild);
        section.append(wrapper);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const host = place(document.createElement("div"), rect(20, 20, 200, 100));
        const shadow = host.attachShadow({ mode: "open" });
        const privateAncestor = document.createElement("div");
        privateAncestor.setAttribute("data-pinforth-private", "");
        privateAncestor.style.display = "contents";
        const slot = document.createElement("slot");
        privateAncestor.append(slot);
        shadow.append(privateAncestor);
        host.append(place(document.createElement("span"), rect(30, 30, 130, 70)));
        section.append(host);
        return section;
      },
      () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const host = place(document.createElement("div"), rect(20, 20, 200, 100));
        const shadow = host.attachShadow({ mode: "open" });
        const privateAncestor = document.createElement("div");
        privateAncestor.setAttribute("data-pinforth-private", "");
        privateAncestor.style.display = "contents";
        privateAncestor.append(place(document.createElement("span"), rect(30, 30, 130, 70)));
        shadow.append(privateAncestor);
        section.append(host);
        return section;
      },
      // Generated content next to the area, positioned over it, or unbounded.
      ...[
        ["content: '*'", rect(215, 10, 260, 30)],
        ["content: ''; position: fixed", rect(-500, -500, -480, -480)],
        ["content: ''; position: absolute; left: 520px; width: 10px; height: 10px", rect(-500, 20, -480, 40)],
        ["content: ''; position: absolute; left: -10px; width: 600px; height: 10px", rect(-500, 20, -480, 40)],
        ["content: ''; margin-left: -520px", rect(700, 20, 720, 40)],
        ["content: ''; box-shadow: rgb(0, 0, 0) 520px 0px 0px 0px", rect(-500, 20, -480, 40)],
        ["content: ''; width: 10px; transform: matrix(1, 0, 0, 1, 520, 0)", rect(-500, 20, -480, 40)],
        ["content: ''; display: block; width: 10px; scale: 90", rect(-500, 20, -480, 40)],
        ["content: ''; width: 10px; transform: matrix3d(1)", rect(-500, 20, -480, 40)],
      ].map(([style, box]) => () => {
        const section = place(document.createElement("section"), rect(10, 10, 210, 110));
        const nearby = place(document.createElement("div"), box as Rect);
        nearby.setAttribute("data-pinforth-private", "");
        nearby.setAttribute("style", style as string);
        section.append(nearby);
        return section;
      }),
    ]) {
      document.body.replaceChildren();
      const section = build();
      selectable(section);
      const fixture = captureFixture();
      await expect(renderScreenshot(section, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.private);
      expect(fixture.media.getDisplayMedia).not.toHaveBeenCalled();
    }
  });

  it("captures when a form elsewhere on the page has generated content", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const form = place(document.createElement("form"), rect(10, 500, 410, 700));
    for (const style of ["content: '*'", "content: ''", "content: ''; position: absolute; left: 10px; width: 16px; height: 16px"]) {
      const label = place(document.createElement("label"), rect(20, 520, 200, 540));
      label.setAttribute("style", style);
      form.append(label);
    }
    document.body.append(form);
    form.style.position = "relative";
    const fixture = captureFixture();
    await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(fixture.grabs).toBe(1);
  });

  it("ignores hidden private subtrees and the widget itself, but still captures a closed shadow cover as visible pixels", async () => {
    setupDom();
    const section = selectable(document.createElement("section"));
    const hidden = place(document.createElement("input"), rect(20, 20, 120, 60));
    hidden.style.display = "none";
    section.append(hidden);
    const hiddenSubtree = document.createElement("div");
    hiddenSubtree.setAttribute("data-pinforth-private", "");
    hiddenSubtree.style.display = "none";
    hiddenSubtree.append(place(document.createElement("div"), rect(30, 30, 130, 70)));
    section.append(hiddenSubtree);
    const host = document.createElement("div");
    host.setAttribute("data-pinforth-widget", "");
    place(host, rect(10, 10, 210, 110));
    document.body.append(host);
    const closedHost = place(document.createElement("div"), rect(20, 20, 200, 100));
    closedHost.attachShadow({ mode: "closed" }).innerHTML = '<div style="position:absolute;inset:0;background:#fff"></div>';
    section.append(closedHost);
    const fixture = captureFixture();

    const result = await renderScreenshot(section, { x: 15, y: 15 }, new AbortController().signal);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(fixture.grabs).toBe(1);
  });

  it("blocks an intersecting iframe before asking for capture permission", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    target.append(iframeAt(rect(20, 20, 120, 60)));
    const fixture = captureFixture();

    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal))
      .rejects.toThrow(SCREENSHOT_NOTICES.embeddedFrame);
    expect(fixture.media.getDisplayMedia).not.toHaveBeenCalled();
    expect(fixture.grabs).toBe(0);
  });

  it.each(["object", "embed", "frame", "fencedframe"])("blocks an intersecting <%s>", async (tag) => {
    setupDom();
    const target = selectable(document.createElement("section"));
    target.append(place(document.createElement(tag), rect(20, 20, 120, 60)));
    const fixture = captureFixture();

    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal))
      .rejects.toThrow(SCREENSHOT_NOTICES.embeddedFrame);
    expect(fixture.media.getDisplayMedia).not.toHaveBeenCalled();
  });

  it.each([
    ["the whole tab", { width: 2048, height: 1536 }],
    ["the whole tab at a lower resolution", { width: 1024, height: 768 }],
    ["the right shape but larger than this screen could show the area", { width: 1000, height: 500 }],
    ["the whole tab, scaled down to fit", { width: 260, height: 195 }],
  ])("refuses a frame showing %s", async (_name, frame) => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({ frame });
    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.failed);
    expect(fixture.stops).toEqual(["video"]);
    expect(fixture.frameClosed).toBe(true);
    expect(encoded).toEqual([]);
  });

  it("keeps a smaller frame when a parent clips the element", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({ frame: { width: 100, height: 180 } });
    await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(fixture.grabs).toBe(1);
  });

  it("explains that words inside a line can't be captured, before asking for permission", async () => {
    setupDom();
    const target = selectable(document.createElement("a"));
    target.setAttribute("style", "display: inline");
    const fixture = captureFixture();
    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.inline);
    expect(fixture.media.getDisplayMedia).not.toHaveBeenCalled();
  });

  it("allows for rounding in thin areas", async () => {
    setupDom();
    const target = selectable(document.createElement("hr"), rect(10, 10, 210, 13));
    const fixture = captureFixture({ frame: { width: 400, height: 8 } });
    await renderScreenshot(target, { x: 15, y: 11 }, new AbortController().signal);
    expect(fixture.grabs).toBe(1);
  });

  it("allows capture with hidden or off-crop iframes", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const hidden = iframeAt(rect(20, 20, 120, 60));
    hidden.style.visibility = "hidden";
    target.append(hidden, iframeAt(rect(220, 20, 320, 60)));
    const fixture = captureFixture();

    await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(fixture.grabs).toBe(1);
  });

  it("stops the granted stream if an iframe moves into the crop during prompting", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const iframe = iframeAt(rect(220, 20, 320, 60));
    document.body.append(iframe);
    const fixture = captureFixture({ onPrompt: () => { place(iframe, rect(20, 20, 120, 60)); } });

    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal))
      .rejects.toThrow(SCREENSHOT_NOTICES.embeddedFrame);
    expect(fixture.track.cropTo).not.toHaveBeenCalled();
    expect(fixture.grabs).toBe(0);
    expect(fixture.stops).toEqual(["video"]);
  });

  it("revalidates protected content and layout when the permission request resolves", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({
      onPrompt: () => {
        const secret = place(document.createElement("div"), rect(20, 20, 120, 60));
        secret.setAttribute("data-pinforth-private", "");
        target.append(secret);
      },
    });
    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.private);
    expect(fixture.track.cropTo).not.toHaveBeenCalled();
    expect(fixture.grabs).toBe(0);
    expect(fixture.stops).toEqual(["video"]);

    document.body.replaceChildren();
    const moved = selectable(document.createElement("section"));
    const movedFixture = captureFixture({
      onPrompt: () => { place(moved, rect(60, 60, 260, 160)); },
    });
    await expect(renderScreenshot(moved, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.changed);
    expect(movedFixture.track.cropTo).not.toHaveBeenCalled();
    expect(movedFixture.grabs).toBe(0);
    expect(movedFixture.stops).toEqual(["video"]);
  });

  it("keeps the capture when the browser changes viewport metrics while permission is granted, like a tab-sharing banner", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({
      // Edge shrinks the page viewport and reports a different pixel ratio
      // while the current-tab capture banner appears; the element never moves.
      onPrompt: () => {
        setProperty(window, "innerHeight", 600);
        setProperty(window, "devicePixelRatio", 2);
      },
    });
    const result = await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(result.warnings).toEqual([]);
    expect(result.partial).toBe(false);
    expect(fixture.grabs).toBe(1);
    expect(fixture.stops).toEqual(["video"]);
  });

  it("keeps an element-anchored capture when only the page scroll changes while permission is granted", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture({
      onPrompt: () => { setProperty(window, "scrollY", 300); },
    });
    const result = await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(fixture.grabs).toBe(1);
    expect(fixture.stops).toEqual(["video"]);
  });

  it("invalidates the frame if protected content appears during frame extraction", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture();
    let closed = false;
    setProperty(window, "ImageCapture", class {
      async grabFrame() {
        const secret = place(document.createElement("div"), rect(20, 20, 120, 60));
        secret.setAttribute("data-pinforth-private", "");
        target.append(secret);
        return { width: 200, height: 100, close: () => { closed = true; } };
      }
    });
    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.private);
    expect(fixture.stops).toEqual(["video"]);
    expect(closed).toBe(true);
    expect(encoded).toEqual([]);
  });

  /** Runs `change` while the frame is being taken. */
  async function captureDuring(target: Element, change: () => void) {
    const fixture = captureFixture();
    setProperty(window, "ImageCapture", class {
      async grabFrame() {
        change();
        return { width: 200, height: 100, close() {} };
      }
    });
    try {
      return await renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal);
    } finally {
      expect(fixture.stops).toEqual(["video"]);
    }
  }

  it("keeps the frame when only other parts of the page change", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const clock = place(document.createElement("p"), rect(10, 400, 210, 420));
    clock.textContent = "10:00";
    const slide = place(document.createElement("div"), rect(300, 10, 500, 110));
    document.body.append(clock, slide);
    const result = await captureDuring(target, () => {
      clock.textContent = "10:01";
      clock.firstChild!.nodeValue = "10:02";
      slide.setAttribute("style", "transform: translateX(-10px)");
      slide.append(place(document.createElement("img"), rect(300, 10, 500, 110)));
      document.body.append(place(document.createElement("span"), rect(300, 600, 500, 640)));
    });
    expect(result.blob.size).toBeGreaterThan(0);
  });

  it("discards the frame when the area, or anything private, changed in between", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const far = place(document.createElement("div"), rect(600, 600, 700, 700));
    const styles = document.createElement("style");
    styles.textContent = " ";
    document.body.append(far, styles);
    const briefly = (parent: Element, node: Element) => { parent.append(node); node.remove(); };
    const secret = () => {
      const element = document.createElement("div");
      element.setAttribute("data-pinforth-private", "");
      return element;
    };
    for (const change of [
      () => target.append(place(document.createElement("span"), rect(20, 20, 60, 60))),
      () => target.setAttribute("class", "expanded"),
      () => briefly(target, document.createElement("span")),
      () => briefly(far, secret()),
      () => briefly(far, document.createElement("iframe")),
      () => { styles.firstChild!.nodeValue = ".x { left: 0 }"; styles.firstChild!.nodeValue = ""; },
      () => { far.setAttribute("data-pinforth-private", ""); far.removeAttribute("data-pinforth-private"); },
    ]) {
      await expect(captureDuring(target, change)).rejects.toThrow(SCREENSHOT_NOTICES.changed);
      expect(encoded).toEqual([]);
      target.replaceChildren();
    }
  });

  it("refuses capture when region safety cannot be verified within the scan budget", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture();
    const now = vi.spyOn(performance, "now");
    now.mockReturnValueOnce(0).mockReturnValue(1000);
    await expect(renderScreenshot(target, { x: 15, y: 15 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.unverified);
    expect(fixture.media.getDisplayMedia).not.toHaveBeenCalled();
  });

  it("reports partial capture when the element extends outside the visible viewport", async () => {
    setupDom();
    const wide = selectable(document.createElement("section"), rect(-40, 10, 1400, 110));
    captureFixture({ frame: { width: 2048, height: 200 } });
    const result = await renderScreenshot(wide, { x: 100, y: 50 }, new AbortController().signal);
    expect(result.partial).toBe(true);
    expect(result.warnings).toEqual([
      { code: "partial", message: SCREENSHOT_NOTICES.partialWarning },
    ]);
  });

  it("refuses hidden, disconnected or offscreen selections without prompting", async () => {
    setupDom();
    const fixture = captureFixture();
    const hidden = selectable(document.createElement("section"));
    hidden.style.display = "none";
    await expect(renderScreenshot(hidden, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.unavailable);

    const opacity = selectable(document.createElement("section"));
    opacity.style.opacity = "0";
    await expect(renderScreenshot(opacity, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.unavailable);

    const offscreen = selectable(document.createElement("section"), rect(2000, 10, 2200, 110));
    await expect(renderScreenshot(offscreen, { x: 2001, y: 11 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.unavailable);

    const detached = place(document.createElement("section"), rect(10, 10, 210, 110));
    await expect(renderScreenshot(detached, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow();
    expect(fixture.media.getDisplayMedia).not.toHaveBeenCalled();
  });

  it("stops tracks when the permission request resolves after cancellation", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    let release!: () => void;
    const hang = new Promise<void>((resolve) => { release = resolve; });
    const fixture = captureFixture({ hang });
    const hostConfigBefore = { ...fixture.hostConfig };
    const controller = new AbortController();
    const pending = renderScreenshot(target, { x: 1, y: 1 }, controller.signal);
    await vi.waitFor(() => expect(fixture.media.getDisplayMedia).toHaveBeenCalledOnce());
    controller.abort();
    release();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(fixture.stops).toEqual(["video"]);
    expect(fixture.grabs).toBe(0);
    expect(fixture.media.setCaptureHandleConfig).not.toHaveBeenCalled();
    expect(fixture.hostConfig).toEqual(hostConfigBefore);
  });

  it("stops tracks and restores the widget when frame extraction fails", async () => {
    setupDom();
    const host = document.createElement("div");
    host.setAttribute("data-pinforth-widget", "");
    document.body.append(host);
    const target = selectable(document.createElement("section"));
    const fixture = captureFixture();
    setProperty(window, "ImageCapture", class {
      async grabFrame() { throw new DOMException("Frame failed", "UnknownError"); }
    });
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.failed);
    expect(fixture.stops).toEqual(["video"]);
    expect(host.style.display).toBe("");
  });

  it("rejects oversize encoded PNGs", async () => {
    setupDom();
    const target = selectable(document.createElement("section"));
    captureFixture();
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done, type) {
      encoded.push([this.width, this.height]);
      done(new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: type || "image/png" }));
    });
    await expect(renderScreenshot(target, { x: 1, y: 1 }, new AbortController().signal)).rejects.toThrow(SCREENSHOT_NOTICES.failed);
  });
});
