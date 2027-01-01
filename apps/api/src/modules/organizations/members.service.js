import { z } from "zod";
import { AppError, forbidden, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

const memberIdParam = z.uuid();

const memberSelect = {
  id: true,
  userId: true,
  role: true,
  workRoles: true,
  createdAt: true,
  user: { select: { id: true, name: true, email: true } },
};

const toMember = (member, currentUserId) => ({
  id: member.id,
  role: member.role,
  workRoles: member.workRoles,
  joinedAt: member.createdAt.toISOString(),
  user: member.user,
  isYou: member.userId === currentUserId,
});

const memberNotFound = () => notFound("Member not found");

const lastOwner = () =>
  new AppError(409, "LAST_OWNER", "An organization needs at least one owner. Make someone else an owner first");

// Membership changes, QA policy changes and verification acquire this before
// reading the membership set. The first owner is created with the organization.
export async function lockOrganizationMembership(tx, organizationId) {
  await tx.$queryRaw`
    SELECT id FROM "Organization"
    WHERE id = ${organizationId}::uuid
    FOR NO KEY UPDATE
  `;
}

// Call under the organization lock before enabling the policy or losing a QA member.
export async function assertQaMemberExists(tx, organizationId, excludedMemberId) {
  const qaMember = await tx.organizationMember.findFirst({
    where: { organizationId, id: excludedMemberId ? { not: excludedMemberId } : undefined, workRoles: { has: "QA" } },
    select: { id: true },
  });
  if (!qaMember) {
    throw new AppError(409, "QA_MEMBER_REQUIRED", "Keep at least one QA member while QA is required for tests");
  }
}

export async function requireMemberManagement(tx, organizationId, userId) {
  const membership = await tx.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: {
      role: true,
      organization: { select: { qaRequiredForTests: true } },
    },
  });
  if (!membership) throw notFound("Organization not found");
  if (membership.role !== "OWNER" && membership.role !== "ADMIN") {
    throw forbidden("Your role in this organization doesn't allow this");
  }
  return membership;
}

export async function listMembers(organizationId, currentUserId) {
  const members = await prisma.organizationMember.findMany({
    where: { organizationId },
    select: memberSelect,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  return members.map((member) => toMember(member, currentUserId));
}

// Locks the organization's OWNER rows, then the target and actor rows, for the
// rest of the transaction. Two owners demoting each other at the same moment
// therefore run one after the other, and the second sees only one owner left.
// The actor's role is re-read here too: the one checked by the route may be
// stale if they were demoted while this request was in flight.
async function lockForOwnershipChange(tx, organizationId, memberId, actorUserId) {
  const owners = await tx.$queryRaw`
    SELECT id FROM "OrganizationMember"
    WHERE "organizationId" = ${organizationId}::uuid AND role = 'OWNER'
    FOR UPDATE
  `;

  const rows = await tx.$queryRaw`
    SELECT id, "userId", role, "workRoles"::text[] AS "workRoles" FROM "OrganizationMember"
    WHERE "organizationId" = ${organizationId}::uuid
      AND (id = ${memberId}::uuid OR "userId" = ${actorUserId}::uuid)
    FOR UPDATE
  `;

  return {
    target: rows.find((row) => row.id === memberId),
    actorRole: rows.find((row) => row.userId === actorUserId)?.role ?? null,
    ownerCount: owners.length,
  };
}

export async function updateMemberWorkRoles(organizationId, memberId, workRoles, currentUserId) {
  const id = parseMemberId(memberId);
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembership(tx, organizationId);
    const { organization } = await requireMemberManagement(tx, organizationId, currentUserId);
    const member = await tx.organizationMember.findFirst({
      where: { id, organizationId },
      select: memberSelect,
    });
    if (!member) throw memberNotFound();

    if (member.workRoles.length === workRoles.length && workRoles.every((role) => member.workRoles.includes(role))) {
      return toMember(member, currentUserId);
    }
    if (organization.qaRequiredForTests && member.workRoles.includes("QA") && !workRoles.includes("QA")) {
      await assertQaMemberExists(tx, organizationId, id);
    }

    const updated = await tx.organizationMember.update({ where: { id }, data: { workRoles }, select: memberSelect });
    return toMember(updated, currentUserId);
  });
}

function parseMemberId(memberId) {
  const parsed = memberIdParam.safeParse(memberId);
  if (!parsed.success) throw memberNotFound();
  return parsed.data;
}

// OWNER only (enforced by the route). Any role, including granting OWNER.
export async function changeMemberRole(organizationId, memberId, newRole, currentUserId) {
  const id = parseMemberId(memberId);

  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembership(tx, organizationId);
    const { target, actorRole, ownerCount } = await lockForOwnershipChange(tx, organizationId, id, currentUserId);

    if (actorRole !== "OWNER") throw forbidden("Your role in this organization doesn't allow this");

    // Scoped by organization: a member id from another org is "not found".
    if (!target) throw memberNotFound();

    if (target.role === "OWNER" && newRole !== "OWNER" && ownerCount <= 1) throw lastOwner();

    const member = await tx.organizationMember.update({
      where: { id },
      data: { role: newRole },
      select: memberSelect,
    });

    return toMember(member, currentUserId);
  });
}

// Who may remove whom:
//   - anyone may remove themselves (leave)
//   - OWNER may remove anyone
//   - ADMIN may remove MEMBERs only
// and never the last OWNER.
export async function removeMember(organizationId, memberId, actorUserId) {
  const id = parseMemberId(memberId);

  await prisma.$transaction(async (tx) => {
    await lockOrganizationMembership(tx, organizationId);
    const { target, actorRole, ownerCount } = await lockForOwnershipChange(tx, organizationId, id, actorUserId);

    // Removed by someone else while this request was in flight.
    if (!actorRole) throw notFound("Organization not found");
    if (!target) throw memberNotFound();

    const isSelf = target.userId === actorUserId;

    if (!isSelf) {
      const allowed = actorRole === "OWNER" || (actorRole === "ADMIN" && target.role === "MEMBER");
      if (!allowed) throw forbidden("Your role in this organization doesn't allow removing this member");
    }

    if (target.role === "OWNER" && ownerCount <= 1) throw lastOwner();

    if (target.workRoles.includes("QA")) {
      const organization = await tx.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { qaRequiredForTests: true },
      });
      if (organization.qaRequiredForTests) await assertQaMemberExists(tx, organizationId, id);
    }
    await tx.organizationMember.delete({ where: { id } });
  });

  return { memberId: id };
}
