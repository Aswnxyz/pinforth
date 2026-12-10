import { createHash } from "node:crypto";
import { tooManyRequests } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

export const ipRateKey = ip => `ip:${createHash("sha256").update(ip).digest("hex")}`;
const requestWindow = 15 * 60;
let nextCleanupAt = 0;

// PostgreSQL locks the conflicting row and evaluates the predicate against
// its current value, so every API process checks the same sliding window.
export async function consumeAgentAllowance(client, key, limit, windowSeconds) {
  const rows = await client.$queryRaw`
    INSERT INTO "AgentRateLimit" (key, hits, "expiresAt")
    VALUES (${key}, ARRAY[clock_timestamp()], clock_timestamp() + make_interval(secs => ${windowSeconds}::int))
    ON CONFLICT (key) DO UPDATE SET
      hits = ARRAY(SELECT hit FROM unnest("AgentRateLimit".hits) AS hit
                   WHERE hit > clock_timestamp() - make_interval(secs => ${windowSeconds}::int))
             || clock_timestamp(),
      "expiresAt" = clock_timestamp() + make_interval(secs => ${windowSeconds}::int)
    WHERE (SELECT count(*) FROM unnest("AgentRateLimit".hits) AS hit
           WHERE hit > clock_timestamp() - make_interval(secs => ${windowSeconds}::int)) < ${limit}
    RETURNING key
  `;
  if (rows.length === 0) throw tooManyRequests();
}

export async function limitAgentIp(ip) {
  const now = Date.now();
  if (now >= nextCleanupAt) {
    nextCleanupAt = now + 60_000;
    await prisma.$executeRaw`
      DELETE FROM "AgentRateLimit" WHERE key IN (
        SELECT key FROM "AgentRateLimit" WHERE "expiresAt" < clock_timestamp()
        ORDER BY "expiresAt" LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
    `;
  }
  await consumeAgentAllowance(prisma, ipRateKey(ip), 600, requestWindow);
}

export const limitAgentToken = tokenId => consumeAgentAllowance(prisma, `token:${tokenId}`, 300, requestWindow);
export const limitAgentNote = (tx, tokenId) => consumeAgentAllowance(tx, `note:${tokenId}`, 30, 60 * 60);
