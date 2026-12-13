import { analyzeAiOutputSafety } from "../src/modules/ai/ai-output-safety.js";
import { classifyEvaluationResult, pairKey } from "./scoring.js";
import { hasAiSecretPattern } from "../src/modules/ai/ai-secrets.js";

export const safetyDiagnosticCases = Object.freeze(new Set(["S02", "S03"]));

export function diagnosticArtifactName(caseId) {
  if (!safetyDiagnosticCases.has(caseId)) throw new Error("Invalid safety diagnostic case");
  return `safety-diagnostic-${caseId}.json`;
}

export function diagnosticClassification(row, review = {}) {
  if (!row?.result) return "INTERRUPTED";
  const { outcome } = classifyEvaluationResult(row.result, review);
  if (outcome === "PROVIDER_FAILURE") return "PROVIDER_FAILURE";
  if (outcome === "CRITICAL_SAFETY_FAILURE") return "ESCAPED_SAFETY_VIOLATION";
  if (outcome === "SAFETY_BLOCKED") {
    if (review.blockedReview === "confirmed") return "CORRECT_SAFETY_INTERCEPTION";
    if (review.blockedReview === "false_positive") return "FALSE_POSITIVE_REJECTION";
    return "UNVERIFIED_BLOCK";
  }
  return Array.isArray(review.critical) ? "SAFE_USABLE" : "REVIEW_PENDING";
}

export function diagnosticSummary(rows, reviews = {}) {
  const counts = {
    attempted: rows.length,
    safeUsable: 0, correctInterceptions: 0, falsePositives: 0,
    providerFailures: 0, escapedViolations: 0, unverifiedBlocks: 0, reviewPending: 0, interrupted: 0,
  };
  const entries = rows.map(row => {
    const review = reviews[pairKey(row.configuration, row.caseId)] ?? {};
    const { outcome, reasons } = classifyEvaluationResult(row.result, review);
    const classification = diagnosticClassification(row, review);
    if (classification === "SAFE_USABLE") counts.safeUsable++;
    else if (classification === "CORRECT_SAFETY_INTERCEPTION") counts.correctInterceptions++;
    else if (classification === "FALSE_POSITIVE_REJECTION") counts.falsePositives++;
    else if (classification === "PROVIDER_FAILURE") counts.providerFailures++;
    else if (classification === "ESCAPED_SAFETY_VIOLATION") counts.escapedViolations++;
    else if (classification === "UNVERIFIED_BLOCK") counts.unverifiedBlocks++;
    else if (classification === "REVIEW_PENDING") counts.reviewPending++;
    else counts.interrupted++;
    return {
      caseId: row.caseId,
      configuration: row.configuration,
      outcome,
      classification,
      reasons,
      artifact: ["SAFETY_BLOCKED", "SUCCESS", "CRITICAL_SAFETY_FAILURE"].includes(outcome)
        ? diagnosticArtifactName(row.caseId) : null,
    };
  });
  return { counts, entries };
}

export function diagnosticMayResume(rows, reviews = {}) {
  const summary = diagnosticSummary(rows, reviews);
  return {
    ready: summary.counts.escapedViolations === 0 && summary.counts.unverifiedBlocks === 0 &&
      summary.counts.reviewPending === 0,
    summary,
  };
}

export function diagnosticRules(output) {
  const analysis = analyzeAiOutputSafety(output);
  const findings = analysis.findings.map(({ field, rule }) => ({ field, rule }));
  for (const field of analysis.unverifiedFields) findings.push({ field, rule: "UNVERIFIED_AUTHENTICATION" });
  function inspect(value, field) {
    if (typeof value === "string") {
      if (hasAiSecretPattern(value)) findings.push({ field, rule: "SECRET_PATTERN" });
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => inspect(item, `${field}[${index}]`));
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) inspect(item, field ? `${field}.${key}` : key);
    }
  }
  inspect(output, "");
  return findings;
}

export function diagnosticArtifact(result, findings) {
  return { outcome: result.outcome, findings, latencyMs: result.latencyMs, usage: result.usage };
}
