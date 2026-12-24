import { issueCloseReasonSchema, issuePrioritySchema, issueStatusSchema, issueTypeSchema } from "@pinforth/shared";
import { redactAiSecrets } from "../ai/ai-secrets.js";

const redactEmail = text => text.replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[redacted]");

export function safeAgentUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    if (!["http:", "https:"].includes(url.protocol) ||
        /\/(?:attachment-files|attachments|approve|approvals|guest-links)(?:\/|$)/i.test(path) ||
        [...url.searchParams.keys()].some(key => /^(?:x-amz-signature|signature)$/i.test(key))) return null;
    url.pathname = redactEmail(redactAiSecrets(path));
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function agentText(value) {
  if (typeof value !== "string") return null;
  return redactEmail(redactAiSecrets(value))
    .replace(/https?:\/\/[^\s<>"']+/gi, url => safeAgentUrl(url) ?? "[redacted]")
    .replace(/\b(?:pf_[a-z]+_|gsk_|sk-ant-)[\w-]+/gi, "[redacted]")
    .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[redacted]")
    .replace(/\battachments\/[\w/-]+/gi, "[redacted]");
}

const nameOnly = person => person ? { name: agentText(person.name) } : null;
const enumValue = (schema, value) => schema.safeParse(value).data ?? null;
const numberValue = value => Number.isFinite(value) ? value : null;
const boolValue = value => typeof value === "boolean" ? value : null;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function pick(value, textKeys, numberKeys = []) {
  if (!record(value)) return null;
  return {
    ...Object.fromEntries(textKeys.filter(key => typeof value[key] === "string").map(key => [key, agentText(value[key])])),
    ...Object.fromEntries(numberKeys.filter(key => Number.isFinite(value[key])).map(key => [key, value[key]])),
  };
}

export function agentContext(value) {
  if (!record(value)) return null;
  const result = pick(value, ["selector", "timestamp"]);
  if (record(value.element)) {
    const element = value.element;
    result.element = pick(element, ["tagName", "id", "textContent", "xpath"]);
    if (Array.isArray(element.classList)) result.element.classList = element.classList.filter(item => typeof item === "string").map(agentText);
    if (record(element.boundingBox)) result.element.boundingBox = pick(element.boundingBox, [], ["top", "left", "width", "height"]);
  }
  if (record(value.viewport)) result.viewport = pick(value.viewport, [], ["width", "height", "devicePixelRatio"]);
  if (record(value.scroll)) result.scroll = pick(value.scroll, [], ["x", "y"]);
  if (record(value.browser)) result.browser = pick(value.browser, ["userAgent", "language", "platform"]);
  return result;
}

export function agentComment(comment) {
  return {
    id: comment.id, issueId: comment.issueId, author: nameOnly(comment.author),
    guest: comment.guest ? { name: "Client reviewer" } : null,
    agent: nameOnly(comment.agent),
    body: agentText(comment.body), visibility: comment.visibility,
    createdAt: comment.createdAt, editedAt: comment.editedAt, deletedAt: comment.deletedAt,
  };
}

function activityValue(type, value) {
  switch (type) {
    case "STATUS_CHANGED":
    case "ISSUE_REOPENED":
      return enumValue(issueStatusSchema, value);
    case "PRIORITY_CHANGED":
      return enumValue(issuePrioritySchema, value);
    case "TYPE_CHANGED":
      return enumValue(issueTypeSchema, value);
    case "TITLE_CHANGED":
      return agentText(value);
    case "ASSIGNEE_CHANGED":
      return record(value) ? nameOnly(value) : null;
    case "ISSUE_CLOSED":
      return record(value) ? {
        closeReason: enumValue(issueCloseReasonSchema, value.closeReason),
        closeNote: agentText(value.closeNote),
        duplicateOfNumber: numberValue(value.duplicateOfNumber),
      } : enumValue(issueStatusSchema, value);
    case "FIX_SUBMITTED":
    case "FIX_WITHDRAWN":
    case "VERIFICATION_PASSED":
    case "VERIFICATION_FAILED":
      return record(value) ? {
        attemptNumber: numberValue(value.attemptNumber),
        deploymentLabel: agentText(value.deploymentLabel),
        result: value.result === "PASS" || value.result === "FAIL" ? value.result : null,
        selfVerified: boolValue(value.selfVerified),
      } : null;
    case "AI_SUGGESTION_APPLIED":
      return Array.isArray(value?.fields) ? {
        fields: value.fields.filter(field => ["title", "type", "reproSteps", "acceptanceCriteria"].includes(field)),
      } : null;
    default:
      return null;
  }
}

export function agentTimelineEntry(entry) {
  if (entry.type === "COMMENT") return { type: "COMMENT", ...agentComment(entry) };
  return {
    id: entry.id, type: "ACTIVITY", activityType: entry.activityType, actor: nameOnly(entry.actor), createdAt: entry.createdAt,
    oldValue: activityValue(entry.activityType, entry.oldValue),
    newValue: activityValue(entry.activityType, entry.newValue),
  };
}

export function agentFixAttempt({ attempt, fix, verification }) {
  return {
    attempt, deployment: { label: agentText(fix.deployment.label) }, note: agentText(fix.note),
    submittedBy: nameOnly(fix.submittedBy), createdAt: fix.createdAt,
    withdrawnAt: fix.withdrawnAt, withdrawnBy: nameOnly(fix.withdrawnBy),
    verification: verification ? {
      deployment: { label: agentText(verification.deployment.label) }, result: verification.result,
      note: agentText(verification.note), verifiedAt: verification.createdAt,
      verifiedBy: nameOnly(verification.verifiedBy), selfVerified: verification.selfVerified,
    } : null,
  };
}
