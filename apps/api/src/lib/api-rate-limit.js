import { tooManyRequests } from "./errors.js";
import { prisma } from "./prisma.js";

let nextCleanupAt = 0;

// The existing AgentRateLimit table stores independent, namespaced API buckets.
export async function cleanupExpiredApiRateLimits() {
  const now = Date.now();
  if (now < nextCleanupAt) return;
  nextCleanupAt = now + 60_000;
  await prisma.$executeRaw`
    DELETE FROM "AgentRateLimit" WHERE key IN (
      SELECT key FROM "AgentRateLimit" WHERE "expiresAt" < clock_timestamp()
      ORDER BY "expiresAt" LIMIT 1000 FOR UPDATE SKIP LOCKED
    )
  `;
}

// Use the conflicting row's current value to enforce a shared sliding window.
export async function consumeApiAllowance(client, key, limit, windowSeconds) {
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
