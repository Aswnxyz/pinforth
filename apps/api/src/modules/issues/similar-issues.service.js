import { similarIssuesResponseSchema } from "@pinforth/shared";
import { notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

async function search(tx, projectId, source, threshold, limit) {
  // The index can serve %, whose cutoff is local to this transaction.
  await tx.$queryRaw`SELECT set_config('pg_trgm.similarity_threshold', ${String(threshold)}, true)`;
  return tx.$queryRaw`
    SELECT i.id, i.number, i.title, i.status, i."closeReason", similarity(i.title, ${source.title}) AS score
    FROM "Issue" i
    WHERE i."projectId" = ${projectId}::uuid AND i.id <> ${source.id}::uuid
      AND (i.status <> 'CLOSED' OR i."closedAt" BETWEEN CURRENT_TIMESTAMP - INTERVAL '90 days' AND CURRENT_TIMESTAMP)
      AND i.title % ${source.title}
      AND similarity(i.title, ${source.title}) >= ${threshold}::real
    ORDER BY score DESC, COALESCE(similarity(i.description, ${source.description}::text), 0) DESC, i.number ASC
    LIMIT ${limit}
  `;
}

export function getSimilarIssues({ organizationId, projectId, number }) {
  return prisma.$transaction(async (tx) => {
    const source = await tx.issue.findFirst({
      where: { projectId, number, project: { organizationId } },
      select: { id: true, title: true, description: true },
    });
    if (!source) throw notFound("Issue not found");
    const rows = await search(tx, projectId, source, 0.3, 10);
    return similarIssuesResponseSchema.parse({ issues: rows.map(({ id, ...issue }) => issue) });
  });
}

export async function findDuplicateCandidateIds(tx, projectId, source) {
  const rows = await search(tx, projectId, source, 0.15, 15);
  return rows.map(({ id }) => id);
}
