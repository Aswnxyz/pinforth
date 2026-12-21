import { z } from "zod";
import { Prisma } from "../../generated/prisma/index.js";
import { AppError, badRequest, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

const deploymentSelect = (organizationId) => ({
  id: true,
  environmentId: true,
  label: true,
  commitSha: true,
  url: true,
  notes: true,
  createdAt: true,
  createdByTokenId: true,
  createdByTokenName: true,
  createdBy: {
    select: {
      id: true,
      name: true,
      memberships: { where: { organizationId }, select: { id: true } },
    },
  },
});

const uuidSchema = z.uuid();

const toDeployment = (deployment) => {
  const creator = deployment.createdBy;
  const createdBy = creator ? { id: creator.id, name: creator.name } : null;
  const recordedBy = deployment.createdByTokenId
    ? { kind: "TOKEN", id: deployment.createdByTokenId, name: deployment.createdByTokenName }
    : creator?.memberships.length ? { kind: "MEMBER", ...createdBy } : null;

  return {
    id: deployment.id,
    environmentId: deployment.environmentId,
    label: deployment.label,
    commitSha: deployment.commitSha,
    url: deployment.url,
    notes: deployment.notes,
    createdBy,
    recordedBy,
    createdAt: deployment.createdAt.toISOString(),
  };
};

const isUniqueViolation = (error) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

const deploymentLabelTaken = () =>
  new AppError(
    409,
    "DEPLOYMENT_LABEL_TAKEN",
    "A deployment with this label already exists in this environment"
  );

// The environment ownership check happens in requireEnvironment. The insert
// itself is the only source of truth for label uniqueness: checking first
// would still race with a concurrent create.
export async function createDeployment(organizationId, environmentId, createdById, input) {
  try {
    const deployment = await prisma.deployment.create({
      data: {
        environmentId,
        label: input.label,
        commitSha: input.commitSha ?? null,
        url: input.url ?? null,
        notes: input.notes ?? null,
        createdById,
      },
      select: deploymentSelect(organizationId),
    });

    return toDeployment(deployment);
  } catch (error) {
    if (isUniqueViolation(error)) throw deploymentLabelTaken();
    throw error;
  }
}

export async function recordCiDeployment(tx, token, input) {
  const values = {
    label: input.label,
    commitSha: input.commitSha?.toLowerCase() ?? null,
    url: input.url ?? null,
    notes: input.notes ?? null,
  };
  // ON CONFLICT DO NOTHING leaves the transaction usable. The following
  // Read Committed statement can see the winner of a concurrent insert.
  const { count } = await tx.deployment.createMany({
    data: {
      ...values,
      environmentId: token.environmentId,
      createdByTokenId: token.id,
      createdByTokenName: token.name,
    },
    skipDuplicates: true,
  });
  const row = await tx.deployment.findUniqueOrThrow({
    where: { environmentId_label: { environmentId: token.environmentId, label: values.label } },
    select: deploymentSelect(token.organizationId),
  });
  if (!count && (
    (row.commitSha?.toLowerCase() ?? null) !== values.commitSha || row.url !== values.url || row.notes !== values.notes
  )) throw deploymentLabelTaken();

  return { deployment: toDeployment(row), created: count === 1 };
}

export const encodeCursor = (createdAt, id) =>
  Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");

export function decodeDeploymentCursor(rawCursor) {
  if (!/^[A-Za-z0-9_-]+$/.test(rawCursor)) {
    throw badRequest("Invalid cursor");
  }

  const [createdAtRaw, id, ...rest] = Buffer.from(rawCursor, "base64url")
    .toString("utf8")
    .split("|");
  const createdAt = new Date(createdAtRaw);

  // Only accept the canonical ISO form this service emits.
  if (
    rest.length > 0 ||
    Number.isNaN(createdAt.getTime()) ||
    createdAt.toISOString() !== createdAtRaw ||
    !uuidSchema.safeParse(id).success
  ) {
    throw badRequest("Invalid cursor");
  }

  return { createdAt, id };
}

// Newest first, with id as the deterministic tie-breaker for equal timestamps.
export const buildCursorWhere = (cursor) => {
  if (!cursor) return {};

  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { AND: [{ createdAt: cursor.createdAt }, { id: { lt: cursor.id } }] },
    ],
  };
};

export async function listDeployments(organizationId, environmentId, query) {
  const limit = query.limit;
  const cursor = query.cursor ? decodeDeploymentCursor(query.cursor) : null;
  const take = limit + 1;

  const deployments = await prisma.deployment.findMany({
    where: { environmentId, ...buildCursorWhere(cursor) },
    select: deploymentSelect(organizationId),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
  });

  const hasMore = deployments.length > limit;
  const page = hasMore ? deployments.slice(0, limit) : deployments;
  const last = page.at(-1);

  return {
    deployments: page.map(toDeployment),
    nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}

export async function getDeployment(organizationId, environmentId, deploymentId) {
  const parsed = z.uuid().safeParse(deploymentId);
  if (!parsed.success) throw notFound("Deployment not found");

  const deployment = await prisma.deployment.findFirst({
    where: { id: parsed.data, environmentId },
    select: deploymentSelect(organizationId),
  });

  if (!deployment) throw notFound("Deployment not found");

  return toDeployment(deployment);
}
