import { isDeepStrictEqual } from "node:util";
import {
  aiRequestSchema, aiSuggestionKindSchema, aiSuggestionSchema,
} from "@pinforth/shared";
import { AppError, notFound, tooManyRequests } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { assertExpectedActor } from "../../middleware/require-expected-actor.js";
import { readIssueForUpdate, updateLockedIssue } from "../issues/issues.service.js";
import { findDuplicateCandidateIds } from "../issues/similar-issues.service.js";
import { lockOrganizationMembership } from "../organizations/members.service.js";
import { aiClient, AiClientFailure, aiGenerationUnavailableReason } from "./ai-client.js";
import { aiUnavailable, groqProviderLimits, reserveProviderBudget, settleProviderBudget } from "./ai-provider-budget.js";
import { AI_SAFETY_POLICY_VERSION, defaultAiModels, normalizeAiResult, validateAiOutput } from "./ai-provider-result.js";
import { hasAiSecretPattern } from "./ai-secrets.js";
import { aiIssueSelect, hashAiIssueFields, prepareAiRequest } from "./ai-input.js";
import { aiDatabaseTime, aiMonth, countAiMonth, requireVerifiedAiMember } from "./ai-workspace.js";

export const AI_RUNNING_TIMEOUT_MS = 120_000;
const MEMBER_WINDOW_MS = 15 * 60_000;
const MEMBER_LIMIT = 20;
const dtoSelect = {
  id: true, issueId: true, kind: true, status: true, provider: true, model: true, errorCode: true,
  output: true, appliedFields: true, createdAt: true, completedAt: true, decidedAt: true,
  safetyPolicyVersion: true, input: true,
  requestedBy: { select: { id: true, name: true } },
};

const notReady = () => new AppError(409, "AI_REQUEST_IN_PROGRESS", "This AI request is still running");
const keyReused = () => new AppError(409, "IDEMPOTENCY_KEY_REUSED", "The mutation identifier was already used with different input");
const timedOut = { status: "FAILED", errorCode: "TIMEOUT" };

function visibleOutput(row) {
  if (row.output === null || row.safetyPolicyVersion === AI_SAFETY_POLICY_VERSION) return row.output;
  if (row.safetyPolicyVersion > AI_SAFETY_POLICY_VERSION) return null;
  const { output } = validateAiOutput(row.kind, row.output);
  // Earlier input redaction did not keep echo evidence. Preserve the stored row
  // for audit and suppress its output when that evidence cannot be recovered.
  if (!output || !isDeepStrictEqual(output, row.output) ||
      JSON.stringify(row.input).includes("[redacted]") || hasAiSecretPattern(row.input)) return null;
  return output;
}

function toSuggestion({ safetyPolicyVersion, input, ...row }) {
  return aiSuggestionSchema.parse({
    ...row,
    model: safetyPolicyVersion === AI_SAFETY_POLICY_VERSION ? row.model : null,
    output: visibleOutput({ ...row, safetyPolicyVersion, input }),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
  });
}

function modelOutcome(result, kind, input) {
  const metadata = { model: result.model, ...result.usage, safetyPolicyVersion: AI_SAFETY_POLICY_VERSION };
  if (result.failure) {
    return { ...metadata, status: "FAILED", errorCode: result.failure === "NO_CREDENTIALS" ? "API_ERROR" : result.failure };
  }
  const output = result.output;
  if (kind === "DUPLICATES") {
    const numbers = new Set(input.candidates.map(candidate => candidate.number));
    const counts = new Map();
    for (const { number } of output.matches) counts.set(number, (counts.get(number) ?? 0) + 1);
    output.matches = output.matches.filter(({ number }) => numbers.has(number) && counts.get(number) === 1);
  }
  return { ...metadata, status: "READY", output };
}

// Keep query-validation errors with stored feedback out of route-level logs.
async function safeStorage(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(500, "INTERNAL_ERROR", "AI suggestion storage failed");
  }
}

function cleanupStale(tx, scope, now) {
  return tx.aiSuggestion.updateMany({
    where: { ...scope, status: "RUNNING", createdAt: { lte: new Date(now.getTime() - AI_RUNNING_TIMEOUT_MS) } },
    data: { ...timedOut, completedAt: now },
  });
}

export function reconcileStaleAiSuggestions({ organizationId, issueId }) {
  if (!organizationId) throw new TypeError("An organization is required to reconcile AI suggestions");
  return safeStorage(() => prisma.$transaction(async (tx) => {
    return cleanupStale(tx, { organizationId, issueId }, await aiDatabaseTime(tx));
  }));
}

export async function findAiIssueId(client, { organizationId, projectId, number }) {
  const issue = await client.issue.findFirst({
    where: { projectId, number, project: { organizationId } },
    select: { id: true },
  });
  if (!issue) throw notFound("Issue not found");
  return issue.id;
}

export function listAiSuggestions(scope, kind) {
  return safeStorage(() => prisma.$transaction(async (tx) => {
    const issueId = await findAiIssueId(tx, scope);
    const where = { organizationId: scope.organizationId, projectId: scope.projectId, issueId };
    await cleanupStale(tx, where, await aiDatabaseTime(tx));
    const rows = await tx.aiSuggestion.findMany({
      where: { ...where, kind },
      select: dtoSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 10,
    });
    return rows.map(toSuggestion);
  }));
}

export function readAiSuggestion(scope, id) {
  return safeStorage(() => prisma.$transaction(async tx => {
    const issueId = await findAiIssueId(tx, scope);
    const where = { organizationId: scope.organizationId, projectId: scope.projectId, issueId };
    await cleanupStale(tx, { ...where, id }, await aiDatabaseTime(tx));
    const row = await tx.aiSuggestion.findFirst({ where: { ...where, id }, select: dtoSelect });
    if (!row) throw notFound("Suggestion not found");
    return toSuggestion(row);
  }));
}

export function decideAiSuggestion({ organizationId, projectId, number, actorId, suggestionId }, decision, fields) {
  return safeStorage(() => prisma.$transaction(async (tx) => {
    // Match the membership and issue lock order used by verification.
    await lockOrganizationMembership(tx, organizationId);
    await requireVerifiedAiMember(tx, organizationId, actorId);
    await findAiIssueId(tx, { organizationId, projectId, number });
    const issue = await readIssueForUpdate(tx, projectId, number);

    const [locked] = await tx.$queryRaw`
      SELECT id, status, kind, "inputHash"
      FROM "AiSuggestion"
      WHERE id = ${suggestionId}::uuid AND "issueId" = ${issue.id}::uuid
        AND "projectId" = ${projectId}::uuid AND "organizationId" = ${organizationId}::uuid
      FOR UPDATE
    `;
    if (!locked) throw notFound("Suggestion not found");
    const where = { id: locked.id };
    if (decision === "DISMISSED" && locked.status === decision) {
      return toSuggestion(await tx.aiSuggestion.findUniqueOrThrow({ where, select: dtoSelect }));
    }
    if (locked.status !== "READY" || (decision === "APPLIED" && locked.kind !== "WRITE_UP")) {
      throw new AppError(409, "AI_SUGGESTION_CLOSED", "This suggestion is not eligible for the requested decision");
    }

    const appliedFields = [];
    if (decision === "APPLIED") {
      if (!visibleOutput(await tx.aiSuggestion.findUniqueOrThrow({ where, select: dtoSelect }))) {
        throw new AppError(409, "AI_SUGGESTION_CLOSED", "This suggestion is not eligible for the requested decision");
      }
      if (hashAiIssueFields(issue) !== locked.inputHash) {
        throw new AppError(409, "AI_SUGGESTION_STALE", "The issue changed after this suggestion was requested");
      }
      appliedFields.push(...Object.keys(fields));
      await updateLockedIssue(tx, organizationId, issue, actorId, fields);
      await tx.issueActivity.create({
        data: {
          issueId: issue.id, actorId, type: "AI_SUGGESTION_APPLIED",
          newValue: { suggestionId: locked.id, fields: appliedFields },
        },
      });
    }

    const row = await tx.aiSuggestion.update({
      where,
      data: { status: decision, decidedById: actorId, decidedAt: await aiDatabaseTime(tx), appliedFields },
      select: dtoSelect,
    });
    return toSuggestion(row);
  }));
}

async function candidateIssues(tx, scope, issueId, ids) {
  const ordered = [...new Set(ids)].filter(id => id !== issueId).slice(0, 15);
  if (!ordered.length) return [];
  const rows = await tx.issue.findMany({
    where: { ...scope, id: { in: ordered } },
    select: aiIssueSelect,
  });
  const byId = new Map(rows.map(row => [row.id, row]));
  return ordered.flatMap(id => byId.has(id) ? [byId.get(id)] : []);
}

export function createAiSuggestionRunner({
  client = aiClient,
  clock = aiDatabaseTime,
  deadlineMs = AI_RUNNING_TIMEOUT_MS,
  providerLimits = groqProviderLimits,
} = {}) {
  async function reserve({ organizationId, projectId, issueId, actorId, expectedActorId, kind, clientMutationId, candidateIssueIds }, unavailableReason) {
    return prisma.$transaction(async (tx) => {
      await lockOrganizationMembership(tx, organizationId);
      await requireVerifiedAiMember(tx, organizationId, actorId);
      assertExpectedActor(expectedActorId, actorId);
      const scope = { projectId, project: { organizationId } };
      const issue = await tx.issue.findFirst({ where: { id: issueId, ...scope }, select: aiIssueSelect });
      if (!issue) throw notFound("Issue not found");
      if (unavailableReason === "RELEASE_DISABLED") throw aiUnavailable(unavailableReason);
      const settings = await tx.organization.findUniqueOrThrow({
        where: { id: organizationId }, select: { aiEnabled: true, aiMonthlyLimit: true },
      });

      const now = await clock(tx);
      const key = { organizationId_requestedById_clientMutationId: {
        organizationId, requestedById: actorId, clientMutationId,
      } };
      const existing = await tx.aiSuggestion.findUnique({ where: key, select: dtoSelect });
      if (existing) {
        if (existing.issueId !== issueId || existing.kind !== kind) throw keyReused();
        if (existing.status !== "RUNNING") return { created: false, suggestion: toSuggestion(existing) };
        await cleanupStale(tx, { id: existing.id }, now);
        const stale = await tx.aiSuggestion.findUniqueOrThrow({ where: key, select: dtoSelect });
        if (stale.status === "RUNNING") throw notReady();
        return { created: false, suggestion: toSuggestion(stale) };
      }

      if (!settings.aiEnabled) throw new AppError(403, "AI_DISABLED", "AI is turned off for this workspace");
      if (unavailableReason) throw aiUnavailable(unavailableReason);

      const candidates = kind === "DUPLICATES"
        ? await candidateIssues(tx, scope, issueId, candidateIssueIds ?? await findDuplicateCandidateIds(tx, projectId, issue))
        : undefined;
      if (candidates?.length === 0) return { created: false, suggestion: null, reason: "NO_CANDIDATES" };
      const month = aiMonth(now);
      if (await countAiMonth(tx, organizationId, month) >= settings.aiMonthlyLimit) {
        throw new AppError(429, "AI_LIMIT_REACHED", "This workspace reached its monthly AI limit", {
          resetsAt: month.end.toISOString(),
        });
      }
      const recentCalls = await tx.aiSuggestion.count({ where: {
        organizationId, projectId, requestedById: actorId,
        createdAt: { gt: new Date(now.getTime() - MEMBER_WINDOW_MS), lte: now },
      } });
      if (recentCalls >= MEMBER_LIMIT) throw tooManyRequests("This project reached your 15-minute AI limit");

      let prepared;
      try {
        prepared = prepareAiRequest(issue, candidates);
        if (kind === "DUPLICATES" && client.provider === "groq" && typeof client.estimateTokens === "function") {
          while (client.estimateTokens(kind, prepared.input) > providerLimits.tpm &&
                 prepared.input.candidates.length > 5) {
            const size = prepared.input.candidates.length > 10 ? 10 : 5;
            prepared = prepareAiRequest(issue, candidates.slice(0, size));
          }
        }
      } catch {
        throw aiUnavailable("INVALID_INPUT");
      }
      const { input, matchesInputSecret } = prepared;
      const { id } = await tx.aiSuggestion.create({
        data: {
          organizationId, projectId, issueId, requestedById: actorId, clientMutationId, provider: client.provider,
          kind, input, inputHash: hashAiIssueFields(issue), createdAt: now,
          safetyPolicyVersion: AI_SAFETY_POLICY_VERSION, model: client.model ?? defaultAiModels[client.provider],
        },
        select: { id: true },
      });
      if (client.provider === "groq") {
        await reserveProviderBudget(tx, {
          provider: client.provider, tokens: BigInt(client.estimateTokens(kind, input)), limits: providerLimits,
          clock, holdMs: AI_RUNNING_TIMEOUT_MS, id,
        });
      }
      return { created: true, id, input, safety: { matchesInputSecret, environment: issue.environment } };
    }, { isolationLevel: "ReadCommitted" });
  }

  async function finish(id, outcome) {
    const finished = await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw`SELECT id FROM "AiSuggestion" WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked) throw notFound("Suggestion not found");
      const row = await tx.aiSuggestion.findUniqueOrThrow({ where: { id }, select: dtoSelect });
      if (row.status !== "RUNNING") return row;

      const now = await clock(tx);
      const result = now.getTime() - row.createdAt.getTime() >= AI_RUNNING_TIMEOUT_MS ? timedOut : outcome;
      return tx.aiSuggestion.update({
        where: { id },
        data: { ...result, completedAt: now },
        select: dtoSelect,
      });
    }, { isolationLevel: "ReadCommitted" });
    // The issue was deleted during the call: the outcome is kept for quota, but there is nothing to show.
    if (finished.issueId === null) throw notFound("Suggestion not found");
    return toSuggestion(finished);
  }

  return async function executeAiSuggestion({
    organizationId, projectId, issueId, actorId, expectedActorId, kind, clientMutationId, candidateIssueIds,
  }) {
    const request = aiRequestSchema.parse({ clientMutationId });
    const validKind = aiSuggestionKindSchema.parse(kind);
    // Check the release gate before inspecting credentials. The model request
    // happens only after reserve commits and releases the organization lock.
    const unavailableReason = await aiGenerationUnavailableReason(client);
    const reservation = await safeStorage(() => reserve({
      organizationId, projectId, issueId, actorId, expectedActorId, kind: validKind,
      clientMutationId: request.clientMutationId, candidateIssueIds,
    }, unavailableReason));
    if (!reservation.created) return reservation;

    const controller = new AbortController();
    let timer;
    let result;
    const safety = { ...reservation.safety, configuredModel: client.model };
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new AiClientFailure("TIMEOUT"));
        controller.abort();
      }, deadlineMs);
    });
    try {
      const response = await Promise.race([
        client.generate({
          kind: validKind, input: reservation.input, signal: controller.signal,
          safety: { matchesInputSecret: safety.matchesInputSecret, deferCredentialSuppression: true },
        }),
        deadline,
      ]);
      result = normalizeAiResult(client.provider, validKind, response, safety);
    } catch (error) {
      const failure = error instanceof AiClientFailure ? error.reason : "API_ERROR";
      result = normalizeAiResult(client.provider, validKind, { failure }, safety);
    } finally {
      clearTimeout(timer);
    }
    const retryAt = result.provider === "groq"
      ? await safeStorage(() => prisma.$transaction(tx => settleProviderBudget(tx, { id: reservation.id, result, clock })))
      : null;
    const outcome = modelOutcome(result, validKind, reservation.input);
    const suggestion = await safeStorage(() => finish(reservation.id, outcome));
    if (suggestion.status === "FAILED") {
      const reason = suggestion.errorCode === "API_ERROR" && result.failure === "NO_CREDENTIALS"
        ? result.failure : suggestion.errorCode;
      throw aiUnavailable(reason, reason === "RATE_LIMITED" ? retryAt : null);
    }
    return { created: true, suggestion };
  };
}

export const executeAiSuggestion = createAiSuggestionRunner();
