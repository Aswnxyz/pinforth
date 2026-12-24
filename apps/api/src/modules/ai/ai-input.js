import { createHash } from "node:crypto";
import { createAiEchoCheck, hasAiSecretPattern, redactAiSecrets } from "./ai-secrets.js";

export const aiIssueSelect = {
  id: true,
  number: true,
  title: true,
  description: true,
  type: true,
  pageUrl: true,
  context: true,
  project: { select: { name: true } },
  environment: { select: { id: true, projectId: true, name: true } },
};

const MAX_CANDIDATES = 15;
const MAX_CANDIDATE_DESCRIPTION = 1000;
const MAX_ISSUE_DESCRIPTION = 10000;
const REDACTED = "[redacted]";
const jsonEscapes = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" };

// Defense in depth for the free-text fields in the allowlist. This cannot
// reliably recognize names, addresses or secrets in novel formats.
function redact(text, values) {
  const normalized = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").normalize("NFKC");
  return redactAiSecrets(normalized, values)
    .replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>"'`]+/gi, REDACTED)
    .replace(/(^|[\s("'`])\/\/[a-z\d.-]+(?::\d+)?(?:[/?#][^\s<>"'`]*)?/gi, `$1${REDACTED}`)
    .replace(/((?:^|[\s("'`])\/[^\s?#<>"'`]+)[?#][^\s<>"'`]+/g, "$1")
    .replace(/\b[A-Z0-9._%+-]+(?:@|%40)[A-Z0-9.-]+(?:\.|%2E)[A-Z]{2,}\b/gi, REDACTED)
    .replace(/\b(?:pf_[a-z]+_|sk-ant-|gsk_)[\w-]+\b/gi, REDACTED)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED)
    .replace(/\bBearer\s+[^\s<>"'`]+/gi, REDACTED)
    .replace(/\b(?:api[_ -]?key|password|access[_ -]?token|refresh[_ -]?token|token|secret|storage[_ -]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s<>,;]+)/gi, REDACTED)
    .replace(/(?:^|\b)attachments\/[\da-f-]{36}(?:\/[^\s<>"'`]*)?/gi, REDACTED);
}

function text(value, limit, values) {
  return typeof value === "string" ? redact(value, values).slice(0, limit).toWellFormed() : null;
}

function pathOnly(value, values) {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol)) return null;
  // Inspect encoded PII and strip ambiguous encoded query and fragment tails.
  // Doubly encoded and other obscure forms still require human review.
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    throw new Error("AI URL cannot be safely processed");
  }
  if (url.password) values.add(decodeURIComponent(url.password));
  for (const [key, secret] of url.searchParams) redactAiSecrets(`${key}=${secret}`, values);
  if (url.hash) redactAiSecrets(decodeURIComponent(url.hash), values);
  return text(pathname.split(/[?#]/, 1)[0], 2048, values);
}

function dimension(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function issueInput(issue, descriptionLimit, values) {
  const { context, environment, project } = issue;
  const element = context?.element;
  const viewport = context?.viewport;
  const clean = (value, limit) => text(value, limit, values);
  return {
    title: clean(issue.title, 255),
    description: clean(issue.description, descriptionLimit),
    type: issue.type,
    pagePath: pathOnly(issue.pageUrl, values),
    element: element ? {
      tag: clean(element.tagName, 50),
      id: clean(element.id, 100),
      classes: Array.isArray(element.classList)
        ? element.classList.slice(0, 25).map(value => clean(value, 100)).filter(Boolean)
        : [],
      text: clean(element.textContent, 200),
    } : null,
    selector: clean(context?.selector, 1000),
    viewport: viewport ? {
      width: dimension(viewport.width),
      height: dimension(viewport.height),
      devicePixelRatio: dimension(viewport.devicePixelRatio),
    } : null,
    browser: context?.browser ? {
      userAgent: clean(context.browser.userAgent, 512),
      language: clean(context.browser.language, 35),
    } : null,
    projectName: clean(project.name, 180),
    environmentName: clean(environment?.name, 100),
  };
}

export function prepareAiRequest(issue, candidates) {
  const values = new Set();
  const input = issueInput(issue, MAX_ISSUE_DESCRIPTION, values);
  if (candidates) input.candidates = candidates.slice(0, MAX_CANDIDATES).map(candidate => ({
    number: candidate.number,
    ...issueInput(candidate, MAX_CANDIDATE_DESCRIPTION, values),
  }));
  const matchesInputSecret = createAiEchoCheck(values);
  values.clear();
  if (hasAiSecretPattern(input) || matchesInputSecret(input)) throw new Error("AI input could not be safely redacted");
  return { input, matchesInputSecret };
}

// Hash the original editable fields so a later apply can detect a changed
// issue even when the old and new values have the same redacted projection.
export function hashAiIssueFields({ title, description, type }) {
  return createHash("sha256").update(JSON.stringify({ title, description, type })).digest("hex");
}

export function aiUserMessage(input) {
  const encoded = JSON.stringify(input).replace(/[<>&]/g, character => jsonEscapes[character]);
  return `<client_feedback>\n${encoded}\n</client_feedback>`;
}
