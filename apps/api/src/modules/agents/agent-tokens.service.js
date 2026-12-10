import { AGENT_TOKEN_PREFIX, AGENT_TOKENS_PER_PROJECT, agentTokenSecretSchema } from "@pinforth/shared";
import { AppError, forbidden, notFound, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { generateOpaqueToken, hashToken } from "../auth/tokens.js";
import { lockOrganizationMembership } from "../organizations/members.service.js";

const metadataSelect = {
  id: true, name: true, canAddNotes: true, createdAt: true, expiresAt: true, lastUsedAt: true, revokedAt: true,
  createdBy: { select: { id: true, name: true } },
};
const toMetadata = token => ({
  ...token,
  createdAt: token.createdAt.toISOString(),
  expiresAt: token.expiresAt.toISOString(),
  lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
  revokedAt: token.revokedAt?.toISOString() ?? null,
});

async function requireManager(tx, scope, actorId) {
  await lockOrganizationMembership(tx, scope.organizationId);
  const member = await tx.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId: scope.organizationId, userId: actorId } },
    select: { role: true, user: { select: { emailVerifiedAt: true } } },
  });
  if (!member) throw notFound("Organization not found");
  if (member.role !== "OWNER" && member.role !== "ADMIN") throw forbidden();
  if (!member.user.emailVerifiedAt) throw new AppError(403, "EMAIL_NOT_VERIFIED", "Please confirm your email address first");
}

async function databaseTime(tx) {
  const [row] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
  return row.now;
}

export async function listAgentTokens(scope) {
  const tokens = await prisma.agentToken.findMany({
    where: scope, select: metadataSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return { tokens: tokens.map(toMetadata) };
}

export function createAgentToken(scope, actorId, input) {
  return prisma.$transaction(async (tx) => {
    await requireManager(tx, scope, actorId);
    const now = await databaseTime(tx);
    const count = await tx.agentToken.count({ where: { ...scope, revokedAt: null, expiresAt: { gt: now } } });
    if (count >= AGENT_TOKENS_PER_PROJECT) {
      throw new AppError(409, "AGENT_TOKEN_LIMIT", "This project already has 20 active agent tokens");
    }
    const secret = AGENT_TOKEN_PREFIX + generateOpaqueToken();
    const token = await tx.agentToken.create({
      data: {
        ...scope, name: input.name, canAddNotes: input.canAddNotes, createdById: actorId,
        tokenHash: hashToken(secret), createdAt: now, expiresAt: new Date(now.getTime() + input.expiresInDays * 86_400_000),
      },
      select: metadataSelect,
    });
    return { token: toMetadata(token), secret };
  }, { isolationLevel: "ReadCommitted" });
}

export function revokeAgentToken(scope, actorId, id) {
  return prisma.$transaction(async (tx) => {
    await requireManager(tx, scope, actorId);
    const [token] = await tx.$queryRaw`
      SELECT id, "revokedAt" FROM "AgentToken"
      WHERE id = ${id}::uuid AND "organizationId" = ${scope.organizationId}::uuid AND "projectId" = ${scope.projectId}::uuid
      FOR UPDATE
    `;
    if (!token) throw notFound("Agent token not found");
    const where = { id };
    const row = token.revokedAt
      ? await tx.agentToken.findUniqueOrThrow({ where, select: metadataSelect })
      : await tx.agentToken.update({
        where, data: { revokedAt: await databaseTime(tx), revokedById: actorId }, select: metadataSelect,
      });
    return { token: toMetadata(row) };
  }, { isolationLevel: "ReadCommitted" });
}

export async function authenticateAgent(authorization) {
  const raw = /^Bearer ([^ ]+)$/i.exec(authorization ?? "")?.[1];
  if (!agentTokenSecretSchema.safeParse(raw).success) throw unauthorized();
  const [token] = await prisma.$queryRaw`
    SELECT a.id, a."organizationId", a."projectId"
    FROM "AgentToken" a JOIN "Project" p ON p.id = a."projectId" AND p."organizationId" = a."organizationId"
    WHERE a."tokenHash" = ${hashToken(raw)} AND a."revokedAt" IS NULL AND a."expiresAt" > clock_timestamp()
  `;
  if (!token) throw unauthorized();
  return token;
}

export async function touchAgentToken(id) {
  await prisma.$executeRaw`
    UPDATE "AgentToken" SET "lastUsedAt" = clock_timestamp()
    WHERE id = ${id}::uuid AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()
      AND ("lastUsedAt" IS NULL OR "lastUsedAt" <= clock_timestamp() - INTERVAL '1 minute')
  `;
}
