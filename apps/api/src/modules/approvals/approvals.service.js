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
import { consumeAttachments } from "../attachments/attachments.service.js";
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

import { enqueueApprovalLinkEmails, invalidatePendingApprovalLinkEmails } from "./approval-link-email.service.js";

const linkLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const decisionSummarySelect = { decision: true, createdAt: true };
const receiptSelect = { ...decisionSummarySelect, note: true, confirmedName: true };
const attributionSelect = { source: true, method: true, recordedBy: { select: { name: true } } };
const decisionSelect = {
  ...receiptSelect, id: true, approvalRequestId: true, confirmedEmail: true, clientMutationId: true,
};
const approverSelect = {
  id: true, position: true, name: true, email: true, expiresAt: true,
  decision: { select: { ...decisionSummarySelect, ...attributionSelect } },
};
const orderedApprovers = { orderBy: { position: "asc" }, select: approverSelect };
const summarySelect = {
  id: true, projectId: true, status: true,
  createdAt: true, expiresAt: true, approverName: true, approverEmail: true,
  environment: { select: environmentSummarySelect },
  deployment: { select: deploymentSummarySelect },
  approvers: orderedApprovers,
};
const detailSelect = {
  ...summarySelect, message: true, blockersAcknowledged: true, blockerNote: true,
  hiddenIssueIds: true, snapshot: true, createdById: true, withdrawnById: true,
  withdrawnAt: true, supersededAt: true, supersededById: true, supersededByRequestId: true,
  approvers: {
    ...orderedApprovers, select: {
      ...approverSelect, decision: { select: {
        ...decisionSelect, ...attributionSelect, recordedById: true, evidenceNote: true,
        evidence: { select: { id: true }, orderBy: { id: "asc" } },
      } },
    },
  },
  linkRotations: {
    select: { id: true, approverId: true, rotatedById: true, createdAt: true, expiresAt: true },
    orderBy: newestFirst,
  },
};

const notOpen = () => new AppError(409, "APPROVAL_NOT_OPEN", "The approval request is no longer open");
const keyReused = () => new AppError(409, "IDEMPOTENCY_KEY_REUSED", "The mutation identifier was already used with different input");
const invalidToken = () => unauthorized("Invalid approval token");
const requestNotFound = () => notFound("Approval request not found");

const onBehalfAttribution = (row) => row?.source === "TEAM_ON_BEHALF"
  ? { source: row.source, method: row.method, recordedByName: row.recordedBy?.name ?? "A team member" }
  : {};

const toDecisionSummary = (row) => row ? { decision: row.decision, createdAt: row.createdAt.toISOString() } : null;
const toTeamEvidence = (row) => row?.source === "TEAM_ON_BEHALF" ? {
  ...onBehalfAttribution(row), recordedById: row.recordedById, evidenceNote: row.evidenceNote,
  evidenceIds: row.evidence.map(({ id }) => id),
} : {};

function toSummary(row) {
  const approvers = row.approvers.map(({ decision, expiresAt, ...approver }) => ({
    ...approver, expiresAt: expiresAt.toISOString(), decision: toDecisionSummary(decision),
    decisionSource: decision?.source ?? null,
    ...onBehalfAttribution(decision),
  }));
  const [first] = approvers;
  // Legacy identity is display-only. Link operations still require an approver row.
  return {
    id: row.id,
    projectId: row.projectId,
    status: row.status,
    environment: row.environment,
    deployment: toDeploymentSummary(row.deployment),
    approverName: first?.name ?? row.approverName ?? "",
    approverEmail: first?.email ?? row.approverEmail ?? "",
    approvers,
    approvalProgress: { approved: approvers.filter((approver) => approver.decision?.decision === "APPROVED").length, total: approvers.length },
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    decision: first?.decision ?? null,
  };
}

function toDetail(row) {
  const legacyDecision = row.approvers[0]?.decision;
  const { source: _source, method: _method, recordedBy: _recorder, recordedById: _id,
    evidence: _evidence, evidenceNote: _note, ...legacyFields } = legacyDecision ?? {};
  const summary = toSummary(row);
  return {
    ...summary,
    approvers: summary.approvers.map((entry, index) => ({
      ...entry, ...toTeamEvidence(row.approvers[index].decision),
    })),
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
    decision: legacyDecision ? {
      ...legacyFields, createdAt: legacyDecision.createdAt.toISOString(), ...toTeamEvidence(legacyDecision),
    } : null,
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

async function runTransaction(work, { creation = false, retryUnique = creation } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(work, {
        isolationLevel: creation ? "Serializable" : "ReadCommitted",
      });
    } catch (error) {
      // An OPEN-slot or idempotency insert can collide with a commit that our
      // serializable snapshot could not see. Re-read both on a fresh snapshot.
      const sqlState = error?.meta?.driverAdapterError?.cause?.originalCode ?? error?.meta?.code ??
        error?.cause?.originalCode ?? error?.originalCode;
      const retryable = error?.code === "P2034" || (retryUnique && error?.code === "P2002") ||
        ["40001", "40P01"].includes(sqlState);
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

export async function createApprovalRequest(
  { id: projectId, organizationId }, actorId, { emailLink, ...input }, rawBody,
) {
  const { supersedeRequestId, approverName, approverEmail, approvers, ...fields } = input;
  const recipients = approvers ?? [{ name: approverName, email: approverEmail }];
  const { emailLink: _rawEmailLink, ...rawPayload } = rawBody;
  const createPayloadHash = hashToken(JSON.stringify(rawPayload));
  // Existing single-approver clients can replay equivalent normalized input.
  const legacyCreatePayloadHash = approvers ? null : hashToken(JSON.stringify(input));
  return runTransaction(async (tx) => {
    await lockManager(tx, organizationId, actorId);

    const existing = await tx.approvalRequest.findUnique({
      where: { projectId_createdById_clientMutationId: {
        projectId, createdById: actorId, clientMutationId: input.clientMutationId,
      } },
      select: { ...detailSelect, createPayloadHash: true, legacyCreatePayloadHash: true },
    });
    if (existing) {
      const legacyReplay = legacyCreatePayloadHash !== null && existing.legacyCreatePayloadHash === legacyCreatePayloadHash;
      if (existing.createPayloadHash !== createPayloadHash && !legacyReplay) throw keyReused();
      return { request: toDetail(existing), links: [] };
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
      await invalidatePendingApprovalLinkEmails(tx, supersedeRequestId);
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
    const issued = recipients.map((recipient, position) => ({ ...recipient, position, id: randomUUID(), ...issueLink(now) }));
    if (supersedeRequestId) {
      await tx.approvalRequest.update({
        where: { id: supersedeRequestId },
        data: { status: "SUPERSEDED", supersededByRequestId: id, supersededById: actorId, supersededAt: now },
        select: { id: true },
      });
    }
    const created = await tx.approvalRequest.create({
      data: {
        ...fields, id, projectId, createPayloadHash, legacyCreatePayloadHash, createdById: actorId,
        snapshot: { version: 2, client, baseline: issues, checklistBaseline },
        approvers: { create: issued.map(({ link: _link, ...approver }) => ({ ...approver, createdAt: now })) },
        expiresAt: issued[0].expiresAt, createdAt: now,
      },
      select: detailSelect,
    });
    const links = await enqueueApprovalLinkEmails(tx, organizationId, id,
      issued.map(({ id: approverId, link }) => ({ approverId, link })), emailLink);
    return { request: toDetail(created), links };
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

export async function changeOpenApproval({ id: projectId, organizationId }, actorId, id, operation, { approverId, clientMutationId, emailLink } = {}) {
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
    if (operation === "link" && !approverId && row.approvers.length !== 1) {
      if (row.status !== "OPEN") throw notOpen();
      throw new AppError(409, "APPROVER_REQUIRED", "Choose the approver whose link you want to replace");
    }
    const now = new Date();
    if (operation === "withdraw") {
      if (row.status !== "OPEN") throw notOpen();
      await invalidatePendingApprovalLinkEmails(tx, id);
      const withdrawn = await tx.approvalRequest.update({
        where: { id },
        data: { status: "WITHDRAWN", withdrawnAt: now, withdrawnById: actorId },
        select: detailSelect,
      });
      return { request: toDetail(withdrawn) };
    }

    const approver = approverId ? row.approvers.find((entry) => entry.id === approverId) : row.approvers[0];
    if (approver && clientMutationId) {
      const existing = await tx.approvalLinkRotation.findUnique({
        where: { approvalRequestId_approverId_clientMutationId: {
          approvalRequestId: id, approverId: approver.id, clientMutationId,
        } },
        select: { id: true },
      });
      if (existing) return { request: toDetail(row), replayed: true, link: null, approverId: approver.id };
    }
    if (approver?.decision) {
      throw new AppError(409, "APPROVER_ALREADY_DECIDED", "The approval request is closed or the approver has already decided");
    }
    if (row.status !== "OPEN") throw notOpen();
    if (!approver) throw notFound("Approver not found");
    await invalidatePendingApprovalLinkEmails(tx, id, approver.id);

    const { link, tokenHash, expiresAt } = issueLink(now);
    await tx.approvalApprover.update({
      where: { id: approver.id }, data: { tokenHash, expiresAt }, select: { id: true },
    });
    await tx.approvalLinkRotation.create({
      data: { approvalRequestId: id, approverId: approver.id, clientMutationId, rotatedById: actorId, createdAt: now, expiresAt },
      select: { id: true },
    });
    const latestExpiry = new Date(Math.max(expiresAt.getTime(), ...row.approvers
      .filter((entry) => entry.id !== approver.id).map((entry) => entry.expiresAt.getTime())));
    const rotated = await tx.approvalRequest.update({
      where: { id }, data: { expiresAt: latestExpiry }, select: detailSelect,
    });
    const [issued] = await enqueueApprovalLinkEmails(tx, organizationId, id, [{ approverId: approver.id, link }], emailLink);
    return { request: toDetail(rotated), replayed: false, link, issued };
  });
}

export async function findApprovalToken(tokenHash) {
  const approver = await prisma.approvalApprover.findUnique({
    where: { tokenHash }, select: { id: true, approvalRequestId: true },
  });
  if (!approver) throw invalidToken();
  return approver;
}

function requireUnexpired(request, now = new Date()) {
  if (!request) throw invalidToken();
  if (request.expiresAt <= now) {
    throw new AppError(410, "APPROVAL_LINK_EXPIRED", "This approval link has expired");
  }
}

// The PDF uses the frozen client copy and explicitly selected decision fields.
const signoffRequestSelect = {
  id: true,
  status: true,
  createdAt: true,
  snapshot: true,
  project: { select: { slug: true, organization: { select: { name: true } } } },
  deployment: { select: { commitSha: true } },
};
const teamSignoffSelect = {
  ...signoffRequestSelect,
  approvers: {
    orderBy: { position: "asc" },
    select: {
      name: true,
      email: true,
      decision: {
        select: {
          ...decisionSummarySelect,
          ...attributionSelect,
          recordedById: true,
          note: true,
          requestStatusAfterDecision: true,
          _count: { select: { evidence: true } },
        },
      },
    },
  },
};

export async function getTeamSignoff(projectId, id) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.approvalRequest.findUnique({ where: { id, projectId }, select: teamSignoffSelect });
    if (!row) throw requestNotFound();
    return row;
  }, { isolationLevel: "RepeatableRead" });
}

export async function getPublicSignoff({ id, tokenHash }) {
  return prisma.$transaction(async (tx) => {
    const approver = await tx.approvalApprover.findUnique({
      where: { id, tokenHash },
      select: {
        expiresAt: true,
        decision: { select: { ...receiptSelect, ...attributionSelect, recordedById: true, requestStatusAfterDecision: true } },
        approvalRequest: {
          select: {
            ...signoffRequestSelect,
            approvers: {
              orderBy: { position: "asc" },
              select: { id: true, name: true, decision: { select: { decision: true, source: true } } },
            },
          },
        },
      },
    });
    requireUnexpired(approver);
    const request = approver.approvalRequest;
    if (request.status !== "APPROVED" && request.status !== "CHANGES_REQUESTED") {
      throw new AppError(409, "APPROVAL_NOT_DECIDED", "The approval request has not reached a final decision");
    }
    return {
      ...request,
      approvers: request.approvers.map(({ id: approverId, name, decision }) => ({
        name, isViewer: approverId === id, decision: approverId === id ? approver.decision : decision,
      })),
    };
  }, { isolationLevel: "RepeatableRead" });
}

const toReceipt = (row) => ({
  decision: row.decision, note: row.note, confirmedName: row.confirmedName, createdAt: row.createdAt.toISOString(),
  ...onBehalfAttribution(row),
});

export async function getPublicApproval({ id, tokenHash }) {
  return prisma.$transaction(async (tx) => {
    const approver = await tx.approvalApprover.findUnique({
      where: { id, tokenHash },
      select: {
        expiresAt: true, decision: { select: { ...receiptSelect, ...attributionSelect } },
        approvalRequest: {
          select: {
            status: true, snapshot: true,
            approvers: {
              orderBy: { position: "asc" },
              select: { id: true, name: true, decision: { select: { decision: true, source: true } } },
            },
          },
        },
      },
    });
    requireUnexpired(approver);
    const request = approver.approvalRequest;
    if (request.status === "WITHDRAWN" || request.status === "SUPERSEDED") return { status: request.status };
    return {
      status: request.status,
      expiresAt: approver.expiresAt.toISOString(),
      snapshot: anyFrozenApprovalSnapshotSchema.parse(request.snapshot.client),
      decision: approver.decision ? toReceipt(approver.decision) : null,
      approvers: request.approvers.map((entry) => ({
        name: entry.name, isYou: entry.id === id, decision: entry.decision?.decision ?? null,
        onBehalf: entry.decision?.source === "TEAM_ON_BEHALF",
      })),
    };
  }, { isolationLevel: "RepeatableRead" });
}

export async function recordPublicDecision({ id, approvalRequestId, tokenHash }, body, { ipAddress, userAgent }) {
  const { event, ...response } = await runTransaction(async (tx) => {
    // Re-read the token and every decision under the same request lock used by
    // link replacement, withdrawal and supersession.
    await tx.$queryRaw`SELECT id FROM "ApprovalRequest" WHERE id = ${approvalRequestId}::uuid FOR UPDATE`;
    const approver = await tx.approvalApprover.findUnique({
      where: { id, tokenHash, approvalRequestId },
      select: {
        expiresAt: true, email: true,
        decision: { select: { ...decisionSelect, source: true, requestStatusAfterDecision: true } },
        approvalRequest: {
          select: { status: true, createdById: true, project: { select: { organizationId: true } } },
        },
      },
    });
    requireUnexpired(approver);
    const request = approver.approvalRequest;
    const input = publicApprovalDecisionSchema.parse(body);
    const now = new Date();
    requireUnexpired(approver, now);
    const existing = approver.decision;
    if (existing?.source === "APPROVER_LINK" && existing.clientMutationId === input.clientMutationId) {
      if (existing.decision !== input.decision || existing.note !== input.note ||
          existing.confirmedName !== input.confirmedName || existing.confirmedEmail !== input.confirmedEmail) {
        throw keyReused();
      }
      return { created: false, status: existing.requestStatusAfterDecision, decision: toReceipt(existing) };
    }
    if (request.status !== "OPEN" || existing) throw notOpen();
    if (approver.email !== input.confirmedEmail) {
      throw new AppError(403, "APPROVER_EMAIL_MISMATCH", "Confirm the email address designated for this approval");
    }

    const { status, decision } = await finalizeDecision(tx, {
      ...input, approvalRequestId, approverId: id,
      ipAddress: ipAddress?.slice(0, 45) ?? null,
      userAgent: userAgent?.slice(0, 512) ?? null,
      createdAt: now,
    });
    const event = await enqueueApprovalDecision(tx, request.project.organizationId, decision.id, request.createdById);
    return { created: true, status, decision: toReceipt(decision), event };
  });
  if (event) dispatchNotificationAfterCommit(event);
  return response;
}

// Both decision channels already hold the request lock when finalizing.
async function finalizeDecision(tx, fields) {
  const { approvalRequestId, approverId } = fields;
  let status = fields.decision;
  if (status === "APPROVED" && await tx.approvalApprover.findFirst({
    where: { approvalRequestId, id: { not: approverId }, decision: { is: null } }, select: { id: true },
  })) status = "OPEN";

  const decision = await tx.approvalDecision.create({
    data: { ...fields, requestStatusAfterDecision: status },
    select: { ...receiptSelect, id: true },
  });
  if (status !== "OPEN") {
    await tx.approvalRequest.update({ where: { id: approvalRequestId }, data: { status }, select: { id: true } });
  }
  return { status, decision };
}

export async function recordDecisionOnBehalf({ id: projectId, organizationId }, actorId, approvalRequestId, approverId, input) {
  const { evidenceIds, ...fields } = input;
  const { event, ...response } = await runTransaction(async (tx) => {
    await lockManager(tx, organizationId, actorId);
    await lockRequest(tx, approvalRequestId, projectId);

    const previous = await tx.approvalDecision.findUnique({
      where: { recordedById_clientMutationId: { recordedById: actorId, clientMutationId: fields.clientMutationId } },
      select: {
        id: true, approvalRequestId: true, approverId: true, decision: true, method: true, note: true,
        evidenceNote: true, requestStatusAfterDecision: true, evidence: { select: { id: true }, orderBy: { id: "asc" } },
      },
    });
    if (previous) {
      if (previous.approvalRequestId !== approvalRequestId || previous.approverId !== approverId ||
          previous.decision !== fields.decision || previous.method !== fields.method ||
          previous.note !== fields.note || previous.evidenceNote !== fields.evidenceNote ||
          !isDeepStrictEqual(previous.evidence.map(({ id }) => id), evidenceIds)) throw keyReused();
      return { created: false, status: previous.requestStatusAfterDecision, decisionId: previous.id };
    }

    const approver = await tx.approvalApprover.findUnique({
      where: { id: approverId, approvalRequestId },
      select: {
        name: true, email: true, decision: { select: { id: true } },
        approvalRequest: { select: { status: true, createdById: true } },
      },
    });
    if (!approver) throw notFound("Approver not found");
    if (approver.decision || approver.approvalRequest.status !== "OPEN") {
      throw new AppError(409, "APPROVER_ALREADY_DECIDED", "The approval request is closed or the approver has already decided");
    }

    const { status, decision } = await finalizeDecision(tx, {
      ...fields, approvalRequestId, approverId, source: "TEAM_ON_BEHALF", recordedById: actorId,
      confirmedName: approver.name, confirmedEmail: approver.email,
    });
    await consumeAttachments(tx, evidenceIds, {
      organizationId, projectId, uploaderId: actorId, purpose: "APPROVAL_EVIDENCE", approvalRequestId,
    }, { approvalDecisionId: decision.id });
    const event = await enqueueApprovalDecision(tx, organizationId, decision.id, approver.approvalRequest.createdById);
    return { created: true, status, decisionId: decision.id, event };
  }, { retryUnique: true });
  if (event) dispatchNotificationAfterCommit(event);
  return response;
}
