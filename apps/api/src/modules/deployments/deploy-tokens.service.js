import { DEPLOY_TOKEN_PREFIX, DEPLOY_TOKENS_PER_ENVIRONMENT, deployTokenSecretSchema } from "@pinforth/shared";
import { Prisma } from "../../generated/prisma/index.js";
import { AppError, forbidden, notFound, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { generateOpaqueToken, hashToken } from "../auth/tokens.js";
import { lockOrganizationMembership } from "../organizations/members.service.js";
import { recordCiDeployment } from "./deployments.service.js";

const tokenSelect = {
  id: true, environmentId: true, name: true,
  createdBy: { select: { id: true, name: true } },
  createdAt: true, expiresAt: true, lastUsedAt: true, revokedAt: true,
};
const readCommitted = { isolationLevel: "ReadCommitted" };
const dayMs = 86_400_000;

async function databaseTime(tx) {
  const [row] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
  return row.now;
}

async function lockTokenManagementScope(tx, { organizationId, projectId, environmentId }, actorId) {
  await lockOrganizationMembership(tx, organizationId);
  const membership = await tx.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId: actorId } },
    select: { role: true, user: { select: { emailVerifiedAt: true } } },
  });
  if (!membership) throw notFound("Organization not found");
  if (membership.role !== "OWNER" && membership.role !== "ADMIN") throw forbidden();
  if (!membership.user.emailVerifiedAt) {
    throw new AppError(403, "EMAIL_NOT_VERIFIED", "Please confirm your email address first");
  }
  const [environment] = await tx.$queryRaw`
    SELECT e.id FROM "Environment" e JOIN "Project" p ON p.id = e."projectId"
    WHERE e.id = ${environmentId}::uuid AND p.id = ${projectId}::uuid AND p."organizationId" = ${organizationId}::uuid
    FOR NO KEY UPDATE OF e
  `;
  if (!environment) throw notFound("Environment not found");
}

export function createDeployToken(scope, actorId, input) {
  return prisma.$transaction(async (tx) => {
    await lockTokenManagementScope(tx, scope, actorId);
    const now = await databaseTime(tx);
    const count = await tx.deployToken.count({
      where: { environmentId: scope.environmentId, revokedAt: null, expiresAt: { gt: now } },
    });
    if (count >= DEPLOY_TOKENS_PER_ENVIRONMENT) {
      throw new AppError(409, "DEPLOY_TOKEN_LIMIT", "This environment already has 10 active deploy tokens");
    }
    const secret = DEPLOY_TOKEN_PREFIX + generateOpaqueToken();
    const token = await tx.deployToken.create({
      data: {
        ...scope, name: input.name, createdById: actorId, tokenHash: hashToken(secret),
        createdAt: now, expiresAt: new Date(now.getTime() + input.expiresInDays * dayMs),
      },
      select: tokenSelect,
    });
    return { token, secret };
  }, readCommitted);
}

export async function listDeployTokens(scope) {
  const tokens = await prisma.deployToken.findMany({
    where: scope, select: tokenSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return { tokens };
}

export function revokeDeployToken(scope, actorId, id) {
  return prisma.$transaction(async (tx) => {
    await lockTokenManagementScope(tx, scope, actorId);
    const [row] = await tx.$queryRaw`
      SELECT id, "revokedAt" FROM "DeployToken"
      WHERE id = ${id}::uuid AND "environmentId" = ${scope.environmentId}::uuid
        AND "organizationId" = ${scope.organizationId}::uuid AND "projectId" = ${scope.projectId}::uuid
      FOR UPDATE
    `;
    if (!row) throw notFound("Deploy token not found");
    const token = row.revokedAt
      ? await tx.deployToken.findUniqueOrThrow({ where: { id }, select: tokenSelect })
      : await tx.deployToken.update({
        where: { id }, data: { revokedAt: await databaseTime(tx), revokedById: actorId }, select: tokenSelect,
      });
    return { token };
  }, readCommitted);
}

async function findActiveToken(client, predicate) {
  const [token] = await client.$queryRaw`
    SELECT t.id, t.name, t."environmentId", t."organizationId"
    FROM "DeployToken" t
    JOIN "Environment" e ON e.id = t."environmentId" AND e."projectId" = t."projectId"
    JOIN "Project" p ON p.id = e."projectId" AND p."organizationId" = t."organizationId"
    WHERE ${predicate} AND t."revokedAt" IS NULL AND t."expiresAt" > clock_timestamp()
  `;
  if (!token) throw unauthorized();
  return token;
}

export async function authenticateDeployToken(authorization) {
  const raw = /^Bearer ([^ ]+)$/i.exec(authorization ?? "")?.[1];
  if (!deployTokenSecretSchema.safeParse(raw).success) throw unauthorized();
  const { id } = await findActiveToken(prisma, Prisma.sql`t."tokenHash" = ${hashToken(raw)}::char(64)`);
  return id;
}

export async function touchDeployToken(id) {
  await prisma.$executeRaw`
    UPDATE "DeployToken" SET "lastUsedAt" = clock_timestamp()
    WHERE id = ${id}::uuid AND "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()
      AND ("lastUsedAt" IS NULL OR "lastUsedAt" <= clock_timestamp() - INTERVAL '1 minute')
  `;
}

export function recordDeploymentWithToken(id, input) {
  return prisma.$transaction(async (tx) => {
    // Serialize recording with revocation, then recheck time and scope after waiting.
    await tx.$queryRaw`SELECT id FROM "DeployToken" WHERE id = ${id}::uuid FOR UPDATE`;
    const token = await findActiveToken(tx, Prisma.sql`t.id = ${id}::uuid`);
    return recordCiDeployment(tx, token, input);
  }, readCommitted);
}
