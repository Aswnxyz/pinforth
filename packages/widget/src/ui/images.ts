import type { ScreenshotWarning } from "../screenshot-loader";
import { h } from "./dom";

/** Guest images (contract attachments-v1): JPEG, PNG or WebP, up to 10 MB, three per report. */
export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp";

export interface ImageItem {
  key: string;
  file: File;
  /** A local object URL: the API never returns links to guests. */
  preview: string;
  canvas?: HTMLCanvasElement;
  /** Kept for every resend of this image, so it is stored once. */
  clientUploadId: string;
  automatic?: boolean;
  /** Reviewer-facing limitations of an automatic selected-area screenshot. */
  warnings?: readonly ScreenshotWarning[];
  status: "local" | "uploading" | "ready" | "removing" | "failed";
  id: string | null;
  error: string | null;
  retryable: boolean;
  /** An upload was attempted, so the server may hold it until it is released. */
  sent: boolean;
  /** Removal failed: the server may still count it among the three. */
  held: boolean;
}

/** Whether an image takes one of the three places, here or on the server. */
export const holdsSlot = (item: ImageItem) =>
  Boolean(item.automatic) || item.status !== "failed" || item.retryable || item.held;

/** Refuses what the API certainly would, before spending an upload on it. */
export function checkImage(file: { name: string; size: number }): string | null {
  if (!/\.(png|jpe?g|webp)$/i.test(file.name)) return "Only JPEG, PNG or WebP images can be added.";
  if (file.size === 0) return "This image is empty.";
  if (file.size > MAX_IMAGE_BYTES) return "This image is too large (up to 10 MB).";
  return null;
}

/** Browsers name every pasted screenshot "image.png" (or nothing); give each its own name. */
export function namePasted(file: File, now = new Date()): File {
  const extension = file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png";
  return new File([file], `screenshot-${now.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${extension}`, { type: file.type });
}

/** The images list and the add button. Rebuilt in place, so typing keeps focus. */
export function imageField({
  items,
  disabled,
  onFiles,
  onRemove,
  onRetry,
  onRetake,
}: {
  items: readonly ImageItem[];
  disabled: boolean;
  onFiles: (files: File[]) => void;
  onRemove: (key: string) => void;
  onRetry: (key: string) => void;
  onRetake: () => void;
}) {
  const input = h("input", { type: "file", accept: IMAGE_ACCEPT, multiple: true, hidden: true });
  input.addEventListener("change", () => {
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    if (files.length > 0) onFiles(files);
  });

  const kept = items.filter(holdsSlot).length;
  const list = items.length
    ? h(
        "ul",
        { className: "images" },
        ...items.map((item) =>
          h(
            "li",
            {},
            item.canvas
              ? h("details", { className: "image-preview", open: true },
                  h("summary", { className: "link" }, "Screenshot preview"), item.canvas)
              : item.preview
              ? h("details", { className: "image-preview" },
                  h("summary", { className: "link" },
                    h("img", { className: "image-thumb", src: item.preview, alt: "" }),
                    "Preview", h("span", { className: "sr" }, " " + item.file.name)),
                  h("img", { src: item.preview, alt: item.file.name }),
                )
              : h("span"),
            item.automatic
              ? h("p", { className: "note" }, "Captured from the visible page. Check it for private information before sending, and attach a manual screenshot if you need to show more or hide something.")
              : null,
            item.warnings?.length
              ? h(
                  "div",
                  { className: "screenshot-warnings" },
                  ...item.warnings.map((warning) =>
                    h("p", { className: "note", "data-warning": warning.code }, warning.message)),
                )
              : null,
            h(
              "div",
              { className: "image-meta" },
              h("span", { className: "image-name", title: item.file.name }, item.file.name),
              h(
                "span",
                { className: item.status === "failed" ? "err" : "sub" },
                item.status === "uploading" ? "Uploading…" : item.status === "removing" ? "Removing…"
                  : item.status === "local" ? "Uploads when you send the report"
                  : item.status === "ready" ? "Ready" : item.error ?? "Not added",
              ),
              h(
                "span",
                { className: "image-actions" },
                item.status === "failed" && item.retryable && !item.automatic
                  ? h("button", { type: "button", className: "link", disabled, onClick: () => onRetry(item.key) }, "Retry", h("span", { className: "sr" }, ` ${item.file.name}`))
                  : null,
                item.automatic && item.status !== "uploading" && item.status !== "removing"
                  ? h("button", { type: "button", className: "link", disabled, onClick: onRetake }, "Retake") : null,
                item.status !== "uploading" && item.status !== "removing"
                  ? h("button", { type: "button", className: "link", disabled, onClick: () => onRemove(item.key) }, "Remove", h("span", { className: "sr" }, ` ${item.file.name}`))
                  : null,
              ),
            ),
          ),
        ),
      )
    : null;

  return h(
    "div",
    { className: "image-field" },
    h("p", { className: "label" }, "Screenshots (optional)"),
    list,
    items.some((item) => item.status === "failed" && !item.automatic) ? h("p", { className: "note" }, "Images that couldn’t be added won’t be sent.") : null,
    kept < MAX_IMAGES
      ? h(
          "div",
          { className: "row" },
          h("button", { type: "button", className: "btn", disabled, onClick: () => input.click() }, "Add image"),
        )
      : h("p", { className: "note" }, "That’s the most images for one report (3)."),
    h("p", { className: "note" }, "JPEG, PNG or WebP up to 10 MB. You can also paste a screenshot. Check images for private information before adding them."),
    input,
  );
}
