import type { FieldName } from "../api";
import { h, uid } from "./dom";

export const DESCRIPTION_MAX = 10000;

const CLOSE_ICON = "M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.75.75 0 1 1 1.06 1.06L9.06 8l3.22 3.22a.75.75 0 1 1-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 0 1-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z";
export const PIN_ICON = "M8 1a5 5 0 0 0-5 5c0 3.5 5 9 5 9s5-5.5 5-9a5 5 0 0 0-5-5Zm0 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4Z";

export function icon(path: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(ns, "path");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
}

export function header(title: string, subtitle: string | null, onClose: () => void, titleId: string) {
  return h(
    "div",
    { className: "head" },
    h("div", {}, h("h2", { className: "title", id: titleId }, title), subtitle ? h("p", { className: "sub" }, subtitle) : null),
    h("button", { type: "button", className: "icon-btn", "aria-label": "Close feedback", onClick: onClose }, icon(CLOSE_ICON)),
  );
}

export function alert(message: string | null) {
  return message ? h("p", { className: "alert", role: "alert" }, message) : null;
}

export interface Draft {
  description: string;
}

export const EMPTY_DRAFT: Draft = { description: "" };

export function validateDraft(draft: Draft): Partial<Record<FieldName, string>> {
  const description = draft.description.trim();
  if (!description) return { description: "Describe the problem first." };
  if (description.length > DESCRIPTION_MAX) {
    return { description: `That’s too long. Keep it under ${DESCRIPTION_MAX.toLocaleString()} characters.` };
  }
  return {};
}

function field(label: string, control: HTMLTextAreaElement, error: string | undefined) {
  const id = uid("field");
  control.id = id;
  const errorId = `${id}-error`;
  if (error) {
    control.setAttribute("aria-invalid", "true");
    control.setAttribute("aria-describedby", errorId);
  }
  return h(
    "div",
    {},
    h("label", { for: id }, label),
    control,
    error ? h("p", { className: "err", id: errorId }, error) : null,
  );
}

/** The one-box report form. Edits update `draft` in place; the controller owns sending. */
export function reportForm({
  draft,
  picked,
  pending,
  message,
  fields,
  submitLabel,
  extra,
  onRepick,
  onSubmit,
  onCancel,
}: {
  draft: Draft;
  picked: string | null;
  pending: boolean;
  message: string | null;
  fields: Partial<Record<FieldName, string>>;
  submitLabel: string;
  /** Shown above the buttons, e.g. the photos field. */
  extra?: Node | null;
  onRepick: () => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const description = h("textarea", {
    name: "description",
    maxlength: DESCRIPTION_MAX,
    required: true,
    placeholder: "Describe the problem in a sentence or two",
  });
  description.value = draft.description;
  description.disabled = pending;
  description.addEventListener("input", () => (draft.description = description.value));

  const form = h(
    "form",
    { className: "stack", novalidate: true },
    h(
      "div",
      { className: "picked" },
      h("span", {}, picked ?? "Whole page — no element selected"),
      h("button", { type: "button", className: "link", onClick: onRepick, disabled: pending }, picked ? "Pick again" : "Pick one"),
    ),
    alert(message),
    field("What’s wrong?", description, fields.description),
    extra ?? null,
    h(
      "div",
      { className: "row" },
      h("button", { type: "button", className: "btn", onClick: onCancel, disabled: pending }, "Cancel"),
      h(
        "button",
        { type: "submit", className: "btn primary", disabled: pending, "aria-busy": pending ? "true" : undefined },
        pending ? h("span", { className: "spin", "aria-hidden": "true" }) : null,
        pending ? " Sending…" : submitLabel,
      ),
    ),
  );

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    onSubmit();
  });

  // Focus the problem when there is one; otherwise the box on a fresh form.
  queueMicrotask(() => {
    const invalid = form.querySelector<HTMLElement>("[aria-invalid='true']");
    (invalid ?? (draft.description ? null : description))?.focus();
  });

  return form;
}
