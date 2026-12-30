import { isInlineText, isReportableElement, SCREENSHOT_PROTECTED } from "./capture";
import { SCREENSHOT_NOTICES } from "./screenshot-loader";
import type { ScreenshotRenderer, ScreenshotScript, ScreenshotWarning } from "./screenshot-loader";

const MAX_EDGE = 960;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_NODES = 50000;
const SCAN_MS = 400;
/** Chrome can take two seconds to give up on one frame, with the widget hidden meanwhile. */
const GRAB_MS = 4000;
/** Other documents, which this page's script can't check for private content. */
const EMBEDDED = "iframe, frame, object, embed, fencedframe, portal";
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
  /** The part of the element inside the visible viewport: what gets captured. */
  region: Box;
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
  if (element.matches(SCREENSHOT_PROTECTED)) return true;
  const security = style.getPropertyValue("-webkit-text-security");
  return Boolean(security && security !== "none");
}

const lengths = (value: string, unit = "px") =>
  Array.from(value.matchAll(new RegExp("(-?[\\d.]+(?:e[+-]?\\d+)?)" + unit, "gi")), (match) => Number(match[1]));
const total = (values: number[]) => values.reduce((sum, value) => sum + Math.abs(value), 0);
const reader = (style: CSSStyleDeclaration) => {
  const read = (property: string) => style.getPropertyValue(property) || "";
  return {
    read,
    isSet: (property: string) => !["", "none", "static", "auto", "normal"].includes(read(property)),
    px: (...properties: string[]) => total(properties.flatMap((property) => lengths(read(property)))),
  };
};

const composedParent = (element: Element): Element | null =>
  element.assignedSlot ?? element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null;

/** Styles that may or may not make an element the containing block of positioned descendants. */
const MAYBE_CONTAINING = ["transform", "translate", "scale", "rotate", "filter", "backdrop-filter", "perspective", "contain", "container-type", "will-change"];

/** Kept for one scan: forms with thousands of fields share the same ancestors. */
let scales = new WeakMap<Element, number>();

/** How much an element is scaled on screen, or NaN if it is rotated, stretched or otherwise bent. */
function scaleOf(element: Element | null): number {
  if (!element) return 1;
  const known = scales.get(element);
  if (known !== undefined) return known;
  const { read, isSet } = reader(getComputedStyle(element));
  const [a = 1, b = 0, c = 0, d = 1] = lengths(read("transform"), "");
  const [scale = 1, ...uneven] = lengths(read("scale"), "");
  const bent = read("transform").startsWith("matrix3d") || b || c || Math.abs(a - d) > 1e-6 || !(a * scale > 0) || uneven.length ||
    ["rotate", "perspective", "offset-path"].some(isSet) || !["", "1", "normal"].includes(read("zoom"));
  const result = bent ? NaN : a * scale * scaleOf(composedParent(element));
  scales.set(element, result);
  return result;
}

let ruler: CanvasRenderingContext2D | null = null;

/** The text a generated box shows. Null for images and anything else that can't be read. */
function generatedText(element: Element, content: string): string | null {
  const readable = content.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|attr\(\s*([\w-]+)\s*\)|counters?\([^)]*\)/g, (match, name) =>
    "\0" + (name ? element.getAttribute(name) ?? "" : /^["']/.test(match) ? match.slice(1, -1) : "0000").replace(/\0/g, "") + "\0");
  const parts = readable.split("\0");
  return parts.some((part, index) => index % 2 === 0 && part.replace(/[\s/]/g, "")) ? null : parts.filter((_, index) => index % 2).join("");
}

function textWidth(value: string, { font, textTransform }: CSSStyleDeclaration, { px }: ReturnType<typeof reader>): number {
  const spacing = value.length * px("letter-spacing", "word-spacing");
  ruler ??= document.createElement("canvas").getContext("2d");
  if (!font || typeof ruler?.measureText !== "function") return value.length * 1.5 * (px("font-size") || 16) + spacing;
  const wide = textTransform && textTransform !== "none" ? value.toUpperCase() : value;
  ruler.font = font;
  return Math.max(ruler.measureText(value).width, ruler.measureText(wide).width) + spacing;
}

/** How far generated text could run past its own box, in any direction. */
function textOverflow(value: string, style: CSSStyleDeclaration, styles: ReturnType<typeof reader>): number {
  if (!value.trim()) return 0;
  const { read, px } = styles;
  const border = read("box-sizing") === "border-box";
  const inner = (size: string, ...edges: string[]) => Math.max(0, px(size) - (border ? px(...edges) : 0));
  const width = inner("width", "padding-left", "padding-right", "border-left-width", "border-right-width");
  const height = inner("height", "padding-top", "padding-bottom", "border-top-width", "border-bottom-width");
  const needed = textWidth(value, style, styles);
  const line = px("line-height") || 2 * (px("font-size") || 16);
  const horizontal = !/^(vertical|sideways)/.test(read("writing-mode"));
  if (horizontal && needed <= width + 1 && !/[\n]|\\a/i.test(value)) return (px("line-height") || px("font-size")) <= height + 1 ? 0 : line;
  // Wrapping can't use more lines than this, nor more than one per character.
  return needed + line * Math.min(value.length, Math.ceil(2 * needed / Math.max(width, 1)) + 1);
}

/** The space a node's own children take up on screen, wherever its alignment pushed them. */
function contentsBox(node: Element): Box | null {
  const range = document.createRange();
  range.selectNodeContents(node);
  const box = range.getBoundingClientRect();
  return box.width || box.height ? box : null;
}

/**
 * Where an element's ::before or ::after could paint. Script can't measure
 * pseudo-elements, so this works it out from the computed style, erring on
 * the large side. Null means it could be anywhere: anything out of the
 * ordinary is refused rather than guessed at.
 */
function generatedBox(element: Element, style: CSSStyleDeclaration, opposite: string): Box | null {
  const styles = reader(style);
  const { read, isSet, px } = styles;
  const position = read("position");
  const absolute = position === "absolute";
  if (position === "fixed" || isSet("offset-path") || !["", "1", "normal"].includes(read("zoom"))) return null;

  let node: Element | null = element;
  for (; node; node = composedParent(node)) {
    if (!node.getClientRects().length) continue;
    const container = reader(getComputedStyle(node));
    if (!absolute || container.isSet("position")) break;
    if (MAYBE_CONTAINING.some(container.isSet)) return null;
  }
  if (!node) return null;
  const scale = scaleOf(node);
  if (!scale) return null;
  const rect = node.getBoundingClientRect();
  const parent = getComputedStyle(node);
  const inline = parent.display === "inline";

  const across = ["width", "padding-left", "padding-right", "border-left-width", "border-right-width"];
  const down = ["height", "padding-top", "padding-bottom", "border-top-width", "border-bottom-width"];
  let width = px(...across);
  let height = px(...down);
  // Glyphs, shadows, outlines and filters paint outside the box.
  let spill = 8 + px("box-shadow", "text-shadow", "filter", "text-indent");
  if (isSet("outline-style")) spill += px("outline-width", "outline-offset");

  const value = generatedText(element, style.content);
  if (style.display !== "inline") {
    if (value === null) return null;
    const overflow = textOverflow(value, style, styles);
    spill += overflow;
    width += overflow;
    height += overflow;
  } else if (value === null && inline) {
    return null;
  }
  // Text can be taller than its line.
  if (value?.trim()) spill += px("font-size") || 16;

  let box: Box;
  if (absolute) {
    if (node.scrollLeft || node.scrollTop) return null;
    // Wrapped inline text has a box per line, and the offsets start from one of them.
    const origins = Array.from(node.getClientRects());
    const lefts = origins.map((line) => line.left);
    const tops = origins.map((line) => line.top);
    const offset = (property: string) => lengths(read(property))[0] ?? 0;
    const x = (offset("left") + offset("margin-left")) * scale;
    const y = (offset("top") + offset("margin-top")) * scale;
    // The parent's own border shifts the origin by an amount this doesn't look up.
    const border = reader(parent).px("border-left-width", "border-top-width");
    box = {
      left: Math.min(...lefts) + x, top: Math.min(...tops) + y,
      right: Math.max(...lefts) + x + (width + border) * scale, bottom: Math.max(...tops) + y + (height + border) * scale,
    };
  } else {
    // In normal flow it is laid out inside the element, which it may overflow.
    const scrollWidth = (node.scrollWidth || 0) * scale;
    const scrollHeight = (node.scrollHeight || 0) * scale;
    box = {
      left: Math.min(rect.left, rect.right - scrollWidth), top: Math.min(rect.top, rect.bottom - scrollHeight),
      right: Math.max(rect.right, rect.left + scrollWidth), bottom: Math.max(rect.bottom, rect.top + scrollHeight),
    };
    if (position === "relative" || position === "sticky") spill += px("left", "top");
    if (inline && style.display !== "inline") spill += Math.max(width, height);
    // A float wider than its container can stick out on either side.
    else if (isSet("float")) spill += Math.max(0, width + px("margin-left", "margin-right") - rect.width / scale);
    spill += total(["top", "right", "bottom", "left"].flatMap((side) => lengths(read("margin-" + side))).filter((length) => length < 0));
    // Alignment can push contents out of the start or top, which scroll sizes leave out.
    if (/flex|grid/.test(parent.display) || reader(parent).isSet("align-content")) {
      const contents = contentsBox(node);
      const other = getComputedStyle(element, opposite);
      const sibling = ["none", "normal"].includes(other.content) ? null : reader(other);
      const gaps = reader(parent).px("column-gap", "row-gap");
      const allAcross = width + px("margin-left", "margin-right") + (sibling?.px(...across, "margin-left", "margin-right") ?? 0) + gaps;
      const allDown = height + px("margin-top", "margin-bottom") + (sibling?.px(...down, "margin-top", "margin-bottom") ?? 0) + gaps;
      const inside = !contents || contains(rect, contents);
      const row = /flex/.test(parent.display) && !parent.flexDirection.startsWith("column");
      const column = /flex/.test(parent.display) && !row;
      const fitsAcross = (column ? 0 : contents ? contents.right - contents.left : 0) + allAcross * scale <= rect.width + 1;
      const fitsDown = (row ? 0 : contents ? contents.bottom - contents.top : 0) + allDown * scale <= rect.height + 1;
      if (contents) {
        box = {
          left: Math.min(box.left, contents.left), top: Math.min(box.top, contents.top),
          right: Math.max(box.right, contents.right), bottom: Math.max(box.bottom, contents.bottom),
        };
      }
      if (!inside || !fitsAcross) spill += allAcross;
      if (!inside || !fitsDown) spill += allDown;
    }
  }

  const transform = read("transform");
  if (transform.startsWith("matrix3d")) return null;
  const [a = 1, b = 0, c = 0, d = 1, x = 0, y = 0] = lengths(transform, "");
  const [originX = 0, originY = 0] = lengths(read("transform-origin"));
  // Shrinking towards a point inside the box never leaves it.
  const shrinks = !b && !c && a >= 0 && a <= 1 && d >= 0 && d <= 1 &&
    originX >= 0 && originX <= width + 1 && originY >= 0 && originY <= height + 1;
  // Otherwise, how far a point can move relative to its distance from the transform's origin.
  const moved = (shrinks ? 1 : 1 + Math.max(Math.abs(a - 1) + Math.abs(c), Math.abs(b) + Math.abs(d - 1))) *
    (1 + Math.max(0, ...lengths(read("scale"), "").map((factor) => Math.abs(factor - 1)))) * (isSet("rotate") ? 3 : 1) - 1;
  spill += Math.abs(x) + Math.abs(y) + px("translate") + total(lengths(read("translate"), "%")) / 100 * (width + height) +
    moved * (width + height + px("transform-origin"));
  spill *= scale;
  return { left: box.left - spill, top: box.top - spill, right: box.right + spill, bottom: box.bottom + spill };
}

/** A list item's bullet or number paints beside its box, where it can't be measured. */
function markerReaches(element: Element, style: CSSStyleDeclaration, region: Box): boolean {
  const list = reader(style);
  const marker = getComputedStyle(element, "::marker");
  if (marker.content === "none" || list.read("list-style-position") === "inside") return false;
  const custom = marker.content !== "normal";
  const type = list.read("list-style-type");
  if (!custom && list.isSet("list-style-image")) return true;
  if (!custom && !list.isSet("list-style-type")) return false;
  const styles = reader(marker);
  const size = styles.px("font-size") || 16;
  const value = custom || /^["']/.test(type) ? generatedText(element, custom ? marker.content : type) : "";
  const scale = scaleOf(element);
  if (value === null || !scale) return true;
  const extent = (value ? textWidth(value, marker, styles) + size : size * (/^(disc|circle|square|disclosure)/.test(type) ? 1.5 : 3)) * scale;
  const rtl = list.read("direction") === "rtl";
  return Array.from(element.getClientRects()).some((rect) => intersects({
    left: rect.left - (rtl ? 0 : extent), top: rect.top - size * scale,
    right: rect.right + (rtl ? extent : 0), bottom: rect.bottom + size * scale,
  }, region));
}

/** Whether a protected element's ::before or ::after could paint inside the region. */
function generatedContentReaches(element: Element, region: Box): boolean {
  for (const pseudo of ["::before", "::after"]) {
    let style: CSSStyleDeclaration;
    try {
      style = getComputedStyle(element, pseudo);
    } catch {
      return true;
    }
    if (typeof style.content !== "string") return true;
    // Empty strings still generate a box that can paint a background, border
    // or positioned overlay outside the element's own box.
    if (["none", "normal"].includes(style.content.trim())) continue;
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
    const box = generatedBox(element, style, pseudo === "::before" ? "::after" : "::before");
    if (!box || intersects(box, region)) return true;
  }
  return false;
}

/**
 * Whether a change made while the frame was taken could have put something in
 * it that the checks before and after couldn't see. Changes elsewhere on the
 * page (a clock, a carousel, analytics) are taken to be harmless.
 */
function couldAffect(record: MutationRecord, region: Box): boolean {
  const watched = SCREENSHOT_PROTECTED + ", " + EMBEDDED;
  const involvesWatched = (element: Element) => Boolean(element.closest(watched) || element.querySelector(watched));
  const target = record.target instanceof Element ? record.target : record.target.parentElement;
  // Editing a stylesheet's text can move anything, so this covers text changes too.
  if (target?.closest(watched)) return true;
  if (record.type === "characterData" || !target) return false;
  if (record.type === "attributes") {
    return record.attributeName === "data-pinforth-private" || involvesWatched(target) || intersectsBox(target, region);
  }
  const elements = (nodes: NodeList) => Array.from(nodes).filter((node): node is Element => node instanceof Element);
  const added = elements(record.addedNodes);
  const removed = elements(record.removedNodes);
  if (!added.length && !removed.length) return false;
  // A removed element has no box left to measure, so its parent's stands in.
  return [...added, ...removed].some(involvesWatched) || added.some((element) => intersectsBox(element, region)) ||
    (removed.length > 0 && intersectsBox(target, region));
}

/**
 * A frame larger than the region on this screen, or shaped like the whole page
 * area instead, shows more than the reviewer picked. A smaller frame is fine:
 * Chrome usually leaves out what a scrolling or clipping parent hides. A few
 * pixels allow for rounding.
 */
function frameMatches(frame: { width: number; height: number }, region: Box): boolean {
  const width = region.right - region.left;
  const height = region.bottom - region.top;
  const scaleX = frame.width / width;
  const scaleY = frame.height / height;
  const largest = (window.devicePixelRatio || 1) * (window.visualViewport?.scale || 1) * 1.05;
  if (frame.width > width * largest + 4 || frame.height > height * largest + 4) return false;
  const regionShaped = Math.abs(frame.width - width * scaleY) <= 4 * Math.max(1, scaleY) ||
    Math.abs(frame.height - height * scaleX) <= 4 * Math.max(1, scaleX);
  const pageShaped = Math.abs(frame.width / frame.height / (window.innerWidth / window.innerHeight) - 1) < 0.01;
  return regionShaped || !pageShaped;
}

type ScanItem = {
  node: Node;
  protectedAncestor: boolean;
  opacity: number;
  visibilityHidden: boolean;
};

/**
 * Refuse native capture when a visible embedded document or known private, editable or
 * form content intersects the region. Whole marked subtrees are protected
 * through the composed tree (open shadow roots and slots), including descendants whose
 * ancestors have no box of their own or lie outside the crop. Native pixels
 * cannot be selectively redacted, so this fails closed before the browser
 * prompt, immediately before frame extraction, and before accepting an image.
 */
function assertRegionSafe(region: Box, signal: AbortSignal): void {
  const started = performance.now();
  scales = new WeakMap();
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
    opacity: number,
    visibilityHidden: boolean,
  ) => {
    const list = Array.from(nodes);
    for (let index = list.length - 1; index >= 0; index--) {
      const node = list[index];
      if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE) {
        stack.push({ node, protectedAncestor, opacity, visibilityHidden });
      }
    }
  };
  const document = window.document;
  push(document.childNodes, false, 1, false);

  while (stack.length) {
    const item = stack.pop()!;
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
    if (element.matches(OWN) && element.getRootNode() === document) continue; // Hidden for the frame by hideWidget.
    const style = getComputedStyle(element);
    if (style.display === "none") continue;
    const parsedOpacity = Number(style.opacity);
    const opacity = item.opacity * (Number.isFinite(parsedOpacity) ? Math.min(Math.max(parsedOpacity, 0), 1) : 1);
    if (opacity <= 0) continue;
    const visible = style.visibility !== "hidden" && style.visibility !== "collapse";
    // Embedded documents can paint into the crop independently of the parent DOM.
    if (element.matches(EMBEDDED) && visible && intersectsBox(element, region)) {
      throw new Error(SCREENSHOT_NOTICES.embeddedFrame);
    }
    const protectedHere = item.protectedAncestor || isProtected(element, style);
    if (protectedHere && ((visible && (intersectsBox(element, region) || (style.display.includes("list-item") && markerReaches(element, style, region)))) ||
      generatedContentReaches(element, region))) {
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
    push(children, protectedHere, opacity, !visible);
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
  // Everything the safety scan skips must be hidden, so a page element that
  // borrows the widget's attribute can't slip into the frame unchecked.
  // display:none hides the shadow tree too; the widget's `all: initial` resets
  // inherited visibility. The dock is fixed, so removing it does not reflow.
  const restore = Array.from(document.querySelectorAll<HTMLElement>(OWN), (host) => {
    const previous = host.style.getPropertyValue("display");
    const priority = host.style.getPropertyPriority("display");
    host.style.setProperty("display", "none", "important");
    return () => {
      if (previous) host.style.setProperty("display", previous, priority);
      else host.style.removeProperty("display");
    };
  });
  return () => restore.forEach((undo) => undo());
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
    region,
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
    const started = performance.now();
    for (let attempt = 0; attempt < 15 && performance.now() - started < GRAB_MS; attempt++) {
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
  if (isInlineText(element)) throw new Error(SCREENSHOT_NOTICES.inline);

  // Capture only actual visible pixels from the current browser tab, so text
  // that isn't painted never reaches the image. Whatever a closed shadow root
  // paints does: script can't inspect it, so the reviewer's preview is the
  // check. Host-owned capture integration settings are never read or changed.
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
    const { region } = validate();
    if (observedChanges.some((record) => couldAffect(record, region))) throw new Error(SCREENSHOT_NOTICES.changed);
    if (!frameMatches(frame, region)) throw new Error(SCREENSHOT_NOTICES.failed);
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
