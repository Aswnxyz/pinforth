import {
  ATTACHMENT_DOCUMENT_MAX_BYTES,
  ATTACHMENT_IMAGE_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_VIDEO_MAX_BYTES,
} from "@pinforth/shared";

/** What the API accepts (contract "Validation and limits"); it checks the content again. */
const KINDS = {
  jpg: "image", jpeg: "image", png: "image", webp: "image", pdf: "document", mp4: "video", webm: "video",
} as const;
export type FileKind = (typeof KINDS)[keyof typeof KINDS];

export const FILE_ACCEPT = ".jpg,.jpeg,.png,.webp,.pdf,.mp4,.webm";
export const FILE_TYPES_LABEL = "JPEG, PNG, WebP, PDF, MP4 or WebM";
export const MAX_FILES = ATTACHMENT_MAX_COUNT;

const LIMITS: Record<FileKind, number> = {
  image: ATTACHMENT_IMAGE_MAX_BYTES,
  document: ATTACHMENT_DOCUMENT_MAX_BYTES,
  video: ATTACHMENT_VIDEO_MAX_BYTES,
};

export function kindOfName(name: string): FileKind | null {
  const extension = name.toLowerCase().split(".").pop() ?? "";
  return extension in KINDS ? KINDS[extension as keyof typeof KINDS] : null;
}

export function kindOfType(contentType: string): FileKind {
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  return "document";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Catches what would certainly be refused before spending an upload on it. */
export function checkFile(file: Pick<File, "name" | "size">): string | null {
  const kind = kindOfName(file.name);
  if (!kind) return `Only ${FILE_TYPES_LABEL} files can be added.`;
  if (file.size === 0) return "This file is empty.";
  if (file.size > LIMITS[kind]) return `Files like this can be up to ${formatBytes(LIMITS[kind])}.`;
  return null;
}

/** A pasted screenshot has no useful name; give it one the API will accept. */
export function namePastedFile(file: File, now = new Date()): File {
  if (file.name && kindOfName(file.name)) return file;
  const extension = file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png";
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return new File([file], `pasted-${stamp}.${extension}`, { type: file.type });
}

/** What an upload refusal means for the person who chose the file. */
export function uploadErrorMessage(code: string | null, fallback: string): string {
  switch (code) {
    case "INVALID_FILE":
      return "This file couldn’t be read as the type its name says. Check the file and try another.";
    case "PAYLOAD_TOO_LARGE":
      return "This file is too large.";
    case "ATTACHMENT_LIMIT":
      return `There’s a limit of ${MAX_FILES} files here.`;
    case "INVALID_ATTACHMENT":
      return "This upload expired or was removed. Add the file again.";
    case "IDEMPOTENCY_KEY_REUSED":
      return "This upload clashed with an earlier one. Add the file again.";
    case "STORAGE_UNAVAILABLE":
      return "File storage is unavailable right now. Try again shortly.";
    default:
      return fallback;
  }
}
