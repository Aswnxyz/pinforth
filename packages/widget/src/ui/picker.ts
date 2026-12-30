import { describeElement, isReportableElement, normalizePickTarget } from "../capture";
import { h, raise } from "./dom";

/**
 * Pick mode: hovering highlights an element, clicking (or tapping) picks it,
 * Esc cancels. While picking, the website's own clicks, links and handlers
 * are held back so choosing an element never also triggers it.
 */
export interface Picker {
  stop: () => void;
}

const BLOCKED_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "contextmenu", "submit"];

export function startPicker({
  layer,
  isOwn,
  onPick,
  onCancel,
  onPage,
}: {
  /** Inside the widget's shadow root, where the highlight and banner go. */
  layer: HTMLElement;
  /** True for the widget's own host, which can't be picked. */
  isOwn: (element: Element) => boolean;
  onPick: (element: Element, point: { x: number; y: number }) => void;
  onCancel: () => void;
  onPage: () => void;
}): Picker {
  const label = h("span", { className: "highlight-label" });
  const highlight = h("div", { className: "highlight", popover: "manual", "aria-hidden": "true" }, label);
  const cancel = h("button", { type: "button" }, "Cancel");
  const wholePage = h("button", { type: "button" }, "Whole page");
  const instructions = h("span", {}, "Tap or click an element to report it.");
  const banner = h(
    "div",
    { className: "banner", popover: "manual", role: "status" },
    instructions,
    wholePage,
    cancel,
  );
  layer.append(highlight, banner);
  raise(highlight);
  raise(banner);

  let current: Element | null = null;
  let pressed: Element | null = null;

  function targetAt(x: number, y: number): Element | null {
    const element = document.elementFromPoint(x, y);
    if (!element || isOwn(element)) return null;
    return normalizePickTarget(element);
  }

  function show(element: Element | null) {
    if (element && !isReportableElement(element)) element = null;
    current = element;
    if (!element) {
      highlight.style.display = "none";
      return;
    }
    const rect = element.getBoundingClientRect();
    Object.assign(highlight.style, {
      display: "block",
      top: `${rect.top}px`,
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    label.textContent = describeElement(element);
  }

  function onMove(event: PointerEvent) {
    if (event.target instanceof Element && isOwn(event.target)) return;
    show(targetAt(event.clientX, event.clientY));
  }

  function onBlocked(event: Event) {
    // The widget's own buttons (Cancel) keep working.
    if (event.target instanceof Element && isOwn(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();

    const choose = (element: Element, { clientX, clientY }: MouseEvent) => {
      if (stopped) return;
      stop();
      onPick(element, { x: clientX, y: clientY });
    };

    if (event.type === "click" && event instanceof MouseEvent) {
      const element = targetAt(event.clientX, event.clientY);
      if (element) {
        choose(element, event);
      } else {
        instructions.textContent = "Choose another element or report the whole page.";
      }
    } else if (event.type === "pointerdown" && event instanceof PointerEvent) {
      // Touch has no hover: show what the tap is about to pick.
      pressed = targetAt(event.clientX, event.clientY);
      show(pressed);
    } else if (event.type === "pointerup" && event instanceof PointerEvent && event.button === 0) {
      // Browsers send no click for a disabled control, so its press stands in.
      const element = targetAt(event.clientX, event.clientY);
      if (element && element === pressed && element.matches(":disabled")) window.setTimeout(() => choose(element, event), 50);
    }
  }

  function onKey(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stop();
    onCancel();
  }

  function onScroll() {
    if (current) show(current);
  }

  wholePage.addEventListener("click", () => {
    stop();
    onPage();
  });

  cancel.addEventListener("click", () => {
    stop();
    onCancel();
  });

  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("scroll", onScroll, true);
  for (const type of BLOCKED_EVENTS) window.addEventListener(type, onBlocked, true);

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onScroll, true);
    for (const type of BLOCKED_EVENTS) window.removeEventListener(type, onBlocked, true);
    highlight.remove();
    banner.remove();
  }

  cancel.focus();
  return { stop };
}
