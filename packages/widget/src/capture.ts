import {
  sanitizeWidgetPageUrl, widgetElementTag, WIDGET_SELECTOR_LIMIT,
} from "../../shared/src/widget-privacy";
import type { IssueContext } from "./api";

/**
 * Reports carry an element's position, never its text or value, so form fields
 * can be picked. Only regions the website marked private are off limits.
 */
const UNPICKABLE = "[data-pinforth-private], script, style, template";

/** Pixels do show text and values, so these are kept out of screenshots. */
export const SCREENSHOT_PROTECTED = [
  "[data-pinforth-private]", "form", "input", "textarea", "select", "option",
  "[contenteditable]", '[role="textbox"]', '[role="combobox"]',
  "button[type=submit]", "output", "script", "style", "template",
].join(", ");

const clip = (value: string, max: number) => value.slice(0, max);
const LIMITS = { userAgent: 512, language: 35, platform: 50 };

/** Pick light-DOM elements only. A shadow host can still serve as an anchor. */
export function isReportableElement(element: Element): boolean {
  const page = element.ownerDocument;
  return element.getRootNode() === page && element !== page.documentElement &&
    element !== page.body && !element.closest(UNPICKABLE);
}

/** Chrome can't crop a capture to text laid out inside a line, such as most links. */
export function isInlineText(element: Element): boolean {
  return !element.matches("svg, img, video, canvas, audio") && getComputedStyle(element).display === "inline";
}

export function buildSelector(element: Element): string | undefined {
  if (!isReportableElement(element)) return undefined;
  const positions: string[] = [];
  for (let node = element; node.parentElement; node = node.parentElement) {
    let index = 1;
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
    positions.push(" > :nth-child(" + index + ")");
  }
  const selector = ":root" + positions.reverse().join("");
  return selector.length <= WIDGET_SELECTOR_LIMIT ? selector : undefined;
}

export function reportablePageUrl(href: string, page: Document = document): string {
  const url = sanitizeWidgetPageUrl(href) ?? "";
  if (url && (page.body?.hasAttribute("data-pinforth-private") ||
    page.documentElement.hasAttribute("data-pinforth-private"))) return new URL(url).origin + "/";
  return url;
}

export const describeElement = (element: Element) => widgetElementTag(element.tagName);

const INTERACTIVE_CONTROLS = [
  "a[href]", "button", "select", "summary", '[role="button"]', '[role="link"]', '[role="menuitem"]',
  '[role="tab"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="option"]',
].join(", ");

/**
 * Point at meaningful elements: an icon or decorative child inside a control
 * reports the control, and vector internals report their standalone graphic,
 * while standalone images and meaningful elements remain selectable.
 */
export function normalizePickTarget(element: Element): Element | null {
  if (!isReportableElement(element)) return null;
  let target = element;
  const graphic = target.closest("svg, math");
  if (graphic && graphic !== target) target = graphic;
  const control = target.closest(INTERACTIVE_CONTROLS);
  if (control && isReportableElement(control)) target = control;
  return isReportableElement(target) ? target : null;
}

const round = (value: number) => Math.round(value * 100) / 100;

export function captureContext(element: Element | null, win: Window = window): IssueContext {
  const scroll = { x: round(win.scrollX), y: round(win.scrollY) };
  const nav = win.navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform;

  const context: IssueContext = {
    viewport: {
      width: Math.max(1, win.innerWidth),
      height: Math.max(1, win.innerHeight),
      devicePixelRatio: win.devicePixelRatio > 0 ? win.devicePixelRatio : 1,
    },
    scroll,
    browser: {
      ...(nav.userAgent ? { userAgent: clip(nav.userAgent, LIMITS.userAgent) } : {}),
      ...(nav.language ? { language: clip(nav.language, LIMITS.language) } : {}),
      ...(platform ? { platform: clip(platform, LIMITS.platform) } : {}),
    },
    timestamp: new Date().toISOString(),
  };

  if (!element || !isReportableElement(element)) return context;

  const selector = buildSelector(element);
  const rect = element.getBoundingClientRect();
  return {
    ...context,
    // Too deeply nested for a locator: the tag and position still help.
    ...(selector ? { selector } : {}),
    element: {
      tagName: widgetElementTag(element.tagName),
      boundingBox: {
        top: round(rect.top + scroll.y),
        left: round(rect.left + scroll.x),
        width: round(rect.width),
        height: round(rect.height),
      },
    },
  };
}
