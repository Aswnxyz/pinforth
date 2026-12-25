import { attachmentSelect, toAttachment, consumeAttachments } from "../attachments/attachments.service.js";
import { randomBytes } from "node:crypto";
import { consumeApiAllowance } from "../../lib/api-rate-limit.js";
import { AppError, badRequest, conflict, forbidden, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { hashToken } from "../auth/tokens.js";
import { enqueueGuestNotification } from "../notifications/notification-events.js";
import { hiddenLinkFor, newestActiveRound } from "../reviewers/reviewer-access.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Invited clients (client-experience-v1 D3): 30 days, extended on use, never past 90.
const REVIEWER_SESSION_MS = 30 * DAY_MS;
const REVIEWER_SESSION_MAX_MS = 90 * DAY_MS;
const LAST_SEEN_EVERY_MS = 60 * 60 * 1000;

export const reviewPaused = () => new AppError(409, "REVIEW_PAUSED", "Reviews are paused on this website");

/** The first line of what the client wrote, cut at a word to 120 characters, or the page. */
export function deriveTitle(description, pageUrl) {
  const line = (description ?? "").split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  if (line) {
    if (line.length <= 120) return line;
    const cut = line.slice(0, 120);
    const space = cut.lastIndexOf(" ");
    return `${(space > 60 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }
  let path = "/";
  try {
    path = new URL(pageUrl).pathname || "/";
  } catch {
    // pageUrl is validated before this; keep the fallback anyway.
  }
  return `Feedback on ${path}`.slice(0, 255);
}

const widgetIssueSelect = {
  attachments: { where: { guestSessionId: { not: null }, verificationId: null }, select: { ...attachmentSelect, guestSessionId: true, deletedAt: true }, orderBy: { id: "asc" } },
  id: true,
  number: true,
  title: true,
  description: true,
  type: true,
  priority: true,
  status: true,
  source: true,
  projectId: true,
  pageUrl: true,
  context: true,
  guestName: true,
  guestEmail: true,
  createdAt: true,
  updatedAt: true,
  environment: {
    select: {
      id: true,
      name: true,
      slug: true,
    },
  },
  reviewRound: {
    select: {
      id: true,
      name: true,
    },
  },
  reporter: {
    select: {
      id: true,
      name: true,
    },
  },
  assignee: {
    select: {
      id: true,
      user: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  },
};

export function toWidgetIssueResponse(issue) {
  return {
    attachments: (issue.attachments ?? []).filter(a => !a.deletedAt).map(toAttachment),
    id: issue.id,
    number: issue.number,
    title: issue.title,
    description: issue.description,
    type: issue.type,
    priority: issue.priority,
    status: issue.status,
    source: issue.source,
    pageUrl: issue.pageUrl,
    environment: issue.environment,
    reporter: issue.reporter
      ? {
          id: issue.reporter.id,
          name: issue.reporter.name,
        }
      : null,
    guest:
      issue.guestName || issue.guestEmail
        ? {
            name: issue.guestName,
            email: issue.guestEmail,
          }
        : null,
    reviewRound: issue.reviewRound
      ? {
          id: issue.reviewRound.id,
          name: issue.reviewRound.name,
        }
      : null,
    assignee: issue.assignee
      ? {
          id: issue.assignee.id,
          name: issue.assignee.user.name,
        }
      : null,
    context: issue.context,
    createdAt: issue.createdAt.toISOString(),
    updatedAt: issue.updatedAt.toISOString(),
  };
}

// A replay must look like the first submission, even if the team has since
// changed the issue: the guest never sees the team's current status or assignee.
function toWidgetReplayResponse(existing) {
  return toWidgetIssueResponse({ ...existing, status: "NEW", assignee: null, updatedAt: existing.createdAt });
}

export function matchesExistingIssue(existing, input) {
  const titleMatches = existing.title === input.title;
  const descMatches = (existing.description ?? null) === (input.description ?? null);
  const typeMatches = existing.type === (input.type ?? "BUG");
  const priorityMatches = existing.priority === (input.priority ?? "MEDIUM");
  const pageMatches = existing.pageUrl === input.pageUrl;
  const attachmentsMatch = JSON.stringify((existing.attachments ?? []).map(a => a.id).sort()) === JSON.stringify([...(input.attachmentIds ?? [])].sort());
  return titleMatches && descMatches && typeMatches && priorityMatches && pageMatches && attachmentsMatch;
}

export function extractOrigin(urlStr) {
  try {
    return new URL(urlStr).origin;
  } catch {
    return null;
  }
}

export async function exchangeWidgetHandoff(rawHandoffCode, origin, { ipAddress, userAgent } = {}) {
  const codeHash = hashToken(rawHandoffCode);

  const handoff = await prisma.guestHandoffCode.findUnique({
    where: { codeHash },
    include: {
      guestLink: {
        include: {
          reviewRound: {
            include: {
              environment: true,
              project: true,
            },
          },
        },
      },
    },
  });

  if (!handoff || handoff.usedAt !== null) {
    throw unauthorized("Invalid or already used handoff code");
  }

  if (handoff.expiresAt < new Date()) {
    throw unauthorized("Handoff code has expired");
  }

  if (handoff.guestLink.revokedAt !== null) {
    throw unauthorized("Review invitation has been revoked");
  }

  if (handoff.guestLink.expiresAt < new Date()) {
    throw unauthorized("Review invitation has expired");
  }

  if (handoff.guestLink.reviewRound.status !== "ACTIVE") {
    throw forbidden("Review round is not active");
  }

  const expectedOrigin = extractOrigin(handoff.guestLink.reviewRound.environment.url);
  if (origin && expectedOrigin && origin !== expectedOrigin) {
    throw forbidden("Origin not allowed for this environment");
  }

  // Atomically mark handoff code as used to guard against concurrent replay
  const updated = await prisma.guestHandoffCode.updateMany({
    where: { id: handoff.id, usedAt: null },
    data: { usedAt: new Date() },
  });

  if (updated.count === 0) {
    throw unauthorized("Invalid or already used handoff code");
  }

  // An invited client's code (client-experience-v1 §3.4) becomes a 30-day device session.
  const reviewerId = handoff.guestLink.reviewerId;
  const reviewer = reviewerId
    ? await prisma.projectReviewer.findUnique({ where: { id: reviewerId }, select: { name: true, email: true, removedAt: true } })
    : null;
  if (reviewerId && (!reviewer || reviewer.removedAt)) throw unauthorized("Review invitation has been revoked");

  const now = Date.now();
  const rawSessionToken = `${reviewerId ? "pf_rs_" : "pf_ws_"}${randomBytes(24).toString("base64url")}`;
  const tokenHash = hashToken(rawSessionToken);
  const expiresAt = new Date(now + (reviewerId ? REVIEWER_SESSION_MS : 4 * 60 * 60 * 1000)); // guests: 4 hours

  await prisma.guestSession.create({
    data: {
      guestLinkId: handoff.guestLinkId,
      tokenHash,
      expiresAt,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 45) : null,
      userAgent: userAgent ? String(userAgent).slice(0, 512) : null,
      ...(reviewerId ? { reviewerId, absoluteExpiresAt: new Date(now + REVIEWER_SESSION_MAX_MS), lastUsedAt: new Date(now) } : {}),
    },
  });

  return {
    allowedOrigin: expectedOrigin,
    kind: reviewerId ? "REVIEWER" : "GUEST",
    sessionToken: rawSessionToken,
    expiresAt: expiresAt.toISOString(),
    project: {
      id: handoff.guestLink.reviewRound.project.id,
      name: handoff.guestLink.reviewRound.project.name,
      slug: handoff.guestLink.reviewRound.project.slug,
    },
    environment: {
      id: handoff.guestLink.reviewRound.environment.id,
      name: handoff.guestLink.reviewRound.environment.name,
      slug: handoff.guestLink.reviewRound.environment.slug,
      url: handoff.guestLink.reviewRound.environment.url,
    },
    // Clients never see the team's review rounds.
    reviewRound: reviewerId ? null : {
      id: handoff.guestLink.reviewRound.id,
      name: handoff.guestLink.reviewRound.name,
    },
    reviewer: reviewer
      ? { name: reviewer.name, email: reviewer.email }
      : { name: handoff.guestLink.reviewerName, email: handoff.guestLink.reviewerEmail },
  };
}

export async function authenticateWidgetSession(rawSessionToken, origin, db = prisma, lock = false, locked = false) {
  if (!rawSessionToken) {
    throw unauthorized("Bearer session token is required");
  }

  const tokenHash = hashToken(rawSessionToken);

  const session = await db.guestSession.findUnique({
    where: { tokenHash },
    include: {
      reviewer: { select: { id: true, name: true, email: true, removedAt: true, lastSeenAt: true } },
      guestLink: {
        include: {
          reviewRound: {
            include: {
              environment: true,
              project: true,
            },
          },
        },
      },
    },
  });

  if (lock && session) {
    // Link revocation locks the link before updating its sessions.
    await db.$queryRaw`SELECT id FROM "GuestAccessLink" WHERE id = ${session.guestLinkId}::uuid FOR SHARE`;
    await db.$queryRaw`SELECT id FROM "GuestSession" WHERE id = ${session.id}::uuid FOR SHARE`;
    await db.$queryRaw`SELECT id FROM "ReviewRound" WHERE id = ${session.guestLink.reviewRoundId}::uuid FOR SHARE`;
    return authenticateWidgetSession(rawSessionToken, origin, db, false, true);
  }
  if (!session) {
    throw unauthorized("Invalid or expired session token");
  }

  if (session.revokedAt !== null) {
    throw unauthorized("Session has been revoked");
  }

  if (session.expiresAt < new Date()) {
    throw unauthorized("Session has expired");
  }

  if (session.guestLink.revokedAt !== null) {
    throw unauthorized("Review invitation has been revoked");
  }

  if (session.guestLink.expiresAt < new Date()) {
    throw unauthorized("Review invitation has expired");
  }

  if (session.reviewerId) return authenticateReviewerSession(session, rawSessionToken, origin, db, locked);

  if (session.guestLink.reviewRound.status !== "ACTIVE") {
    throw forbidden("Review round is not active");
  }

  const expectedOrigin = extractOrigin(session.guestLink.reviewRound.environment.url);
  if (origin && expectedOrigin && origin !== expectedOrigin) {
    throw forbidden("Origin not allowed for this environment");
  }

  return session;
}

/**
 * An invited client's device session (client-experience-v1 §3.4). It follows
 * the environment's newest active round, so a closed round never needs a new
 * invite; with none open, reads still work and `reviewPaused` blocks sending.
 * Inside a locked transaction nothing is written or moved.
 */
async function authenticateReviewerSession(session, rawSessionToken, origin, db, locked) {
  if (!session.reviewer || session.reviewer.removedAt) throw unauthorized("Review invitation has been revoked");

  const round = session.guestLink.reviewRound;
  const expectedOrigin = extractOrigin(round.environment.url);
  if (origin && expectedOrigin && origin !== expectedOrigin) {
    throw forbidden("Origin not allowed for this environment");
  }
  if (locked) return { ...session, reviewPaused: round.status !== "ACTIVE" };

  if (round.status !== "ACTIVE") {
    const current = await newestActiveRound(round.environmentId, db);
    if (!current) return { ...session, reviewPaused: true };
    const link = await hiddenLinkFor(session.reviewer, current.id, db);
    await db.guestSession.update({ where: { id: session.id }, data: { guestLinkId: link.id } });
    return authenticateWidgetSession(rawSessionToken, origin, db);
  }

  const now = Date.now();
  if (!session.lastUsedAt || now - session.lastUsedAt.getTime() > DAY_MS) {
    const cap = session.absoluteExpiresAt?.getTime() ?? session.expiresAt.getTime();
    const expiresAt = new Date(Math.min(now + REVIEWER_SESSION_MS, cap));
    await db.guestSession.update({ where: { id: session.id }, data: { expiresAt, lastUsedAt: new Date(now) } });
    session = { ...session, expiresAt, lastUsedAt: new Date(now) };
  }
  if (!session.reviewer.lastSeenAt || now - session.reviewer.lastSeenAt.getTime() > LAST_SEEN_EVERY_MS) {
    await db.projectReviewer.update({ where: { id: session.reviewerId }, data: { lastSeenAt: new Date(now) } });
  }
  return { ...session, reviewPaused: false };
}

export async function createWidgetIssue(rawSessionToken, origin, rawInput) {
  const session = await authenticateWidgetSession(rawSessionToken, origin);
  if (session.reviewPaused) throw reviewPaused();
  // One box (client-experience-v1 D5): without a title, the first line of the description is used.
  const input = { ...rawInput, title: rawInput.title ?? deriveTitle(rawInput.description, rawInput.pageUrl) };
  const reviewerId = session.reviewerId ?? null;
  const replayKey = (clientMutationId) => reviewerId
    ? { reviewerId_clientMutationId: { reviewerId, clientMutationId } }
    : { guestLinkId_clientMutationId: { guestLinkId: session.guestLinkId, clientMutationId } };
  const respond = (issue) => toWidgetIssueResponse(reviewerId ? { ...issue, reviewRound: null } : issue);
  const expectedOrigin = extractOrigin(session.guestLink.reviewRound.environment.url);
  const pageOrigin = extractOrigin(input.pageUrl);
  if (!pageOrigin || (expectedOrigin && pageOrigin !== expectedOrigin)) {
    throw badRequest("Page URL origin must match the review environment origin");
  }

  // Idempotency check: if clientMutationId was provided and exists for this guest link,
  // return the existing issue if parameters match, or reject if they conflict.
  if (input.clientMutationId) {
    const existing = await prisma.issue.findUnique({
      where: replayKey(input.clientMutationId),
      select: widgetIssueSelect,
    });

    if (existing) {
      if (!matchesExistingIssue(existing, input) || existing.attachments.some(a => a.guestSessionId !== session.id)) {
        throw conflict(
          "Idempotency conflict: clientMutationId was previously used with different request parameters"
        );
      }

      return {
        allowedOrigin: expectedOrigin,
        isDuplicate: true,
        issue: toWidgetReplayResponse(reviewerId ? { ...existing, reviewRound: null } : existing),
      };
    }
  }

  if (reviewerId) await consumeApiAllowance(prisma, `widget-reports:reviewer:${reviewerId}`, 30, 3600);

  let issue;
  try {
    issue = await prisma.$transaction(async (tx) => {
      const lockedSession = await authenticateWidgetSession(rawSessionToken, origin, tx, true);
      if (lockedSession.reviewPaused) throw reviewPaused();
      const { guestLink } = lockedSession;
      const round = guestLink.reviewRound;
      const { projectId, environmentId } = round;
      const [counter] = await tx.$queryRaw`
        UPDATE "Project"
        SET "lastIssueNumber" = "lastIssueNumber" + 1
        WHERE id = ${projectId}::uuid
        RETURNING "lastIssueNumber"
      `;

      const nextNumber = Number(counter.lastIssueNumber);
      const reportedOn = await tx.deployment.findFirst({
        where: { environmentId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });

      const created = await tx.issue.create({
        data: {
          projectId,
          number: nextNumber,
          title: input.title,
          description: input.description ?? null,
          type: input.type ?? "BUG",
          priority: input.priority ?? "MEDIUM",
          status: "NEW",
          source: "WIDGET",
          reporterId: null,
          assigneeId: null,
          environmentId,
          reportedOnDeploymentId: reportedOn?.id ?? null,
          reviewRoundId: round.id,
          guestLinkId: guestLink.id,
          reviewerId,
          guestName: lockedSession.reviewer?.name ?? guestLink.reviewerName,
          guestEmail: lockedSession.reviewer?.email ?? guestLink.reviewerEmail,
          clientMutationId: input.clientMutationId ?? null,
          pageUrl: input.pageUrl,
          context: input.context,
        },
        select: widgetIssueSelect,
      });

      await tx.issueActivity.create({
        data: { issueId: created.id, actorId: null, type: "ISSUE_CREATED" },
      });

      await consumeAttachments(tx, input.attachmentIds, {
        organizationId: round.project.organizationId, projectId, purpose: "ISSUE",
        guestSessionId: lockedSession.id, guestLinkId: guestLink.id,
        environmentId, reviewRoundId: round.id,
      }, { issueId: created.id });
      await enqueueGuestNotification(tx, round, "GUEST_FEEDBACK", created.id);
      return tx.issue.findUnique({ where: { id: created.id }, select: widgetIssueSelect });
    });
  } catch (err) {
    if (err?.code === "P2002" && input.clientMutationId) {
      // Concurrent request with same clientMutationId won the race.
      // The transaction rolled back, so lastIssueNumber was not consumed.
      const existing = await prisma.issue.findUnique({
        where: replayKey(input.clientMutationId),
        select: widgetIssueSelect,
      });

      if (existing) {
        if (!matchesExistingIssue(existing, input) || existing.attachments.some(a => a.guestSessionId !== session.id)) {
          throw conflict(
            "Idempotency conflict: clientMutationId was previously used with different request parameters"
          );
        }

        return {
          allowedOrigin: expectedOrigin,
          isDuplicate: true,
          issue: toWidgetReplayResponse(reviewerId ? { ...existing, reviewRound: null } : existing),
        };
      }
    }
    throw err;
  }

  return {
    allowedOrigin: expectedOrigin,
    isDuplicate: false,
    issue: respond(issue),
  };
}

const SEEN_EVERY_MS = 5 * 60 * 1000;

/**
 * Install check (client-experience-v1 D6): marks every environment whose URL is
 * on this origin as seen. Stores no visitor data; at most one write per
 * environment every 5 minutes. A forged Origin can only mark a site as seen.
 */
export async function recordWidgetSeen(origin, version) {
  const seenOrigin = origin ? extractOrigin(origin) : null;
  if (!seenOrigin || seenOrigin !== origin) return;
  const candidates = await prisma.environment.findMany({
    where: { url: { startsWith: seenOrigin, mode: "insensitive" } },
    select: { id: true, url: true },
  });
  const ids = candidates.filter((environment) => extractOrigin(environment.url) === seenOrigin).map((environment) => environment.id);
  if (ids.length === 0) return;
  const now = new Date();
  await prisma.environment.updateMany({
    where: { id: { in: ids }, OR: [{ widgetLastSeenAt: null }, { widgetLastSeenAt: { lt: new Date(now.getTime() - SEEN_EVERY_MS) } }] },
    data: { widgetLastSeenAt: now, widgetVersion: version ?? null },
  });
}

/** Signs one device out; an unknown or already revoked token changes nothing. */
export async function signOutWidgetSession(rawSessionToken) {
  if (!rawSessionToken) return;
  await prisma.guestSession.updateMany({
    where: { tokenHash: hashToken(rawSessionToken), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
