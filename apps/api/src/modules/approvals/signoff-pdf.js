import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { anyFrozenApprovalSnapshotSchema, onBehalfMethodLabels } from "@pinforth/shared";
import { create as openFont } from "fontkit";
import PDFDocument from "pdfkit";
import { withoutCapabilities } from "../notifications/notification-handlers.js";

const fonts = {
  body: openFont(readFileSync(new URL("./fonts/NotoSans-Regular.ttf", import.meta.url))),
  heading: openFont(readFileSync(new URL("./fonts/NotoSans-Bold.ttf", import.meta.url))),
};

const issueDisplayLimit = 100;

const statusLabels = {
  OPEN: "Open",
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  WITHDRAWN: "Withdrawn",
  SUPERSEDED: "Superseded",
};

const issueLabels = {
  VERIFIED: "Verified",
  NEEDS_RETEST: "Needs retest",
  WAITING_FOR_RETEST: "Waiting for retest",
  OPEN: "Open",
  CLOSED: "Closed",
};

const utc = (value) => value ? new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC") : "—";

const redactPdfCapabilities = (value) => withoutCapabilities(value).replace(/pf_mcp_[\w-]+/gi, "[redacted]");

function canonicalize(value) {
  if (typeof value === "string") return redactPdfCapabilities(value);
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function approverRecord({ name, email, decision, isViewer }) {
  const summary = { name, decision: decision?.decision ?? null };
  if (isViewer === false) return { ...summary, onBehalf: decision?.source === "TEAM_ON_BEHALF" };

  let method = null;
  if (decision?.source === "APPROVER_LINK") {
    method = "Approver link";
  } else if (decision?.source === "TEAM_ON_BEHALF") {
    const member = decision.recordedBy?.name ?? "A team member";
    method = `Recorded by ${member} on behalf of ${name} (${onBehalfMethodLabels[decision.method]})`;
  }
  const receipt = {
    ...summary,
    decidedAt: decision?.createdAt.toISOString() ?? null,
    method,
    note: decision?.note ?? null,
  };
  // The fingerprint uses the recorder's id and recording method instead of
  // the printed name, so a later rename cannot change an issued fingerprint.
  const fingerprintFields = decision?.source === "TEAM_ON_BEHALF" ? {
    recordedById: decision.recordedById ?? null,
    recordingMethod: decision.method ?? null,
  } : {};
  return isViewer
    ? { ...receipt, ...fingerprintFields, confirmedName: decision?.confirmedName ?? null }
    : { ...receipt, ...fingerprintFields, email, evidenceCount: decision?._count.evidence ?? 0 };
}

function supportedText(value, font) {
  return Array.from(redactPdfCapabilities(String(value)), (character) => {
    if (character === "\n" || character === "\t") return character;
    return font.hasGlyphForCodePoint(character.codePointAt(0)) ? character : "?";
  }).join("");
}

function filenamePart(value, fallback) {
  return redactPdfCapabilities(value).normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 80).replace(/^-+|-+$/g, "") || fallback;
}

export async function renderSignoffPdf(row, generatedAt = new Date()) {
  const snapshot = anyFrozenApprovalSnapshotSchema.parse(row.snapshot.client);
  const decisions = row.approvers.map(approverRecord);
  const isDecided = row.status === "APPROVED" || row.status === "CHANGES_REQUESTED";
  const decidedAt = isDecided
    ? row.approvers.find(({ decision }) => decision?.requestStatusAfterDecision === row.status)?.decision.createdAt
    : undefined;
  const fingerprintDecisions = decisions.map((decision) => {
    if (!("recordedById" in decision)) return decision;
    const { method: _displayMethod, ...stable } = decision;
    return stable;
  });
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(canonicalize({ snapshot, decisions: fingerprintDecisions }))).digest("hex");
  const document = new PDFDocument({
    size: "A4",
    margins: { top: 66, right: 48, bottom: 48, left: 48 },
    bufferPages: true,
    // Keep the timestamp's fixed-width text operands independent of the rest of the file.
    compress: false,
    info: { Title: "Release sign-off", CreationDate: row.createdAt, ModDate: row.createdAt },
  });
  const buffer = new Promise((resolve, reject) => {
    const chunks = [];
    document.on("data", (chunk) => chunks.push(chunk));
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
  });
  document.registerFont("body", fonts.body);
  document.registerFont("heading", fonts.heading);

  const text = (value, { font = "body", size = 10, color = "#26374c" } = {}) => {
    document.font(font).fontSize(size).fillColor(color)
      .text(supportedText(value, fonts[font]), { lineGap: 2 });
  };
  const field = (label, value) => text(`${label}: ${value ?? "—"}`);
  const section = (title) => {
    document.moveDown(0.65);
    if (document.y + 48 > document.page.height - document.page.margins.bottom) document.addPage();
    text(title, { font: "heading", size: 13, color: "#17263b" });
  };

  text("Release sign-off", { font: "heading", size: 23, color: "#17263b" });
  field("Organization", row.project.organization.name);
  field("Project", snapshot.projectName);
  field("Environment", snapshot.environmentName);
  field("Request ID", row.id);
  field("Status", statusLabels[row.status]);
  field("Created", utc(row.createdAt));
  if (decidedAt) field("Decided", utc(decidedAt));

  section("Deployment");
  field("Label", snapshot.deployment.label);
  field("Destination URL", snapshot.deployment.url);
  if (row.deployment.commitSha) field("Commit SHA", row.deployment.commitSha);
  field("Recorded", utc(snapshot.deployment.recordedAt));

  section("Approvers");
  for (const approver of decisions) {
    text(approver.name, { font: "heading" });
    if ("email" in approver) field("Email", approver.email);
    field("Decision", approver.decision ? statusLabels[approver.decision] : "Pending");
    if ("decidedAt" in approver) {
      if (approver.confirmedName) field("Confirmed name", approver.confirmedName);
      field("Decision time", utc(approver.decidedAt));
      field("Decision method", approver.method);
      field("Decision note", approver.note);
    } else if (approver.onBehalf) {
      field("Decision method", "Recorded on behalf");
    }
    if ("evidenceCount" in approver) field("Evidence attachments", approver.evidenceCount);
    document.moveDown(0.45);
  }

  section("Release summary");
  field("Team message", snapshot.message);
  if (snapshot.hasBlockers) {
    text("Warning: This release had outstanding blockers when approval was requested.", { font: "heading", color: "#8c341b" });
  }
  section("Frozen issues");
  if (!snapshot.issues.length) text("No issues included.");
  for (const issue of snapshot.issues.slice(0, issueDisplayLimit)) {
    text(`#${issue.number} ${issue.title} — ${issueLabels[issue.state]}`);
  }
  const omittedIssues = snapshot.issues.length - issueDisplayLimit;
  if (omittedIssues > 0) text(`+${omittedIssues} more`);

  if (snapshot.version === 2) {
    section("Release checklist");
    if (!snapshot.checklist.length) text("No checklist items included.");
    for (const item of snapshot.checklist) text(`${item.title} — ${item.done ? "Done" : "Not done"}`);
  }

  section("Fingerprint");
  field("SHA-256", fingerprint);
  if (document.y + 16 > document.page.height - document.page.margins.bottom) document.addPage();
  // The fixed-width timestamp does not affect Noto's glyph subset, pagination or the fingerprint.
  document.font("Courier").fontSize(10).fillColor("#26374c").text(`Generated at: ${utc(generatedAt)}`, { lineBreak: false });

  if (row.status === "OPEN") {
    const { start, count } = document.bufferedPageRange();
    for (let i = start; i < start + count; i++) {
      document.switchToPage(i);
      document.font("heading").fontSize(11).fillColor("#8c341b")
        .text("Awaiting decision", 48, 30, { lineBreak: false });
    }
  }
  document.end();
  const project = filenamePart(row.project.slug, "project");
  const label = filenamePart(snapshot.deployment.label, "release");
  return { filename: `signoff-${project}-${label}.pdf`, bytes: await buffer };
}

export function sendSignoffPdf(response, { filename, bytes }) {
  response.append("Access-Control-Expose-Headers", "Content-Disposition");
  response.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }).send(bytes);
}
