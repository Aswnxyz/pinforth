import { createHash, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { env } from "../../config/env.js";
import { AppError, forbidden, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { storage } from "./storage.js";

export const attachmentSelect = {
  id: true, projectId: true, issueId: true, verificationId: true, contentType: true,
  size: true, originalFilename: true, width: true, height: true, thumbnailKey: true,
  clientUploadId: true, createdAt: true, expiresAt: true,
};
export const toAttachment = row => ({
  id: row.id, projectId: row.projectId, issueId: row.issueId, verificationId: row.verificationId,
  contentType: row.contentType, size: row.size, originalFilename: row.originalFilename,
  width: row.width, height: row.height, hasThumbnail: !!row.thumbnailKey,
  clientUploadId: row.clientUploadId, createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt?.toISOString() ?? null,
  ...(row.approvalRequestId ? { approvalRequestId: row.approvalRequestId } : {}),
});
const error = (status, code, message) => new AppError(status, code, message);
const invalid = () => error(400, "INVALID_ATTACHMENT", "Attachment is unavailable or outside this upload scope");
const unavailable = () => error(503, "STORAGE_UNAVAILABLE", "Attachment storage is temporarily unavailable");
export const uploaderKey = scope => scope.uploaderId ? `member:${scope.uploaderId}` : `guest:${scope.guestSessionId}`;

export async function authorizeAttachmentMember(tx, scope) {
  if (!scope.uploaderId) return;
  // Member removal takes FOR NO KEY UPDATE on this row. SHARE permits
  // concurrent uploads while preventing membership changes during the write.
  await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${scope.organizationId}::uuid FOR SHARE`;
  const member = await tx.organizationMember.findUnique({ where: { organizationId_userId: {
    organizationId: scope.organizationId, userId: scope.uploaderId,
  } } });
  if (!member) throw notFound();
  if (scope.approvalRequestId && !["OWNER", "ADMIN"].includes(member.role)) throw forbidden();
}

export async function lockProject(tx, projectId) {
  await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId}::uuid FOR UPDATE`;
}
async function lockIssue(tx, projectId, issueId) {
  const rows = await tx.$queryRaw`SELECT id FROM "Issue" WHERE id = ${issueId}::uuid AND "projectId" = ${projectId}::uuid FOR UPDATE`;
  if (!rows.length) throw notFound("Issue not found");
}
export async function findUploadIssue(projectId, number) {
  const issue = await prisma.issue.findUnique({ where: { projectId_number: { projectId, number } }, select: { id: true } });
  if (!issue) throw notFound("Issue not found");
  return issue.id;
}
export async function uploadAttachment(scope, fields, file, rawBytes, direct = false, authorize) {
  const key = uploaderKey(scope);
  const fingerprint = createHash("sha256").update(rawBytes).update(JSON.stringify({
    filename: file.originalFilename, purpose: fields.purpose, target: scope.intendedIssueId ?? null,
    direct, environment: scope.environmentId ?? null, round: scope.reviewRoundId ?? null,
    ...(scope.approvalRequestId ? { approvalRequestId: scope.approvalRequestId } : {}),
  })).digest("hex");
  const intent = await prisma.$transaction(async tx => {
    await authorizeAttachmentMember(tx, scope);
    await lockProject(tx, scope.projectId);
    if (scope.approvalRequestId) {
      const approval = await tx.approvalRequest.findFirst({
        where: { id: scope.approvalRequestId, projectId: scope.projectId }, select: { status: true },
      });
      if (!approval) throw notFound("Approval request not found");
      if (approval.status !== "OPEN") throw error(409, "APPROVAL_NOT_OPEN", "The approval request is no longer open");
    }
    const previous = await tx.attachment.findUnique({ where: { projectId_uploaderKey_clientUploadId: {
      projectId: scope.projectId, uploaderKey: key, clientUploadId: fields.clientUploadId,
    } } });
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw error(409, "IDEMPOTENCY_KEY_REUSED", "clientUploadId was used with different input");
      if (previous.state === "UPLOADING") throw error(409, "UPLOAD_IN_PROGRESS", "Upload is in progress; retry with the same input");
      if (previous.state !== "READY" || previous.deletedAt || (previous.expiresAt && previous.expiresAt <= new Date())) throw invalid();
      return { row: previous, created: false };
    }
    // Bound outstanding pending uploads as well as submission counts.
    const pendingCount = await tx.attachment.count({ where: { projectId: scope.projectId, uploaderKey: key,
      state: { in: ["UPLOADING", "READY"] }, issueId: null, verificationId: null, expiresAt: { gt: new Date() } } });
    if (pendingCount >= (scope.guestSessionId ? 3 : 30)) throw error(409, "ATTACHMENT_LIMIT", "Too many pending uploads");
    const id = randomUUID();
    const row = await tx.attachment.create({ data: {
      id, ...scope, uploaderKey: key, purpose: fields.purpose,
      storageKey: `attachments/${id}/file`, thumbnailKey: file.thumbnail ? `attachments/${id}/thumbnail` : null,
      contentType: file.contentType, size: file.size, originalFilename: file.originalFilename,
      width: file.width, height: file.height, clientUploadId: fields.clientUploadId, fingerprint,
      state: "UPLOADING", expiresAt: new Date(Date.now() + 86400_000),
    } });
    return { row, created: true };
  });
  if (!intent.created) return { attachment: toAttachment(intent.row), created: false };
  try {
    const row = await prisma.$transaction(async tx => {
      await authorizeAttachmentMember(tx, scope);
      if (authorize) await authorize(tx);
      // Issue before attachment lock matches consumption/deletion lock order.
      if (direct) await lockIssue(tx, scope.projectId, scope.intendedIssueId);
      await tx.$queryRaw`SELECT id FROM "Attachment" WHERE id = ${intent.row.id}::uuid FOR UPDATE`;
      const current = await tx.attachment.findUnique({ where: { id: intent.row.id } });
      if (current.state !== "UPLOADING") throw invalid();
      if (direct) {
        const count = await tx.attachment.count({ where: { issueId: scope.intendedIssueId, verificationId: null, deletedAt: null, state: "READY" } });
        if (count >= 10) throw error(409, "ATTACHMENT_LIMIT", "At most ten attachments per issue");
      }
      await storage.put(current.storageKey, file.body, file.contentType);
      if (file.thumbnail) await storage.put(current.thumbnailKey, file.thumbnail, "image/webp");
      const updated = await tx.attachment.update({ where: { id: current.id }, data: {
        state: "READY", ...(direct ? { issueId: scope.intendedIssueId, expiresAt: null } : {}),
      } });
      if (direct) await attachmentActivity(tx, updated.issueId, scope.uploaderId, "ATTACHMENT_ADDED", updated);
      return updated;
    }, { timeout: 120000, maxWait: 10000 });
    return { attachment: toAttachment(row), created: true };
  } catch (err) {
    // A committed intent survives a failed storage operation or finalization.
    // The grace protects against late completion of timed-out object requests.
    await prisma.attachment.updateMany({ where: { id: intent.row.id, state: "UPLOADING" },
      data: { state: "DELETING", deletedAt: new Date() } }).catch(() => {});
    if (err instanceof AppError) throw err;
    throw unavailable();
  }
}

export async function attachmentActivity(tx, issueId, actorId, type, row) {
  await tx.issueActivity.create({ data: { issueId, actorId: actorId ?? null, type,
    newValue: { attachmentId: row.id, originalFilename: row.originalFilename } } });
}

// Caller owns the issue or approval request lock (or has just inserted the issue). Each pending row
// is locked in stable order, shared with cleanup; any failure rolls back all IDs.
export async function consumeAttachments(tx, ids = [], scope, owner) {
  const limit = scope.approvalRequestId ? 5 : scope.guestSessionId ? 3 : 10;
  if (ids.length > limit || new Set(ids).size !== ids.length) throw invalid();
  const rows = [];
  for (const id of [...ids].sort()) {
    await tx.$queryRaw`SELECT id FROM "Attachment" WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.attachment.findUnique({ where: { id } });
    if (!row || row.projectId !== scope.projectId || row.organizationId !== scope.organizationId
      || row.uploaderKey !== uploaderKey(scope) || row.purpose !== scope.purpose
      || row.state !== "READY" || row.deletedAt || row.issueId || row.verificationId || row.approvalDecisionId
      || (row.approvalRequestId ?? null) !== (scope.approvalRequestId ?? null)
      || !row.expiresAt || row.expiresAt <= new Date()
      || (row.intendedIssueId ?? null) !== (scope.intendedIssueId ?? null)
      || (row.guestSessionId && (row.environmentId !== scope.environmentId || row.reviewRoundId !== scope.reviewRoundId || row.guestLinkId !== scope.guestLinkId))) throw invalid();
    rows.push(await tx.attachment.update({ where: { id }, data: { ...owner, expiresAt: null } }));
  }
  if (owner.issueId && !owner.verificationId) for (const row of rows) await attachmentActivity(tx, owner.issueId, scope.uploaderId, "ATTACHMENT_ADDED", row);
  return rows;
}

const lockBusy = err => /55P03|could not obtain lock/i.test(`${err?.meta?.code ?? ""} ${err?.message ?? ""}`);

// Releases an unused upload by the uploader's own id, so its slot frees up at
// once. Unknown ids succeed: an upload whose answer never arrived may not exist.
export async function releasePendingUpload(scope, clientUploadId) {
  return prisma.$transaction(async tx => {
    const found = await tx.attachment.findUnique({ where: { projectId_uploaderKey_clientUploadId: {
      projectId: scope.projectId, uploaderKey: uploaderKey(scope), clientUploadId,
    } }, select: { id: true } });
    if (!found) return { released: true };
    try {
      // A finalizing upload holds this lock; never wait on its storage write.
      await tx.$queryRaw`SELECT id FROM "Attachment" WHERE id = ${found.id}::uuid FOR UPDATE NOWAIT`;
    } catch (err) {
      if (lockBusy(err)) throw error(409, "UPLOAD_IN_PROGRESS", "Upload is in progress; retry shortly");
      throw err;
    }
    const row = await tx.attachment.findUnique({ where: { id: found.id } });
    if (row.issueId || row.verificationId || row.approvalDecisionId) throw error(409, "ATTACHMENT_IN_USE", "This upload is already part of a submission");
    // An abandoned UPLOADING intent fails finalization once marked; cleanup purges objects.
    if (row.state === "READY" || row.state === "UPLOADING") {
      await tx.attachment.update({ where: { id: row.id }, data: { state: "DELETING", deletedAt: new Date() } });
    }
    return { released: true };
  });
}

export async function removeAttachment(projectId, number, id, actorId, role) {
  return prisma.$transaction(async tx => {
    const project = await tx.project.findUnique({ where: { id: projectId } });
    if (!project) throw notFound();
    await authorizeAttachmentMember(tx, { organizationId: project.organizationId, uploaderId: actorId });
    const member = await tx.organizationMember.findUnique({ where: { organizationId_userId: {
      organizationId: project.organizationId, userId: actorId,
    } } });
    role = member.role;
    const issueId = await findUploadIssue(projectId, number);
    await lockIssue(tx, projectId, issueId);
    await tx.$queryRaw`SELECT id FROM "Attachment" WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.attachment.findFirst({ where: { id, projectId } });
    if (!row || row.issueId !== issueId) throw notFound();
    if (row.verificationId) throw error(409, "IMMUTABLE_EVIDENCE", "Verification evidence cannot be removed");
    if (row.uploaderId !== actorId && !["OWNER", "ADMIN"].includes(role)) throw forbidden();
    if (!row.deletedAt) {
      await tx.attachment.update({ where: { id }, data: { state: "DELETING", deletedAt: new Date(), deletedById: actorId } });
      await attachmentActivity(tx, issueId, actorId, "ATTACHMENT_REMOVED", row);
    }
    return { deleted: true };
  });
}

const signingKey = () => new TextEncoder().encode(env.ATTACHMENT_SIGNING_SECRET ?? env.JWT_ACCESS_SECRET);
export async function attachmentDetails(projectId, id, userId) {
  const row = await prisma.attachment.findFirst({ where: { id, projectId, state: "READY", deletedAt: null } });
  if (!row || (row.expiresAt && row.expiresAt <= new Date())) throw notFound();
  if (!row.issueId && !row.approvalDecisionId && row.uploaderId !== userId) throw notFound();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const sign = async thumbnail => `${env.API_PUBLIC_URL}/api/v1/attachment-files/${await new SignJWT({ attachmentId: id, userId, thumbnail })
    .setProtectedHeader({ alg: "HS256" }).setAudience("attachment-file").setExpirationTime(expires).sign(signingKey())}`;
  return { ...toAttachment(row), fileUrl: await sign(false), thumbnailUrl: row.thumbnailKey ? await sign(true) : null,
    linksExpireAt: new Date(expires * 1000).toISOString() };
}
export async function resolveDelivery(token, authenticateEvidence) {
  let payload;
  try { ({ payload } = await jwtVerify(token, signingKey(), { algorithms: ["HS256"], audience: "attachment-file" })); }
  catch { throw notFound(); }
  const row = await prisma.attachment.findFirst({ where: { id: payload.attachmentId, state: "READY", deletedAt: null } });
  if (!row || (row.expiresAt && row.expiresAt <= new Date()) || (payload.thumbnail && !row.thumbnailKey)) throw notFound();
  const member = await prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId: row.organizationId, userId: payload.userId } } });
  if (!member || (!row.issueId && !row.approvalDecisionId && row.uploaderId !== payload.userId)) throw notFound();
  if (row.purpose === "APPROVAL_EVIDENCE" && await authenticateEvidence() !== payload.userId) throw notFound();
  let body;
  try { body = await storage.get(payload.thumbnail ? row.thumbnailKey : row.storageKey); } catch { throw unavailable(); }
  return { row, body, thumbnail: payload.thumbnail };
}

export async function cleanupAttachments(limit = 100) {
  const bounded = Math.max(1, Math.min(100, limit));
  const stale = new Date(Date.now() - 15 * 60 * 1000);
  const candidates = await prisma.attachment.findMany({
    where: { OR: [
      { state: { in: ["DELETING", "UPLOADING"] }, createdAt: { lt: stale } },
      { state: "READY", issueId: null, verificationId: null, expiresAt: { lte: new Date() } },
    ] }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: bounded,
  });
  let purged = 0; let failed = 0;
  // Commit each result separately so a later timeout cannot roll back earlier
  // deletion acknowledgements. Recheck eligibility after taking the row lock.
  for (const candidate of candidates) {
    try {
      const result = await prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw`
          SELECT * FROM "Attachment" WHERE id = ${candidate.id}::uuid AND (
            (state IN ('DELETING','UPLOADING') AND "createdAt" < now() - interval '15 minutes')
            OR (state = 'READY' AND "issueId" IS NULL AND "verificationId" IS NULL AND "expiresAt" <= now())
          ) FOR UPDATE SKIP LOCKED`;
        const row = rows[0]; if (!row) return null;
        await tx.attachment.update({ where: { id: row.id }, data: { state: "DELETING", deletedAt: row.deletedAt ?? new Date() } });
        try {
          await storage.delete(row.storageKey);
          if (row.thumbnailKey) await storage.delete(row.thumbnailKey);
          await tx.attachment.update({ where: { id: row.id }, data: { state: "DELETED", purgedAt: new Date() } });
          return "purged";
        } catch { return "failed"; }
      }, { timeout: 120000, maxWait: 10000 });
      if (result === "purged") purged++;
      if (result === "failed") failed++;
    } catch { failed++; }
  }
  return { purged, failed };
}
