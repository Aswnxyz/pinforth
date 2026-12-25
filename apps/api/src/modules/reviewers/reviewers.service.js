import { consumeApiAllowance } from "../../lib/api-rate-limit.js";
import { AppError, notFound } from "../../lib/errors.js";
import { renderEmail, sendMailWithDeadline, trackPendingMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { inviteUrlFor, issueInviteLink } from "./reviewer-access.js";

/** Project reviewers (clients) for the team: client-experience-v1 §3.2. */

const HOUR_SECONDS = 3600;
const CLIENT_REVIEW_ROUND = "Client review";
const readCommitted = { isolationLevel: "ReadCommitted" };

const reviewerSelect = {
  id: true, email: true, name: true, invitedAt: true, lastSeenAt: true, emailUpdatesOptOutAt: true, removedAt: true,
  _count: { select: { guestSessions: true } },
};

async function activeDevices(reviewerIds, db = prisma) {
  if (reviewerIds.length === 0) return new Map();
  const rows = await db.guestSession.groupBy({
    by: ["reviewerId"],
    where: { reviewerId: { in: reviewerIds }, revokedAt: null, expiresAt: { gt: new Date() } },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.reviewerId, row._count._all]));
}

function summarize(row, devices) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: row.removedAt ? "REMOVED" : row._count.guestSessions > 0 ? "ACTIVE" : "INVITED",
    invitedAt: row.invitedAt.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    activeDevices: row.removedAt ? 0 : devices.get(row.id) ?? 0,
    emailUpdates: row.emailUpdatesOptOutAt === null,
  };
}

async function summaryOf(reviewerId) {
  const row = await prisma.projectReviewer.findUniqueOrThrow({ where: { id: reviewerId }, select: reviewerSelect });
  return summarize(row, await activeDevices([row.id]));
}

export async function listReviewers(projectId) {
  const rows = await prisma.projectReviewer.findMany({
    where: { projectId },
    select: reviewerSelect,
    orderBy: [{ invitedAt: "desc" }, { id: "desc" }],
  });
  const devices = await activeDevices(rows.map((row) => row.id));
  const removedLast = (row) => (row.removedAt ? 1 : 0);
  return rows.sort((a, b) => removedLast(a) - removedLast(b)).map((row) => summarize(row, devices));
}

async function projectNames(projectId) {
  return prisma.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { id: true, name: true, organizationId: true, organization: { select: { name: true } } },
  });
}

function inviteEmail({ reviewer, project, inviterName, url }) {
  const organization = project.organization.name;
  return {
    to: reviewer.email,
    subject: `${organization} invited you to review ${project.name}`,
    ...renderEmail({
      greetingName: reviewer.name ?? undefined,
      paragraphs: [
        `${inviterName ?? organization} invited you to review ${project.name} and report anything that looks wrong.`,
        "Open the website from the button below, on your phone or computer. A Feedback button appears on the page: tap it whenever you spot a problem. You don't need an account.",
        "Each device stays signed in for 30 days. This link keeps working until the team sends you a new one.",
      ],
      action: { label: "Open the website", url },
    }),
  };
}

/** Sends now and reports the outcome; quota exhaustion still returns the link to the team. */
async function sendInvite(reviewer, project, inviterName, token) {
  try {
    await consumeApiAllowance(prisma, `reviewer-invite:reviewer:${reviewer.id}`, 5, HOUR_SECONDS);
    await consumeApiAllowance(prisma, `reviewer-invite:org:${project.organizationId}`, 50, HOUR_SECONDS);
  } catch {
    return "RATE_LIMITED";
  }
  try {
    await sendMailWithDeadline(inviteEmail({ reviewer, project, inviterName, url: inviteUrlFor(token) }));
    return "SENT";
  } catch (error) {
    console.error("Failed to send a client invite email", error?.code ?? error?.name);
    return "FAILED";
  }
}

const inviterNameOf = async (actorId) =>
  (await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } }))?.name ?? null;

export async function inviteReviewer({ projectId }, actorId, input) {
  const environmentIds = input.openEnvironmentIds ?? [];
  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      if (environmentIds.length > 0) {
        // Serializes concurrent invites so one environment gets one new round.
        const locked = await tx.$queryRaw`
          SELECT id FROM "Environment" WHERE id = ANY(${environmentIds}::uuid[]) AND "projectId" = ${projectId}::uuid
          ORDER BY id FOR UPDATE
        `;
        if (locked.length !== environmentIds.length) {
          throw new AppError(400, "VALIDATION_ERROR", "Choose websites from this project", [
            { path: "openEnvironmentIds", message: "Each website must belong to this project" },
          ]);
        }
      }

      const existing = await tx.projectReviewer.findUnique({
        where: { projectId_email: { projectId, email: input.email } },
        select: { id: true, name: true, removedAt: true },
      });
      if (existing && !existing.removedAt) {
        throw new AppError(409, "REVIEWER_EXISTS", "This email is already a client on this project");
      }
      const now = new Date();
      const reviewer = existing
        ? await tx.projectReviewer.update({
          where: { id: existing.id },
          data: { removedAt: null, name: input.name ?? existing.name, invitedAt: now, invitedById: actorId },
          select: { id: true, email: true, name: true },
        })
        : await tx.projectReviewer.create({
          data: { projectId, email: input.email, name: input.name ?? null, invitedById: actorId, invitedAt: now },
          select: { id: true, email: true, name: true },
        });
      const token = await issueInviteLink(tx, reviewer.id);

      const openedRounds = [];
      for (const environmentId of environmentIds) {
        const active = await tx.reviewRound.findFirst({ where: { environmentId, status: "ACTIVE" }, select: { id: true } });
        if (active) continue;
        const round = await tx.reviewRound.create({
          data: { projectId, environmentId, name: CLIENT_REVIEW_ROUND, createdById: actorId },
          select: { id: true, environmentId: true, name: true },
        });
        openedRounds.push(round);
      }
      return { reviewer, token, openedRounds };
    }, readCommitted);
  } catch (error) {
    // A concurrent invite for the same email won.
    if (error?.code === "P2002") throw new AppError(409, "REVIEWER_EXISTS", "This email is already a client on this project");
    throw error;
  }

  const project = await projectNames(projectId);
  const emailStatus = await sendInvite(result.reviewer, project, await inviterNameOf(actorId), result.token);
  return {
    reviewer: await summaryOf(result.reviewer.id),
    inviteUrl: inviteUrlFor(result.token),
    emailStatus,
    openedRounds: result.openedRounds,
  };
}

async function activeReviewer(tx, projectId, reviewerId) {
  const reviewer = await tx.projectReviewer.findFirst({
    where: { id: reviewerId, projectId, removedAt: null },
    select: { id: true, email: true, name: true },
  });
  if (!reviewer) throw notFound("Client not found");
  return reviewer;
}

export async function resendReviewerInvite({ projectId }, actorId, reviewerId) {
  const { reviewer, token } = await prisma.$transaction(async (tx) => {
    const found = await activeReviewer(tx, projectId, reviewerId);
    return { reviewer: found, token: await issueInviteLink(tx, found.id) };
  }, readCommitted);
  const project = await projectNames(projectId);
  const emailStatus = await sendInvite(reviewer, project, await inviterNameOf(actorId), token);
  return { reviewer: await summaryOf(reviewer.id), inviteUrl: inviteUrlFor(token), emailStatus, openedRounds: [] };
}

export async function signOutReviewer({ projectId }, reviewerId) {
  const reviewer = await prisma.projectReviewer.findFirst({ where: { id: reviewerId, projectId }, select: { id: true } });
  if (!reviewer) throw notFound("Client not found");
  await prisma.guestSession.updateMany({ where: { reviewerId, revokedAt: null }, data: { revokedAt: new Date() } });
  return { reviewer: await summaryOf(reviewerId) };
}

/** Idempotent: removing a removed client changes nothing. */
export async function removeReviewer({ projectId }, reviewerId) {
  await prisma.$transaction(async (tx) => {
    const [reviewer] = await tx.$queryRaw`
      SELECT id, "removedAt" FROM "ProjectReviewer" WHERE id = ${reviewerId}::uuid AND "projectId" = ${projectId}::uuid FOR UPDATE
    `;
    if (!reviewer) throw notFound("Client not found");
    if (reviewer.removedAt) return;
    const now = new Date();
    await tx.projectReviewer.update({ where: { id: reviewerId }, data: { removedAt: now } });
    await tx.guestSession.updateMany({ where: { reviewerId, revokedAt: null }, data: { revokedAt: now } });
    await tx.reviewerLink.updateMany({ where: { reviewerId, revokedAt: null }, data: { revokedAt: now } });
    await tx.guestAccessLink.updateMany({ where: { reviewerId, revokedAt: null }, data: { revokedAt: now } });
  }, readCommitted);
}

async function sendFreshLinks(email) {
  try {
    await consumeApiAllowance(prisma, `reviewer-link-request:${email}`, 3, HOUR_SECONDS);
  } catch {
    return;
  }
  const reviewers = await prisma.projectReviewer.findMany({ where: { email, removedAt: null }, select: { id: true, email: true, name: true, projectId: true } });
  for (const reviewer of reviewers) {
    const token = await prisma.$transaction((tx) => issueInviteLink(tx, reviewer.id), readCommitted);
    const project = await projectNames(reviewer.projectId);
    await sendMailWithDeadline(inviteEmail({ reviewer, project, inviterName: null, url: inviteUrlFor(token) }));
  }
}

/** Answers at once and the same way for any email; the work happens in the background. */
export function requestReviewerLinks(email) {
  trackPendingMail(sendFreshLinks(email).catch((error) => {
    console.error("Failed to send fresh client links", error?.code ?? error?.name);
  }));
}
