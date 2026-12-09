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
  /** Kept for every resend of this image, so it is stored once. */
  clientUploadId: string;
  status: "uploading" | "ready" | "removing" | "failed";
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
  item.status !== "failed" || item.retryable || item.held;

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
}: {
  items: readonly ImageItem[];
  disabled: boolean;
  onFiles: (files: File[]) => void;
  onRemove: (key: string) => void;
  onRetry: (key: string) => void;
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
            h("img", { src: item.preview, alt: "" }),
            h(
              "div",
              { className: "image-meta" },
              h("span", { className: "image-name" }, item.file.name),
              h(
                "span",
                { className: item.status === "failed" ? "err" : "sub" },
                item.status === "uploading" ? "Uploading…" : item.status === "removing" ? "Removing…"
                  : item.status === "ready" ? "Ready" : item.error ?? "Not added",
              ),
              h(
                "span",
                { className: "image-actions" },
                item.status === "failed" && item.retryable
                  ? h("button", { type: "button", className: "link", disabled, onClick: () => onRetry(item.key) }, "Retry", h("span", { className: "sr" }, ` ${item.file.name}`))
                  : null,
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
    items.some((item) => item.status === "failed") ? h("p", { className: "note" }, "Images that couldn’t be added won’t be sent.") : null,
    kept < MAX_IMAGES
      ? h(
          "div",
          { className: "row" },
          h("button", { type: "button", className: "btn", disabled, onClick: () => input.click() }, "Add image"),
        )
      : h("p", { className: "note" }, "That’s the most images for one report (3)."),
    h("p", { className: "note" }, "JPEG, PNG or WebP up to 10 MB. You can also paste a screenshot."),
    input,
  );
}
