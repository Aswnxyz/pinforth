import { sanitizeWidgetPageUrl, widgetIssueContextSchema } from "@pinforth/shared";
import { attachmentSelect, toAttachment, consumeAttachments } from "../attachments/attachments.service.js";
import { randomBytes } from "node:crypto";
import { badRequest, conflict, forbidden, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { hashToken } from "../auth/tokens.js";
import { enqueueGuestNotification } from "../notifications/notification-events.js";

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
  const context = widgetIssueContextSchema.safeParse(existing.context);
  return toWidgetIssueResponse({
    ...existing,
    pageUrl: sanitizeWidgetPageUrl(existing.pageUrl),
    context: context.success ? context.data : null,
    status: "NEW",
    assignee: null,
    updatedAt: existing.createdAt,
  });
}

export function matchesExistingIssue(existing, input) {
  const titleMatches = existing.title === input.title;
  const descMatches = (existing.description ?? null) === (input.description ?? null);
  const typeMatches = existing.type === (input.type ?? "BUG");
  const priorityMatches = existing.priority === (input.priority ?? "MEDIUM");
  const pageMatches = sanitizeWidgetPageUrl(existing.pageUrl) === input.pageUrl;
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

  const rawSessionToken = `pf_ws_${randomBytes(24).toString("base64url")}`;
  const tokenHash = hashToken(rawSessionToken);
  const expiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000); // 4 hours TTL

  await prisma.guestSession.create({
    data: {
      guestLinkId: handoff.guestLinkId,
      tokenHash,
      expiresAt,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 45) : null,
      userAgent: userAgent ? String(userAgent).slice(0, 512) : null,
    },
  });

  return {
    allowedOrigin: expectedOrigin,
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
    reviewRound: {
      id: handoff.guestLink.reviewRound.id,
      name: handoff.guestLink.reviewRound.name,
    },
    reviewer: {
      name: handoff.guestLink.reviewerName,
      email: handoff.guestLink.reviewerEmail,
    },
  };
}

export async function authenticateWidgetSession(rawSessionToken, origin, db = prisma, lock = false) {
  if (!rawSessionToken) {
    throw unauthorized("Bearer session token is required");
  }

  const tokenHash = hashToken(rawSessionToken);

  const session = await db.guestSession.findUnique({
    where: { tokenHash },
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

  if (lock && session) {
    // Link revocation locks the link before updating its sessions.
    await db.$queryRaw`SELECT id FROM "GuestAccessLink" WHERE id = ${session.guestLinkId}::uuid FOR SHARE`;
    await db.$queryRaw`SELECT id FROM "GuestSession" WHERE id = ${session.id}::uuid FOR SHARE`;
    await db.$queryRaw`SELECT id FROM "ReviewRound" WHERE id = ${session.guestLink.reviewRoundId}::uuid FOR SHARE`;
    return authenticateWidgetSession(rawSessionToken, origin, db);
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

  if (session.guestLink.reviewRound.status !== "ACTIVE") {
    throw forbidden("Review round is not active");
  }

  const expectedOrigin = extractOrigin(session.guestLink.reviewRound.environment.url);
  if (origin && expectedOrigin && origin !== expectedOrigin) {
    throw forbidden("Origin not allowed for this environment");
  }

  return session;
}

export async function createWidgetIssue(rawSessionToken, origin, input) {
  const session = await authenticateWidgetSession(rawSessionToken, origin);
  const expectedOrigin = extractOrigin(session.guestLink.reviewRound.environment.url);
  const pageOrigin = extractOrigin(input.pageUrl);
  if (!pageOrigin || (expectedOrigin && pageOrigin !== expectedOrigin)) {
    throw badRequest("Page URL origin must match the review environment origin");
  }

  // Idempotency check: if clientMutationId was provided and exists for this guest link,
  // return the existing issue if parameters match, or reject if they conflict.
  if (input.clientMutationId) {
    const existing = await prisma.issue.findUnique({
      where: {
        guestLinkId_clientMutationId: {
          guestLinkId: session.guestLinkId,
          clientMutationId: input.clientMutationId,
        },
      },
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
        issue: toWidgetReplayResponse(existing),
      };
    }
  }

  let issue;
  try {
    issue = await prisma.$transaction(async (tx) => {
      const lockedSession = await authenticateWidgetSession(rawSessionToken, origin, tx, true);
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
          guestName: guestLink.reviewerName,
          guestEmail: guestLink.reviewerEmail,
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
        where: {
          guestLinkId_clientMutationId: {
            guestLinkId: session.guestLinkId,
            clientMutationId: input.clientMutationId,
          },
        },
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
          issue: toWidgetReplayResponse(existing),
        };
      }
    }
    throw err;
  }

  return {
    allowedOrigin: expectedOrigin,
    isDuplicate: false,
    issue: toWidgetIssueResponse(issue),
  };
}
