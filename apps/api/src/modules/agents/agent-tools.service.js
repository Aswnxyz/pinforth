import { issueNumberSchema } from "@pinforth/shared";
import { AppError, badRequest, forbidden, notFound, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { commentSelect, getIssueTimeline, toComment } from "../issues/comments.service.js";
import { listAttempts } from "../issues/issues.service.js";
import { limitAgentNote } from "./agent-rate-limit.js";
import { agentComment, agentContext, agentFixAttempt, agentText, agentTimelineEntry, safeAgentUrl } from "./agent-serialization.js";

const summarySelect = {
  number: true, title: true, type: true, priority: true, status: true, closeReason: true, source: true,
  assignee: { select: { organizationId: true, user: { select: { name: true } } } },
  _count: { select: { comments: { where: { deletedAt: null } } } },
  createdAt: true, updatedAt: true,
};

const summary = (row, organizationId) => ({
  number: row.number, title: agentText(row.title), type: row.type, priority: row.priority,
  status: row.status, closeReason: row.closeReason, source: row.source,
  assignee: row.assignee?.organizationId === organizationId ? { name: agentText(row.assignee.user.name) } : null,
  commentsCount: row._count.comments, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
});

const contains = value => ({ contains: value.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" });
const encodeCursor = number => Buffer.from(`agent-issues:${number}`).toString("base64url");

function decodeCursor(cursor) {
  const number = Number(/^agent-issues:([0-9]+)$/.exec(Buffer.from(cursor, "base64url").toString())?.[1]);
  if (!issueNumberSchema.safeParse(number).success || encodeCursor(number) !== cursor) throw badRequest("Invalid cursor");
  return number;
}

export async function listAgentIssues({ projectId, organizationId }, { status, assignee, search, limit, cursor }) {
  const rows = await prisma.issue.findMany({
    where: {
      projectId, project: { organizationId },
      ...(cursor && { number: { lt: decodeCursor(cursor) } }),
      ...(status && { status: { in: status } }),
      ...(assignee === "unassigned" ? { assigneeId: null }
        : assignee ? { assignee: { organizationId, user: { name: contains(assignee) } } } : {}),
      ...(search && { title: contains(search) }),
    },
    select: summarySelect, take: limit + 1, orderBy: { number: "desc" },
  });
  const page = rows.slice(0, limit);
  return { issues: page.map(row => summary(row, organizationId)), nextCursor: rows.length > limit ? encodeCursor(page.at(-1).number) : null };
}

export async function getAgentIssue({ projectId, organizationId }, { number }) {
  const row = await prisma.issue.findFirst({
    where: { projectId, number, project: { organizationId } },
    select: {
      ...summarySelect, description: true, pageUrl: true, context: true, reproSteps: true, acceptanceCriteria: true,
      environment: { select: { projectId: true, name: true, url: true } },
      reviewRound: { select: { projectId: true, name: true } },
      duplicateOf: { select: { projectId: true, number: true } },
    },
  });
  if (!row) throw notFound("Issue not found");
  return {
    ...summary(row, organizationId), description: agentText(row.description), pageUrl: safeAgentUrl(row.pageUrl), context: agentContext(row.context),
    reproSteps: row.reproSteps.map(agentText), acceptanceCriteria: row.acceptanceCriteria.map(agentText),
    environment: row.environment?.projectId === projectId ? { name: agentText(row.environment.name), url: safeAgentUrl(row.environment.url) } : null,
    reviewRound: row.reviewRound?.projectId === projectId ? { name: agentText(row.reviewRound.name) } : null,
    duplicateOfNumber: row.duplicateOf?.projectId === projectId ? row.duplicateOf.number : null,
  };
}

export async function getAgentTimeline({ projectId }, { number, limit, cursor }) {
  const result = await getIssueTimeline(projectId, number, { limit, cursor });
  return { timeline: result.timeline.map(agentTimelineEntry), pagination: result.pagination };
}

export async function getAgentFixAttempts({ projectId }, { number }) {
  return { attempts: (await listAttempts(projectId, number)).map(agentFixAttempt) };
}

export function addAgentNote(scope, { number, body, clientMutationId }) {
  return prisma.$transaction(async (tx) => {
    const [token] = await tx.$queryRaw`
      SELECT a.name, a."canAddNotes", a."expiresAt", a."revokedAt"
      FROM "AgentToken" a JOIN "Project" p ON p.id = a."projectId" AND p."organizationId" = a."organizationId"
      WHERE a.id = ${scope.id}::uuid AND a."projectId" = ${scope.projectId}::uuid
        AND a."organizationId" = ${scope.organizationId}::uuid
      FOR UPDATE OF a
    `;
    const [clock] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
    if (!token || token.revokedAt || token.expiresAt <= clock.now) throw unauthorized();
    if (!token.canAddNotes) throw forbidden("This agent token cannot add notes");

    const existing = await tx.issueComment.findUnique({
      where: { agentTokenId_clientMutationId: { agentTokenId: scope.id, clientMutationId } },
      select: { ...commentSelect, issue: { select: { number: true, projectId: true } } },
    });
    if (existing) {
      if (existing.issue.number !== number || existing.issue.projectId !== scope.projectId || existing.body !== body) {
        throw new AppError(409, "IDEMPOTENCY_KEY_REUSED", "Mutation ID reused");
      }
      return { note: agentComment(toComment(existing)) };
    }

    const [issue] = await tx.$queryRaw`
      SELECT id FROM "Issue" WHERE "projectId" = ${scope.projectId}::uuid AND number = ${number}::int FOR KEY SHARE
    `;
    if (!issue) throw notFound("Issue not found");
    await limitAgentNote(tx, scope.id);
    const note = await tx.issueComment.create({
      data: {
        issueId: issue.id, body, clientMutationId, authorKind: "AGENT", visibility: "INTERNAL",
        agentTokenId: scope.id, agentName: token.name,
      },
      select: commentSelect,
    });
    return { note: agentComment(toComment(note)) };
  }, { isolationLevel: "ReadCommitted" });
}
