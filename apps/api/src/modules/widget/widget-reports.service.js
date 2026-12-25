import { clientProgressFor, clientProgressStates } from "@pinforth/shared";
import { AppError, badRequest, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { decodeDeploymentCursor, encodeCursor } from "../deployments/deployments.service.js";
import { enqueueGuestNotification } from "../notifications/notification-events.js";
import { dispatchNotificationAfterCommit } from "../notifications/notifications.service.js";
import { authenticateWidgetSession } from "./widget.service.js";

// An invited client sees all of their own reports in the project, across rounds
// (client-experience-v1 §3.4); a one-off guest sees their link's reports.
const reportScope = (session) => session.reviewerId
  ? { reviewerId: session.reviewerId, projectId: session.guestLink.reviewRound.projectId, source: "WIDGET" }
  : {
    guestLinkId: session.guestLinkId,
    projectId: session.guestLink.reviewRound.projectId,
    reviewRoundId: session.guestLink.reviewRoundId,
    source: "WIDGET",
  };

const publicComments = { visibility: "PUBLIC", deletedAt: null };
const visibleComments = (session) => ({
  ...publicComments,
  OR: [
    { authorKind: "MEMBER" },
    session.reviewerId ? { authorKind: "GUEST", reviewerId: session.reviewerId } : { authorKind: "GUEST", guestLinkId: session.guestLinkId },
  ],
});
const reportSelect = (session) => ({
  id: true, number: true, title: true, pageUrl: true, status: true, closeReason: true, createdAt: true,
  _count: { select: { comments: { where: visibleComments(session) } } },
  comments: {
    where: { ...publicComments, authorKind: "MEMBER" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 1,
    select: { createdAt: true },
  },
});
const commentSelect = {
  id: true, body: true, createdAt: true, editedAt: true, authorKind: true, guestName: true,
  author: { select: { name: true } },
};
const toReport = (row) => ({
  number: row.number,
  title: row.title,
  pageUrl: row.pageUrl,
  progress: clientProgressFor(row.status, row.closeReason),
  createdAt: row.createdAt.toISOString(),
  publicCommentCount: row._count.comments,
  lastTeamReplyAt: row.comments[0]?.createdAt.toISOString() ?? null,
});
const toComment = (row) => ({
  id: row.id,
  author: row.authorKind === "GUEST"
    ? { kind: "YOU", name: row.guestName }
    : { kind: "TEAM", name: row.author?.name ?? null },
  body: row.body,
  createdAt: row.createdAt.toISOString(),
  editedAt: row.editedAt?.toISOString() ?? null,
});

function page(rows, limit, encode, serialize) {
  const entries = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return {
    entries: entries.map(serialize),
    pagination: { limit, nextCursor: hasMore ? encode(entries.at(-1)) : null, hasMore },
  };
}

function decodeReportCursor(cursor) {
  const decoded = Buffer.from(cursor, "base64url");
  const number = Number(decoded.toString());
  if (!Number.isInteger(number) || number < 1 || number > 2147483647 ||
      Buffer.from(String(number)).toString("base64url") !== cursor) {
    throw badRequest("Invalid cursor");
  }
  return number;
}

export function listWidgetReports(session, { limit, cursor }) {
  const scope = reportScope(session);
  const boundary = cursor ? { number: { lt: decodeReportCursor(cursor) } } : {};
  return prisma.$transaction(async (tx) => {
    const rows = await tx.issue.findMany({
      where: { ...scope, ...boundary },
      orderBy: { number: "desc" },
      take: limit + 1,
      select: reportSelect(session),
    });
    const grouped = await tx.issue.groupBy({
      by: ["status", "closeReason"],
      where: scope,
      _count: { _all: true },
    });
    const counts = Object.fromEntries(clientProgressStates.map(state => [state, 0]));
    for (const { status, closeReason, _count } of grouped) {
      counts[clientProgressFor(status, closeReason).state] += _count._all;
    }
    const { entries: reports, pagination } = page(rows, limit,
      row => Buffer.from(String(row.number)).toString("base64url"), toReport);
    return { reports, counts, pagination };
  }, { isolationLevel: "RepeatableRead" });
}

export function getWidgetReport(session, number, { limit, cursor }) {
  const boundary = cursor ? decodeDeploymentCursor(cursor) : null;
  if (boundary && encodeCursor(boundary.createdAt, boundary.id) !== cursor) throw badRequest("Invalid cursor");
  return prisma.$transaction(async (tx) => {
    const row = await tx.issue.findFirst({
      where: { ...reportScope(session), number },
      select: reportSelect(session),
    });
    if (!row) throw notFound("Report not found");
    const comments = await tx.issueComment.findMany({
      where: {
        issueId: row.id,
        AND: [
          visibleComments(session),
          ...(boundary ? [{ OR: [
            { createdAt: { gt: boundary.createdAt } },
            { createdAt: boundary.createdAt, id: { gt: boundary.id } },
          ] }] : []),
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit + 1,
      select: commentSelect,
    });
    const { entries, pagination } = page(comments, limit, item => encodeCursor(item.createdAt, item.id), toComment);
    return { report: toReport(row), comments: entries, pagination };
  }, { isolationLevel: "RepeatableRead" });
}

export async function createWidgetReply(token, origin, number, { body, clientMutationId }) {
  const { created, comment, event } = await prisma.$transaction(async (tx) => {
    const session = await authenticateWidgetSession(token, origin, tx, true);
    const issue = await tx.issue.findFirst({
      where: { ...reportScope(session), number },
      select: { id: true, assigneeId: true },
    });
    if (!issue) throw notFound("Report not found");
    const { guestLinkId, guestLink } = session;
    const reviewerId = session.reviewerId ?? null;
    // ON CONFLICT DO NOTHING waits for a concurrent insert. Under READ
    // COMMITTED the next statement sees the winning row after it commits.
    const insert = await tx.issueComment.createMany({
      data: {
        issueId: issue.id, authorKind: "GUEST", visibility: "PUBLIC", guestLinkId, reviewerId, clientMutationId, body,
        guestName: session.reviewer?.name ?? guestLink.reviewerName, guestEmail: session.reviewer?.email ?? guestLink.reviewerEmail,
      },
      skipDuplicates: true,
    });
    // A client's replay may come after they moved to a newer round, so their key is their own.
    const row = await tx.issueComment.findUniqueOrThrow({
      where: reviewerId
        ? { reviewerId_clientMutationId: { reviewerId, clientMutationId } }
        : { guestLinkId_clientMutationId: { guestLinkId, clientMutationId } },
      select: { ...commentSelect, issueId: true, deletedAt: true },
    });
    if (row.authorKind !== "GUEST" || row.issueId !== issue.id || row.body !== body) {
      throw new AppError(409, "IDEMPOTENCY_KEY_REUSED", "The mutation identifier was already used with different input");
    }
    if (row.deletedAt) throw notFound("Reply not found");
    const created = insert.count === 1;
    const event = created
      ? await enqueueGuestNotification(tx, guestLink.reviewRound, "GUEST_REPLY", row.id, issue.assigneeId)
      : null;
    return { created, comment: toComment(row), event };
  }, { isolationLevel: "ReadCommitted" });
  if (event) dispatchNotificationAfterCommit(event);
  return { created, comment };
}
