import { isReportableElement, PRIVATE_ELEMENTS } from "./capture";
import { SCREENSHOT_NOTICES } from "./screenshot-loader";
import type { ScreenshotRenderer, ScreenshotScript, ScreenshotWarning } from "./screenshot-loader";

const MAX_EDGE = 960;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_NODES = 15000;
const SCAN_MS = 400;
const OWN = "[data-pinforth-widget]";

type Box = { left: number; top: number; right: number; bottom: number };
type CropTargetLike = unknown;
type CropTargetCtor = { fromElement(element: Element): Promise<CropTargetLike> };
type CaptureTrack = MediaStreamTrack & {
  cropTo?: (target: CropTargetLike) => Promise<void>;
};
type ImageCaptureCtor = new (track: MediaStreamTrack) => { grabFrame(): Promise<ImageBitmap> };

/**
 * The element's position on screen and in the document. Browser chrome —
 * for example the tab-sharing banner Edge shows while a current-tab capture
 * is granted — resizes the viewport and can clamp scrolling, which changes
 * only one of the two. A genuine change to the element moves both.
 */
type SelectionState = {
  rect: Box;
  documentBox: Box;
};

const intersects = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

const intersect = (a: Box, b: Box): Box | null => {
  const box = {
    left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom),
  };
  return box.left < box.right && box.top < box.bottom ? box : null;
};

const contains = (outer: Box, inner: Box) =>
  inner.left >= outer.left - 0.5 && inner.top >= outer.top - 0.5 &&
  inner.right <= outer.right + 0.5 && inner.bottom <= outer.bottom + 0.5;

const sameBox = (a: Box, b: Box) =>
  Math.abs(a.left - b.left) <= 0.5 && Math.abs(a.top - b.top) <= 0.5 &&
  Math.abs(a.right - b.right) <= 0.5 && Math.abs(a.bottom - b.bottom) <= 0.5;

const sameSelection = (a: SelectionState, b: SelectionState) =>
  sameBox(a.rect, b.rect) || sameBox(a.documentBox, b.documentBox);

function visibleViewport(): Box {
  const viewport = window.visualViewport;
  const left = Math.max(0, viewport?.offsetLeft ?? 0);
  const top = Math.max(0, viewport?.offsetTop ?? 0);
  return {
    left, top,
    right: Math.min(window.innerWidth, left + (viewport?.width ?? window.innerWidth)),
    bottom: Math.min(window.innerHeight, top + (viewport?.height ?? window.innerHeight)),
  };
}

/** A selection is only meaningful while it is actually painted on screen. */
function assertVisible(element: Element): void {
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" ||
    style.contentVisibility === "hidden" || Number(style.opacity) <= 0) {
    throw new Error(SCREENSHOT_NOTICES.unavailable);
  }
  let opacity = 1;
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const computed = getComputedStyle(ancestor);
    if (computed.display === "none" || computed.visibility === "hidden" || computed.visibility === "collapse" ||
      computed.contentVisibility === "hidden") {
      throw new Error(SCREENSHOT_NOTICES.unavailable);
    }
    const value = Number(computed.opacity);
    if (Number.isFinite(value)) opacity *= Math.min(Math.max(value, 0), 1);
  }
  if (opacity <= 0) throw new Error(SCREENSHOT_NOTICES.unavailable);
}

function intersectsBox(element: Element, region: Box): boolean {
  for (const rect of Array.from(element.getClientRects())) {
    if (rect.width > 0 && rect.height > 0 && intersects(rect, region)) return true;
  }
  return false;
}

function intersectsText(node: Text, region: Box): boolean {
  if (!node.data.trim()) return false;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, node.data.length);
  for (const rect of Array.from(range.getClientRects())) {
    if (rect.width > 0 && rect.height > 0 && intersects(rect, region)) return true;
  }
  const bounds = range.getBoundingClientRect();
  return bounds.width > 0 && bounds.height > 0 && intersects(bounds, region);
}

function isProtected(element: Element, style: CSSStyleDeclaration): boolean {
  if (element.matches(PRIVATE_ELEMENTS)) return true;
  const security = style.getPropertyValue("-webkit-text-security");
  return Boolean(security && security !== "none");
}

/**
 * Generated content cannot be measured reliably from script. If a rendered
 * protected element or subtree could paint pseudo-elements, exclusion cannot
 * be established safely, so capture is refused.
 */
function hasGeneratedContent(element: Element): boolean {
  for (const pseudo of ["::before", "::after"]) {
    let content: string | undefined;
    try {
      content = getComputedStyle(element, pseudo).content;
    } catch {
      return true;
    }
    if (typeof content !== "string") return true;
    const value = content.trim();
    // Empty strings still generate a pseudo-element box that can paint a
    // background, border or positioned overlay outside the element's box.
    if (value !== "none" && value !== "normal") return true;
  }
  return false;
}

type ScanItem = {
  node: Node;
  protectedAncestor: boolean;
  hidden: boolean;
  opacity: number;
  visibilityHidden: boolean;
};

/**
 * Refuse native capture when a visible iframe or known private, editable or
 * form content intersects the region. Whole marked subtrees are protected
 * through the composed tree (open shadow roots and slots), including descendants whose
 * ancestors have no box of their own or lie outside the crop. Native pixels
 * cannot be selectively redacted, so this fails closed before the browser
 * prompt, immediately before frame extraction, and before accepting an image.
 */
function assertRegionSafe(region: Box, signal: AbortSignal): void {
  const started = performance.now();
  let visited = 0;
  const tick = (counted: boolean) => {
    if (signal.aborted) throw new Error("Screenshot cancelled");
    if (counted && ++visited > MAX_SCAN_NODES) throw new Error(SCREENSHOT_NOTICES.unverified);
    if (performance.now() - started > SCAN_MS) throw new Error(SCREENSHOT_NOTICES.unverified);
  };
  const stack: ScanItem[] = [];
  const push = (
    nodes: Iterable<Node>,
    protectedAncestor: boolean,
    hidden: boolean,
    opacity: number,
    visibilityHidden: boolean,
  ) => {
    const list = Array.from(nodes);
    for (let index = list.length - 1; index >= 0; index--) {
      const node = list[index];
      if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE) {
        stack.push({ node, protectedAncestor, hidden, opacity, visibilityHidden });
      }
    }
  };
  const document = window.document;
  push(document.childNodes, false, false, 1, false);

  while (stack.length) {
    const item = stack.pop()!;
    if (item.hidden) continue;
    if (item.node.nodeType === Node.TEXT_NODE) {
      tick(false);
      if (item.protectedAncestor && !item.visibilityHidden &&
        intersectsText(item.node as Text, region)) {
        throw new Error(SCREENSHOT_NOTICES.private);
      }
      continue;
    }
    const element = item.node as Element;
    tick(true);
    if (element.matches(OWN)) continue;
    const style = getComputedStyle(element);
    if (style.display === "none") continue;
    const parsedOpacity = Number(style.opacity);
    const opacity = item.opacity * (Number.isFinite(parsedOpacity) ? Math.min(Math.max(parsedOpacity, 0), 1) : 1);
    if (opacity <= 0) continue;
    const visible = style.visibility !== "hidden" && style.visibility !== "collapse";
    // Embedded documents can paint into the crop independently of the parent DOM.
    if (element.localName === "iframe" && visible && intersectsBox(element, region)) {
      throw new Error(SCREENSHOT_NOTICES.embeddedFrame);
    }
    const protectedHere = item.protectedAncestor || isProtected(element, style);
    if (protectedHere && ((visible && intersectsBox(element, region)) || hasGeneratedContent(element))) {
      throw new Error(SCREENSHOT_NOTICES.private);
    }
    // The element's own box may still paint; only its contents are skipped.
    if (style.contentVisibility === "hidden") continue;
    let children: Iterable<Node>;
    if (element.localName === "slot" && typeof (element as HTMLSlotElement).assignedNodes === "function") {
      let assigned: Node[] = [];
      try {
        assigned = (element as HTMLSlotElement).assignedNodes({ flatten: true });
      } catch {
        throw new Error(SCREENSHOT_NOTICES.unverified);
      }
      children = assigned.length ? assigned : element.childNodes;
    } else if (element.shadowRoot) {
      children = element.shadowRoot.childNodes;
    } else {
      children = element.childNodes;
    }
    push(children, protectedHere, false, opacity, !visible);
  }
}

function nextFrame(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Screenshot cancelled"));
    // A wrong-tab selection can hide this tab while capture is in flight.
    // Animation frames pause in hidden tabs, so resolve immediately there.
    if (document.visibilityState === "hidden") return resolve();
    let frame = 0;
    let timer = 0;
    let settled = false;
    const cleanup = () => {
      if (frame) cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Screenshot cancelled"));
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") finish();
    };
    frame = requestAnimationFrame(finish);
    timer = window.setTimeout(finish, 100);
    signal.addEventListener("abort", onAbort, { once: true });
    document.addEventListener("visibilitychange", onVisibility);
  });
}

function hideWidget(): () => void {
  const host = document.querySelector<HTMLElement>(OWN);
  if (!host) return () => {};
  // display:none hides the shadow tree too; the widget's `all: initial` resets
  // inherited visibility. The dock is fixed, so removing it does not reflow.
  const previous = host.style.getPropertyValue("display");
  const priority = host.style.getPropertyPriority("display");
  host.style.setProperty("display", "none", "important");
  return () => {
    if (previous) host.style.setProperty("display", previous, priority);
    else host.style.removeProperty("display");
  };
}

function mapError(error: unknown): Error {
  if (error instanceof Error && (Object.values(SCREENSHOT_NOTICES) as readonly string[]).includes(error.message)) return error;
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError" ||
      error.name === "AbortError" || error.name === "NotFoundError") {
      return new Error(SCREENSHOT_NOTICES.denied);
    }
    if (error.name === "NotSupportedError") return new Error(SCREENSHOT_NOTICES.unsupported);
  }
  return new Error(SCREENSHOT_NOTICES.failed);
}

function readSelection(element: Element, signal: AbortSignal): SelectionState {
  if (signal.aborted || !element.isConnected || !isReportableElement(element)) {
    throw new Error(SCREENSHOT_NOTICES.unavailable);
  }
  assertVisible(element);
  const viewport = visibleViewport();
  const bounds = element.getBoundingClientRect();
  const rect = { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom };
  const region = intersect(rect, viewport);
  if (!region) throw new Error(SCREENSHOT_NOTICES.unavailable);
  assertRegionSafe(region, signal);
  const scrollX = window.scrollX;
  const scrollY = window.scrollY;
  return {
    rect,
    documentBox: {
      left: rect.left + scrollX,
      top: rect.top + scrollY,
      right: rect.right + scrollX,
      bottom: rect.bottom + scrollY,
    },
  };
}

function validateSelection(element: Element, signal: AbortSignal, baseline: SelectionState): SelectionState {
  const current = readSelection(element, signal);
  if (!sameSelection(current, baseline)) throw new Error(SCREENSHOT_NOTICES.changed);
  return current;
}

async function grabFrame(
  stream: MediaStream,
  track: MediaStreamTrack,
  signal: AbortSignal,
  validate: () => void,
): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  const Capture = (window as unknown as { ImageCapture?: ImageCaptureCtor }).ImageCapture;
  if (typeof Capture === "function") {
    const capture = new Capture(track);
    let lastError: unknown;
    // A freshly cropped track can reject the first grabFrame() requests before
    // its initial frame is ready. Retry briefly, then still take one frame.
    for (let attempt = 0; attempt < 15; attempt++) {
      if (signal.aborted) throw new Error("Screenshot cancelled");
      validate();
      try {
        const bitmap = await capture.grabFrame();
        if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
          return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() };
        }
      } catch (error) {
        lastError = error;
      }
      await nextFrame(signal);
    }
    throw lastError instanceof Error ? lastError : new Error("Screenshot frame unavailable");
  }
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  try {
    validate();
    await video.play();
    for (let i = 0; i < 60 && (!video.videoWidth || !video.videoHeight); i++) await nextFrame(signal);
    if (!video.videoWidth || !video.videoHeight) throw new Error("Screenshot frame unavailable");
    validate();
    // Copy the single frame before tracks are stopped.
    const copy = document.createElement("canvas");
    copy.width = video.videoWidth;
    copy.height = video.videoHeight;
    const context = copy.getContext("2d", { alpha: false });
    if (!context) throw new Error("Canvas unavailable");
    context.drawImage(video, 0, 0);
    return { source: copy, width: copy.width, height: copy.height, close: () => {} };
  } finally {
    video.pause();
    video.srcObject = null;
  }
}

export const renderScreenshot: ScreenshotRenderer = async (element, _point, signal) => {
  if (signal.aborted) throw new Error("Screenshot cancelled");
  if (!isReportableElement(element)) throw new Error(SCREENSHOT_NOTICES.unavailable);

  // Capture only actual visible pixels from the current browser tab. No DOM
  // reconstruction is attempted, so hidden text and closed shadow content can
  // never be read back into the image. Host-owned capture integration settings
  // are never read, configured or reset.
  const media = navigator.mediaDevices;
  const Crop = (window as unknown as { CropTarget?: CropTargetCtor }).CropTarget;
  if (typeof window.isSecureContext === "boolean" && !window.isSecureContext) {
    throw new Error(SCREENSHOT_NOTICES.insecure);
  }
  if (!media || typeof media.getDisplayMedia !== "function" || typeof Crop?.fromElement !== "function") {
    throw new Error(SCREENSHOT_NOTICES.unsupported);
  }

  // Fail before prompting when the selection already contains protected content.
  const baseline = readSelection(element, signal);

  // The script runs in the website, not the widget's shadow root. Its own
  // element must be visible to be captured, so picker excludes it upstream.
  let stream: MediaStream | null = null;
  let releaseWidget: (() => void) | null = null;
  let frame: { source: CanvasImageSource; width: number; height: number; close: () => void } | null = null;
  let observer: MutationObserver | null = null;
  const observedChanges: MutationRecord[] = [];
  const stopObserving = () => {
    if (!observer) return;
    observedChanges.push(...observer.takeRecords());
    observer.disconnect();
    observer = null;
  };
  const canvas = document.createElement("canvas");
  const stopStream = () => {
    if (!stream) return;
    const active = stream;
    stream = null;
    for (const track of active.getTracks()) track.stop();
  };
  const validate = () => validateSelection(element, signal, baseline);

  try {
    // Resolve the crop target before prompting so an invalid region fails early.
    let cropTarget: CropTargetLike;
    try {
      cropTarget = await Crop.fromElement(element);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotSupportedError") {
        throw new Error(SCREENSHOT_NOTICES.unsupported);
      }
      throw error;
    }
    if (signal.aborted) throw new Error("Screenshot cancelled");
    const options = {
      video: { displaySurface: "browser" },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
      monitorTypeSurfaces: "exclude",
      systemAudio: "exclude",
      windowAudio: "exclude",
    } as DisplayMediaStreamOptions;
    const captured = await media.getDisplayMedia(options);
    if (signal.aborted) {
      for (const track of captured.getTracks()) track.stop();
      throw new Error("Screenshot cancelled");
    }
    stream = captured;
    signal.addEventListener("abort", stopStream, { once: true });

    const tracks = captured.getVideoTracks();
    const track = tracks[0] as CaptureTrack | undefined;
    if (captured.getAudioTracks().length > 0 || captured.getTracks().length !== 1 ||
      tracks.length !== 1 || !track) {
      throw new Error(SCREENSHOT_NOTICES.failed);
    }
    const settings = track.getSettings() as MediaTrackSettings & { displaySurface?: string };
    if (settings.displaySurface !== "browser") throw new Error(SCREENSHOT_NOTICES.wrongSource);
    if (typeof track.cropTo !== "function") throw new Error(SCREENSHOT_NOTICES.unsupported);
    if (track.readyState !== "live") throw new Error(SCREENSHOT_NOTICES.failed);

    // Layout and protected content may have changed while the permission prompt
    // was open. Recheck against the initial layout, hide the widget UI from the
    // pixels, then recheck again before cropping.
    validate();
    releaseWidget = hideWidget();
    await nextFrame(signal);
    await nextFrame(signal);
    validate();

    if (typeof MutationObserver === "function" && document.documentElement) {
      observer = new MutationObserver((records) => { observedChanges.push(...records); });
      observer.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true, characterData: true,
      });
    }
    try {
      await track.cropTo(cropTarget);
    } catch (error) {
      if (error instanceof Error && (Object.values(SCREENSHOT_NOTICES) as readonly string[]).includes(error.message)) throw error;
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        // Region Capture rejects a CropTarget from the current document when
        // the track belongs to another tab or surface.
        throw new Error(SCREENSHOT_NOTICES.wrongSource);
      }
      if (error instanceof DOMException && error.name === "NotSupportedError") {
        throw new Error(SCREENSHOT_NOTICES.unsupported);
      }
      throw error;
    }
    if (signal.aborted) throw new Error("Screenshot cancelled");
    validate();
    frame = await grabFrame(captured, track, signal, validate);
    // Exactly one frame is taken; stop every track before any further work.
    stopStream();
    stopObserving();
    // Discard the frame if layout changed or protected content appeared while
    // cropping or extracting it.
    validate();
    if (observedChanges.length > 0) throw new Error(SCREENSHOT_NOTICES.changed);
    if (signal.aborted) throw new Error("Screenshot cancelled");

    const scale = Math.min(1, MAX_EDGE / Math.max(frame.width, frame.height));
    const width = Math.max(1, Math.round(frame.width * scale));
    const height = Math.max(1, Math.round(frame.height * scale));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Canvas unavailable");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.drawImage(frame.source, 0, 0, width, height);
    // Keep the selected boundary marked without reconstructing any page content.
    context.strokeStyle = "#fff";
    context.lineWidth = 5;
    context.strokeRect(2.5, 2.5, Math.max(0, width - 5), Math.max(0, height - 5));
    context.strokeStyle = "#d44913";
    context.lineWidth = 3;
    context.strokeRect(1.5, 1.5, Math.max(0, width - 3), Math.max(0, height - 3));

    const blob = await new Promise<Blob | null>((resolve) => {
      const cancel = () => resolve(null);
      signal.addEventListener("abort", cancel, { once: true });
      canvas.toBlob((image) => {
        signal.removeEventListener("abort", cancel);
        resolve(image);
      }, "image/png");
    });
    if (signal.aborted || !blob || !blob.size || blob.size > MAX_BYTES) throw new Error("Screenshot encoding failed");

    const preview = document.createElement("canvas");
    const previewScale = Math.min(1, 480 / Math.max(width, height));
    preview.width = Math.max(1, Math.floor(width * previewScale));
    preview.height = Math.max(1, Math.floor(height * previewScale));
    const previewContext = preview.getContext("2d");
    if (!previewContext) throw new Error("Screenshot preview unavailable");
    previewContext.drawImage(canvas, 0, 0, preview.width, preview.height);
    preview.setAttribute("role", "img");
    preview.setAttribute("aria-label", "Selected-area screenshot");

    const warnings: ScreenshotWarning[] = [];
    const partial = !contains(visibleViewport(), element.getBoundingClientRect());
    if (partial) warnings.push({ code: "partial", message: SCREENSHOT_NOTICES.partialWarning });
    return { blob, preview, warnings, partial };
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.message === "Screenshot cancelled")) {
      throw new Error("Screenshot cancelled");
    }
    throw mapError(error);
  } finally {
    signal.removeEventListener("abort", stopStream);
    stopObserving();
    stopStream();
    frame?.close();
    releaseWidget?.();
    canvas.width = 0;
    canvas.height = 0;
  }
};

const script = document.currentScript as ScreenshotScript | null;
if (script) script.pinforthCapture = renderScreenshot;
