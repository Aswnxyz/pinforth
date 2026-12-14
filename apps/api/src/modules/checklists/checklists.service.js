import { MAX_CHECKLIST_ITEMS } from "@pinforth/shared";
import { AppError, forbidden, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

const itemSelect = {
  id: true, title: true, description: true, required: true, visibleToClient: true,
  position: true, archivedAt: true,
};
const checkSelect = {
  id: true, checkedById: true, checkedAt: true, note: true, copiedFromDeploymentId: true,
  checkedBy: { select: { id: true, name: true } },
  copiedFromDeployment: { select: { id: true, label: true } },
};
const activeItems = (projectId) => ({ projectId, archivedAt: null });
const itemOrder = { position: "asc" };
const itemNotFound = () => notFound("Checklist item not found");
const environmentMismatch = (message) => new AppError(409, "DEPLOYMENT_ENVIRONMENT_MISMATCH", message);

function toItem(item) {
  return { ...item, archivedAt: item.archivedAt?.toISOString() ?? null };
}

function toEntry(item, check) {
  return {
    item: toItem(item),
    check: check ? {
      id: check.id, checkedBy: check.checkedBy, checkedAt: check.checkedAt.toISOString(),
      note: check.note, copiedFrom: check.copiedFromDeployment,
    } : null,
  };
}

// Every checklist mutation shares this project lock. At Read Committed the
// subsequent reads see the previous writer's state, including both ends of a copy.
function writeChecklist({ id: projectId, organizationId }, actorId, managersOnly, work) {
  return prisma.$transaction(async (tx) => {
    const key = `release-checklist:${projectId}`;
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;

    // Recheck access under row locks so a concurrent removal or role change
    // cannot slip between the route's membership check and the write.
    const [member] = await tx.$queryRaw`
      SELECT m.role, u."emailVerifiedAt"
      FROM "OrganizationMember" m JOIN "User" u ON u.id = m."userId"
      WHERE m."organizationId" = ${organizationId}::uuid AND m."userId" = ${actorId}::uuid
      FOR SHARE OF m, u
    `;
    if (!member) throw notFound("Organization not found");
    if (managersOnly && !["OWNER", "ADMIN"].includes(member.role)) {
      throw forbidden("Your role in this organization doesn't allow this");
    }
    if (!member.emailVerifiedAt) {
      throw new AppError(403, "EMAIL_NOT_VERIFIED", "Please confirm your email address first");
    }
    return work(tx);
  }, { isolationLevel: "ReadCommitted" });
}

export async function listChecklist(projectId, db = prisma) {
  const items = await db.checklistItem.findMany({
    where: activeItems(projectId), orderBy: itemOrder, select: itemSelect,
  });
  return { items: items.map(toItem) };
}

export function createChecklistItem(project, actorId, input) {
  return writeChecklist(project, actorId, true, async (tx) => {
    const { items } = await listChecklist(project.id, tx);
    if (items.length >= MAX_CHECKLIST_ITEMS) {
      throw new AppError(409, "CHECKLIST_LIMIT", `A project can have at most ${MAX_CHECKLIST_ITEMS} active checklist items`);
    }
    const item = await tx.checklistItem.create({
      data: { ...input, projectId: project.id, createdById: actorId, position: (items.at(-1)?.position ?? -1) + 1 },
      select: itemSelect,
    });
    return { item: toItem(item) };
  });
}

export function updateChecklistItem(project, actorId, itemId, input) {
  return writeChecklist(project, actorId, true, async (tx) => {
    const current = await tx.checklistItem.findFirst({
      where: { ...activeItems(project.id), id: itemId }, select: { id: true },
    });
    if (!current) throw itemNotFound();
    const item = await tx.checklistItem.update({ where: { id: itemId }, data: input, select: itemSelect });
    return { item: toItem(item) };
  });
}

export function reorderChecklist(project, actorId, itemIds) {
  return writeChecklist(project, actorId, true, async (tx) => {
    const { items } = await listChecklist(project.id, tx);
    const activeIds = new Set(items.map(({ id }) => id));
    if (itemIds.length !== activeIds.size || itemIds.some((id) => !activeIds.has(id))) {
      throw new AppError(400, "VALIDATION_ERROR", "Provide every active checklist item exactly once", [
        { path: "itemIds", message: "Include every active checklist item exactly once" },
      ]);
    }
    if (itemIds.every((id, index) => id === items[index].id)) return { items };

    // Move active positions out of the way before assigning their final order.
    // Both steps are atomic, and the partial unique index is enforced throughout.
    await tx.$executeRaw`
      UPDATE "ChecklistItem" SET position = -1 - position
      WHERE "projectId" = ${project.id}::uuid AND "archivedAt" IS NULL
    `;
    await tx.$executeRaw`
      UPDATE "ChecklistItem" AS item
      SET position = (ordered.ordinality - 1)::int, "updatedAt" = statement_timestamp()
      FROM unnest(${itemIds}::uuid[]) WITH ORDINALITY AS ordered(id, ordinality)
      WHERE item.id = ordered.id AND item."projectId" = ${project.id}::uuid AND item."archivedAt" IS NULL
    `;
    return listChecklist(project.id, tx);
  });
}

export function archiveChecklistItem(project, actorId, itemId) {
  return writeChecklist(project, actorId, true, async (tx) => {
    const current = await tx.checklistItem.findFirst({
      where: { projectId: project.id, id: itemId }, select: itemSelect,
    });
    if (!current) throw itemNotFound();
    if (current.archivedAt) return { item: toItem(current) };
    const item = await tx.checklistItem.update({
      where: { id: itemId }, data: { archivedAt: new Date() }, select: itemSelect,
    });
    return { item: toItem(item) };
  });
}

async function requireDeployment(db, projectId, environmentId, deploymentId) {
  const deployment = await db.deployment.findFirst({
    where: { id: deploymentId, environment: { projectId } }, select: { environmentId: true },
  });
  if (!deployment) throw notFound("Deployment not found");
  if (deployment.environmentId !== environmentId) {
    throw environmentMismatch("The deployment is recorded for another environment");
  }
}

const activeCheckFor = (deploymentId) => ({ deploymentId, uncheckedAt: null });

function itemWithCheck(deploymentId) {
  return { ...itemSelect, checks: { where: activeCheckFor(deploymentId), select: checkSelect } };
}

function readEntries(db, projectId, deploymentId) {
  return db.checklistItem.findMany({
    where: activeItems(projectId), orderBy: itemOrder, select: itemWithCheck(deploymentId),
  });
}

const serializeEntries = (rows) => rows.map(({ checks, ...item }) => toEntry(item, checks[0]));

export function getDeploymentChecklist(projectId, environmentId, deploymentId) {
  return prisma.$transaction(async (tx) => {
    await requireDeployment(tx, projectId, environmentId, deploymentId);
    return { deploymentId, entries: serializeEntries(await readEntries(tx, projectId, deploymentId)) };
  }, { isolationLevel: "RepeatableRead" });
}

export function setChecklistCheck(project, environmentId, deploymentId, itemId, actorId, { checked, note }) {
  return writeChecklist(project, actorId, false, async (tx) => {
    await requireDeployment(tx, project.id, environmentId, deploymentId);
    const row = await tx.checklistItem.findFirst({
      where: { ...activeItems(project.id), id: itemId }, select: itemWithCheck(deploymentId),
    });
    if (!row) throw itemNotFound();
    const { checks: [active], ...item } = row;
    if (checked === Boolean(active)) return { entry: toEntry(item, active) };
    if (checked) {
      const check = await tx.checklistCheck.create({
        data: { itemId, deploymentId, checkedById: actorId, checkedAt: new Date(), note }, select: checkSelect,
      });
      return { entry: toEntry(item, check) };
    }
    await tx.checklistCheck.update({
      where: { id: active.id }, data: { uncheckedAt: new Date(), uncheckedById: actorId },
    });
    return { entry: toEntry(item, null) };
  });
}

export function copyChecklist(project, environmentId, deploymentId, actorId, fromDeploymentId) {
  return writeChecklist(project, actorId, false, async (tx) => {
    await requireDeployment(tx, project.id, environmentId, deploymentId);
    const source = await tx.deployment.findFirst({
      where: { id: fromDeploymentId, environmentId }, select: { id: true },
    });
    if (!source || fromDeploymentId === deploymentId) {
      throw environmentMismatch("Choose another deployment in the same environment to copy from");
    }

    const pending = await tx.checklistCheck.findMany({
      where: {
        ...activeCheckFor(fromDeploymentId),
        item: { ...activeItems(project.id), checks: { none: activeCheckFor(deploymentId) } },
      },
      select: { itemId: true, note: true },
    });
    const checkedAt = new Date();
    const { count: copied } = await tx.checklistCheck.createMany({
      data: pending.map(({ itemId, note }) => ({
        itemId, note, deploymentId, checkedById: actorId, checkedAt, copiedFromDeploymentId: fromDeploymentId,
      })),
    });
    return { deploymentId, entries: serializeEntries(await readEntries(tx, project.id, deploymentId)), copied };
  });
}

export async function evaluateChecklist(tx, projectId, deploymentId) {
  const rows = await tx.checklistItem.findMany({
    where: activeItems(projectId),
    orderBy: itemOrder,
    select: {
      ...itemSelect,
      checks: {
        where: activeCheckFor(deploymentId),
        select: { id: true, checkedById: true, checkedAt: true, note: true, copiedFromDeploymentId: true },
      },
    },
  });
  const entries = rows.map(({ id, title, required, visibleToClient, checks }) => ({
    item: { id, title, required, visibleToClient }, checked: checks.length > 0,
  }));
  const baseline = {
    deploymentId,
    entries: rows.map(({ checks: [check], ...item }) => ({
      item: toItem(item), check: check ? { ...check, checkedAt: check.checkedAt.toISOString() } : null,
    })),
  };
  return {
    checklist: {
      entries,
      total: entries.length,
      checked: entries.filter((entry) => entry.checked).length,
      missingRequired: entries.filter(({ item, checked }) => item.required && !checked).length,
    },
    baseline,
  };
}
