import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  anyFrozenApprovalSnapshotSchema,
  approvalClientStates,
  approvalDestinationUrl,
  frozenApprovalSnapshotV2Schema,
  publicApprovalDecisionSchema,
  readinessGroups,
} from "@pinforth/shared";
import { env } from "../../config/env.js";
import { AppError, forbidden, notFound, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { generateOpaqueToken, hashToken } from "../auth/tokens.js";
import { buildCursorWhere, decodeDeploymentCursor, encodeCursor } from "../deployments/deployments.service.js";
import { lockOrganizationMembership } from "../organizations/members.service.js";
import { enqueueApprovalDecision } from "../notifications/notification-events.js";
import { dispatchNotificationAfterCommit } from "../notifications/notifications.service.js";
import {
  deploymentSummarySelect,
  environmentSummarySelect,
  evaluateReadiness,
  newestFirst,
  toDeploymentSummary,
} from "./readiness.service.js";

const linkLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const decisionSummarySelect = { decision: true, createdAt: true };
const receiptSelect = { ...decisionSummarySelect, note: true, confirmedName: true };
const decisionSelect = {
  ...receiptSelect, id: true, approvalRequestId: true, confirmedEmail: true, clientMutationId: true,
};
const summarySelect = {
  id: true, projectId: true, status: true, approverName: true, approverEmail: true,
  createdAt: true, expiresAt: true,
  environment: { select: environmentSummarySelect },
  deployment: { select: deploymentSummarySelect },
  decision: { select: decisionSummarySelect },
};
const detailSelect = {
  ...summarySelect, message: true, blockersAcknowledged: true, blockerNote: true,
  hiddenIssueIds: true, snapshot: true, createdById: true, withdrawnById: true,
  withdrawnAt: true, supersededAt: true, supersededById: true, supersededByRequestId: true,
  decision: { select: decisionSelect },
  linkRotations: {
    select: { id: true, rotatedById: true, createdAt: true, expiresAt: true },
    orderBy: newestFirst,
  },
};

const notOpen = () => new AppError(409, "APPROVAL_NOT_OPEN", "The approval request is no longer open");
const keyReused = () => new AppError(409, "IDEMPOTENCY_KEY_REUSED", "The mutation identifier was already used with different input");
const invalidToken = () => unauthorized("Invalid approval token");
const requestNotFound = () => notFound("Approval request not found");

function toSummary(row) {
  return {
    id: row.id,
    projectId: row.projectId,
    status: row.status,
    environment: row.environment,
    deployment: toDeploymentSummary(row.deployment),
    approverName: row.approverName,
    approverEmail: row.approverEmail,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    decision: row.decision ? {
      decision: row.decision.decision,
      createdAt: row.decision.createdAt.toISOString(),
    } : null,
  };
}

function toDetail(row) {
  return {
    ...toSummary(row),
    message: row.message,
    blockersAcknowledged: row.blockersAcknowledged,
    blockerNote: row.blockerNote,
    hiddenIssueIds: row.hiddenIssueIds,
    snapshot: anyFrozenApprovalSnapshotSchema.parse(row.snapshot.client),
    createdById: row.createdById,
    withdrawnAt: row.withdrawnAt?.toISOString() ?? null,
    withdrawnById: row.withdrawnById,
    supersededAt: row.supersededAt?.toISOString() ?? null,
    supersededByRequestId: row.supersededByRequestId,
    supersededById: row.supersededById,
    linkRotations: row.linkRotations.map((rotation) => ({
      ...rotation,
      createdAt: rotation.createdAt.toISOString(),
      expiresAt: rotation.expiresAt.toISOString(),
    })),
    decision: row.decision ? { ...row.decision, createdAt: row.decision.createdAt.toISOString() } : null,
  };
}

function issueLink(now) {
  const token = `pf_ap_${generateOpaqueToken()}`;
  const target = new URL("/approve", env.APP_URL);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("Invalid approval application URL");
  }
  target.hash = `token=${token}`;
  return {
    link: target.href,
    tokenHash: hashToken(token),
    expiresAt: new Date(now.getTime() + linkLifetimeMs),
  };
}

async function runTransaction(work, { creation = false } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(work, {
        isolationLevel: creation ? "Serializable" : "ReadCommitted",
      });
    } catch (error) {
      // An OPEN-slot or idempotency insert can collide with a commit that our
      // serializable snapshot could not see. Re-read both on a fresh snapshot.
      const sqlState = error?.meta?.driverAdapterError?.cause?.originalCode ?? error?.meta?.code;
      const retryable = error?.code === "P2034" || (creation && error?.code === "P2002") ||
        (error?.code === "P2010" && ["40001", "40P01"].includes(sqlState));
      if (!retryable || attempt >= 3) throw error;
    }
  }
}

async function lockManager(tx, organizationId, actorId) {
  await lockOrganizationMembership(tx, organizationId);
  // Row locks also force a retry if role or verification changed after the
  // serializable transaction took its snapshot while waiting for the org lock.
  const [member] = await tx.$queryRaw`
    SELECT m.role, u."emailVerifiedAt"
    FROM "OrganizationMember" m JOIN "User" u ON u.id = m."userId"
    WHERE m."organizationId" = ${organizationId}::uuid AND m."userId" = ${actorId}::uuid
    FOR SHARE OF m, u
  `;
  if (!member) throw notFound("Organization not found");
  if (!["OWNER", "ADMIN"].includes(member.role)) throw forbidden("Your role in this organization doesn't allow this");
  if (!member.emailVerifiedAt) {
    throw new AppError(403, "EMAIL_NOT_VERIFIED", "Please confirm your email address first");
  }
}

async function lockEnvironment(tx, projectId, environmentId) {
  const [environment] = await tx.$queryRaw`
    SELECT id FROM "Environment"
    WHERE id = ${environmentId}::uuid AND "projectId" = ${projectId}::uuid
    FOR NO KEY UPDATE
  `;
  if (!environment) throw notFound("Environment not found");
}

async function lockRequest(tx, id, projectId) {
  const [request] = await tx.$queryRaw`
    SELECT id FROM "ApprovalRequest"
    WHERE id = ${id}::uuid AND "projectId" = ${projectId}::uuid
    FOR UPDATE
  `;
  if (!request) throw requestNotFound();
}

export async function createApprovalRequest({ id: projectId, organizationId }, actorId, { emailLink: _emailLink, ...input }) {
  const { supersedeRequestId, ...fields } = input;
  const createPayloadHash = hashToken(JSON.stringify(input));
  return runTransaction(async (tx) => {
    await lockManager(tx, organizationId, actorId);

    const existing = await tx.approvalRequest.findUnique({
      where: { projectId_createdById_clientMutationId: {
        projectId, createdById: actorId, clientMutationId: input.clientMutationId,
      } },
      select: { ...detailSelect, createPayloadHash: true },
    });
    if (existing) {
      if (existing.createPayloadHash !== createPayloadHash) throw keyReused();
      return { request: toDetail(existing), link: null };
    }

    await lockEnvironment(tx, projectId, input.environmentId);
    const { issues, checklistBaseline, readiness } = await evaluateReadiness(tx, projectId, input.environmentId, input.deploymentId);
    if (supersedeRequestId) {
      await lockRequest(tx, supersedeRequestId, projectId);
      const replaced = await tx.approvalRequest.findUniqueOrThrow({
        where: { id: supersedeRequestId },
        select: { status: true, environmentId: true },
      });
      if (replaced.environmentId !== input.environmentId) throw requestNotFound();
      if (replaced.status !== "OPEN") throw notOpen();
    } else if (await tx.approvalRequest.findFirst({
      where: { environmentId: input.environmentId, status: "OPEN" },
      select: { id: true },
    })) {
      throw new AppError(409, "APPROVAL_ALREADY_OPEN", "An open approval request already exists for this environment");
    }

    if (readiness.totalBlockers > 0 && (!input.blockersAcknowledged || !input.blockerNote)) {
      throw new AppError(409, "APPROVAL_BLOCKERS_UNACKNOWLEDGED", "Acknowledge the blockers and add an internal note");
    }

    const hidden = new Set(input.hiddenIssueIds);
    const scopedIds = new Set(issues.filter((issue) => issue.environmentId !== null).map((issue) => issue.id));
    if (input.hiddenIssueIds.some((id) => !scopedIds.has(id))) {
      throw notFound("An issue to hide was not found in this environment");
    }

    const { name: projectName } = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { name: true } });
    const { environment, deployment } = readiness;
    const now = new Date();
    const client = frozenApprovalSnapshotV2Schema.parse({
      version: 2,
      projectName,
      environmentName: environment.name,
      deployment: {
        label: deployment.label,
        url: approvalDestinationUrl(deployment.url ?? environment.url),
        recordedAt: deployment.createdAt,
      },
      message: input.message,
      issues: readinessGroups.flatMap((group) => readiness.groups[group]
        .filter((issue) => !hidden.has(issue.id))
        .map(({ number, title }) => ({ number, title, state: approvalClientStates[group] }))),
      checklist: readiness.checklist.entries
        .filter(({ item }) => item.visibleToClient)
        .map(({ item, checked }) => ({ title: item.title, done: checked })),
      hasBlockers: readiness.totalBlockers > 0,
      createdAt: now.toISOString(),
    });
    const id = randomUUID();
    const { link, tokenHash, expiresAt } = issueLink(now);
    if (supersedeRequestId) {
      await tx.approvalRequest.update({
        where: { id: supersedeRequestId },
        data: { status: "SUPERSEDED", supersededByRequestId: id, supersededById: actorId, supersededAt: now },
        select: { id: true },
      });
    }
    const created = await tx.approvalRequest.create({
      data: {
        ...fields, id, projectId, createPayloadHash, createdById: actorId,
        snapshot: { version: 2, client, baseline: issues, checklistBaseline },
        tokenHash, expiresAt, createdAt: now,
      },
      select: detailSelect,
    });
    return { request: toDetail(created), link };
  }, { creation: true });
}

export async function listApprovalRequests(projectId, { environmentId, status, limit, cursor }) {
  if (environmentId && !await prisma.environment.findFirst({
    where: { id: environmentId, projectId },
    select: { id: true },
  })) throw notFound("Environment not found");

  const boundary = buildCursorWhere(cursor ? decodeDeploymentCursor(cursor) : null);
  const rows = await prisma.$transaction((tx) => tx.approvalRequest.findMany({
    where: { projectId, environmentId, status, ...boundary },
    orderBy: newestFirst,
    take: limit + 1,
    select: summarySelect,
  }), { isolationLevel: "RepeatableRead" });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    requests: page.map(toSummary),
    nextCursor: rows.length > limit ? encodeCursor(last.createdAt, last.id) : null,
  };
}

export async function getApprovalRequest(projectId, id) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.approvalRequest.findFirst({ where: { id, projectId }, select: detailSelect });
    if (!row) throw requestNotFound();

    const { issues, checklistBaseline, readiness } = await evaluateReadiness(tx, projectId, row.environment.id, row.deployment.id);
    const original = row.snapshot.baseline;
    const beforeById = new Map(original.map((issue) => [issue.id, issue]));
    const currentById = new Map(issues.map((issue) => [issue.id, issue]));
    const changedIssues = [];
    const newIssues = [];
    for (const current of issues) {
      const before = beforeById.get(current.id);
      if (!before) newIssues.push(current);
      else if (!isDeepStrictEqual(before, current)) changedIssues.push({ before, current });
    }
    return {
      request: toDetail(row),
      comparison: {
        changedIssues,
        newIssues,
        removedIssues: original.filter((issue) => !currentById.has(issue.id)),
        latestDeployment: readiness.latestDeployment,
        hasNewerDeployment: readiness.hasNewerDeployment,
        checklistChanged: !isDeepStrictEqual(
          row.snapshot.checklistBaseline ?? { deploymentId: row.deployment.id, entries: [] },
          checklistBaseline,
        ),
      },
    };
  }, { isolationLevel: "RepeatableRead" });
}

export async function countOpenApprovals(organizationId) {
  return prisma.approvalRequest.count({ where: { status: "OPEN", project: { organizationId } } });
}

export async function changeOpenApproval({ id: projectId, organizationId }, actorId, id, operation) {
  return runTransaction(async (tx) => {
    await lockManager(tx, organizationId, actorId);
    const scope = await tx.approvalRequest.findFirst({
      where: { id, projectId }, select: { environmentId: true },
    });
    if (!scope) throw requestNotFound();
    await lockEnvironment(tx, projectId, scope.environmentId);
    await lockRequest(tx, id, projectId);
    const row = await tx.approvalRequest.findUniqueOrThrow({ where: { id }, select: detailSelect });
    if (operation === "withdraw" && row.status === "WITHDRAWN") return { request: toDetail(row) };
    if (row.status !== "OPEN") throw notOpen();

    const now = new Date();
    if (operation === "withdraw") {
      const withdrawn = await tx.approvalRequest.update({
        where: { id },
        data: { status: "WITHDRAWN", withdrawnAt: now, withdrawnById: actorId },
        select: detailSelect,
      });
      return { request: toDetail(withdrawn) };
    }

    const { link, tokenHash, expiresAt } = issueLink(now);
    await tx.approvalLinkRotation.create({
      data: { approvalRequestId: id, rotatedById: actorId, createdAt: now, expiresAt },
      select: { id: true },
    });
    const rotated = await tx.approvalRequest.update({
      where: { id },
      data: { tokenHash, expiresAt },
      select: detailSelect,
    });
    return { request: toDetail(rotated), link };
  });
}

export async function findApprovalToken(tokenHash) {
  const approval = await prisma.approvalRequest.findUnique({ where: { tokenHash }, select: { id: true } });
  if (!approval) throw invalidToken();
  return approval.id;
}

function requireUnexpired(request, now = new Date()) {
  if (!request) throw invalidToken();
  if (request.expiresAt <= now) {
    throw new AppError(410, "APPROVAL_LINK_EXPIRED", "This approval link has expired");
  }
}

const toReceipt = ({ decision, note, confirmedName, createdAt }) => ({
  decision, note, confirmedName, createdAt: createdAt.toISOString(),
});

export async function getPublicApproval(id, tokenHash) {
  return prisma.$transaction(async (tx) => {
    const request = await tx.approvalRequest.findUnique({
      where: { id, tokenHash },
      select: { status: true, expiresAt: true, snapshot: true, decision: { select: receiptSelect } },
    });
    requireUnexpired(request);
    if (request.status === "WITHDRAWN" || request.status === "SUPERSEDED") return { status: request.status };
    return {
      status: request.status,
      expiresAt: request.expiresAt.toISOString(),
      snapshot: anyFrozenApprovalSnapshotSchema.parse(request.snapshot.client),
      decision: request.decision ? toReceipt(request.decision) : null,
    };
  }, { isolationLevel: "RepeatableRead" });
}

export async function recordPublicDecision(id, tokenHash, body, { ipAddress, userAgent }) {
  const { event, ...response } = await runTransaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ApprovalRequest" WHERE id = ${id}::uuid FOR UPDATE`;
    const request = await tx.approvalRequest.findUnique({
      where: { id, tokenHash },
      select: {
        status: true, expiresAt: true, approverEmail: true, createdById: true,
        project: { select: { organizationId: true } },
        decision: { select: decisionSelect },
      },
    });
    requireUnexpired(request);
    const input = publicApprovalDecisionSchema.parse(body);
    const now = new Date();
    requireUnexpired(request, now);
    const existing = request.decision;
    if (existing?.clientMutationId === input.clientMutationId) {
      if (existing.decision !== input.decision || existing.note !== input.note ||
          existing.confirmedName !== input.confirmedName || existing.confirmedEmail !== input.confirmedEmail) {
        throw keyReused();
      }
      return { created: false, status: existing.decision, decision: toReceipt(existing) };
    }
    if (request.status !== "OPEN") throw notOpen();
    if (request.approverEmail !== input.confirmedEmail) {
      throw new AppError(403, "APPROVER_EMAIL_MISMATCH", "Confirm the email address designated for this approval");
    }

    const decision = await tx.approvalDecision.create({
      data: {
        ...input,
        approvalRequestId: id,
        ipAddress: ipAddress?.slice(0, 45) ?? null,
        userAgent: userAgent?.slice(0, 512) ?? null,
        createdAt: now,
      },
      select: { ...receiptSelect, id: true },
    });
    await tx.approvalRequest.update({
      where: { id }, data: { status: input.decision }, select: { id: true },
    });
    const event = await enqueueApprovalDecision(tx, request.project.organizationId, decision.id, request.createdById);
    return { created: true, status: decision.decision, decision: toReceipt(decision), event };
  });
  if (event) dispatchNotificationAfterCommit(event);
  return response;
}
