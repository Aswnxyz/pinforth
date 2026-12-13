import { AppError, forbidden, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { lockOrganizationMembership } from "../organizations/members.service.js";
import { aiGenerationUnavailableReason } from "./ai-client.js";

export async function aiDatabaseTime(tx) {
  const [row] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
  return row.now;
}

export function aiMonth(now) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1)),
    end: new Date(Date.UTC(year, month + 1, 1)),
  };
}

export function countAiMonth(tx, organizationId, { start, end }) {
  return tx.aiSuggestion.count({ where: { organizationId, createdAt: { gte: start, lt: end } } });
}

// Caller takes the organization lock first, matching membership mutations.
export async function requireVerifiedAiMember(tx, organizationId, actorId, ownerOnly = false) {
  const [member] = await tx.$queryRaw`
    SELECT m.role, u."emailVerifiedAt"
    FROM "OrganizationMember" m JOIN "User" u ON u.id = m."userId"
    WHERE m."organizationId" = ${organizationId}::uuid AND m."userId" = ${actorId}::uuid
    FOR SHARE OF m, u
  `;
  if (!member) throw notFound("Organization not found");
  if (ownerOnly && member.role !== "OWNER") {
    throw forbidden("Only workspace owners can change AI settings");
  }
  if (!member.emailVerifiedAt) {
    throw new AppError(403, "EMAIL_NOT_VERIFIED", "Please confirm your email address first");
  }
}

async function settingsResponse(tx, { id, aiEnabled, aiMonthlyLimit }, now, available) {
  const month = aiMonth(now);
  return {
    enabled: aiEnabled,
    available,
    monthlyLimit: aiMonthlyLimit,
    usedThisMonth: await countAiMonth(tx, id, month),
    resetsAt: month.end.toISOString(),
  };
}

const settingsSelect = { id: true, aiEnabled: true, aiMonthlyLimit: true };

export async function readAiSettings(organizationId) {
  const available = (await aiGenerationUnavailableReason()) === null;
  return prisma.$transaction(async (tx) => {
    const row = await tx.organization.findUnique({ where: { id: organizationId }, select: settingsSelect });
    if (!row) throw notFound("Organization not found");
    return settingsResponse(tx, row, await aiDatabaseTime(tx), available);
  }, { isolationLevel: "RepeatableRead" });
}

export async function writeAiSettings(organizationId, actorId, enabled) {
  const available = (await aiGenerationUnavailableReason()) === null;
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembership(tx, organizationId);
    await requireVerifiedAiMember(tx, organizationId, actorId, true);
    const now = await aiDatabaseTime(tx);
    const current = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: settingsSelect });
    const row = enabled === current.aiEnabled ? current : await tx.organization.update({
      where: { id: organizationId },
      data: {
        aiEnabled: enabled,
        aiEnabledAt: enabled ? now : null,
        aiEnabledById: enabled ? actorId : null,
      },
      select: settingsSelect,
    });
    return settingsResponse(tx, row, now, available);
  }, { isolationLevel: "ReadCommitted" });
}
