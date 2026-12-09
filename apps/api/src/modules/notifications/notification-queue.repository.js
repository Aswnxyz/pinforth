import { Prisma } from "../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";

const { sql, join, empty } = Prisma;
const claimFields = sql`
  status = 'SENDING', "attempts" = n."attempts" + 1,
  "claimedUntil" = statement_timestamp() + interval '2 minutes'
`;
const claimColumns = sql`n.id, n."organizationId", n."recipientUserId", n.kind, n."subjectId",
  n."batchKey", n.attempts, n."claimedUntil", n."createdAt"`;

// Call inside the business action's transaction. The key-share locks let a
// concurrent user deletion win before selection or wait until insertion commits.
export async function enqueueNotifications(tx, { organizationId, kind, subjectId, batchKey = null, recipientUserIds }) {
  const recipients = [...new Set(recipientUserIds)];
  if (!recipients.length) return 0;

  return tx.$executeRaw`
    INSERT INTO "Notification" (id, "organizationId", "recipientUserId", kind, "subjectId", "batchKey")
    SELECT gen_random_uuid(), org.id, recipient.id, ${kind}::"NotificationKind", ${subjectId}::uuid, ${batchKey}::uuid
    FROM (
      SELECT id FROM "Organization" WHERE id = ${organizationId}::uuid FOR KEY SHARE
    ) org
    CROSS JOIN (
      SELECT id FROM "User" WHERE id IN (${join(recipients.map(id => sql`${id}::uuid`))})
      ORDER BY id FOR KEY SHARE
    ) recipient
    ON CONFLICT (kind, "subjectId", "recipientUserId") DO NOTHING`;
}

export async function queueTime() {
  const [{ now }] = await prisma.$queryRaw`SELECT statement_timestamp() AS now`;
  return now;
}

export async function claimIndividual(kinds, cutoff, event) {
  if (!kinds.length) return null;
  const scope = event
    ? sql`AND "organizationId" = ${event.organizationId}::uuid AND "subjectId" = ${event.subjectId}::uuid`
    : empty;
  const [row] = await prisma.$queryRaw`
    WITH candidate AS (
      SELECT id FROM "Notification"
      WHERE kind IN (${join(kinds.map(kind => sql`${kind}::"NotificationKind"`))})
        AND "batchKey" IS NULL AND (
          (status = 'PENDING' AND "nextAttemptAt" <= ${cutoff})
          OR (status = 'SENDING' AND "claimedUntil" <= ${cutoff})
        ) ${scope}
      ORDER BY "nextAttemptAt", id
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE "Notification" n SET ${claimFields}
    FROM candidate WHERE n.id = candidate.id
    RETURNING ${claimColumns}`;
  return row ?? null;
}

// A failed batch shares a retry timestamp. Fresh reports keep their own
// quiet period and maximum wait while earlier batches are backing off.
function readyFeedbackGroups(cutoff, group) {
  const scope = group
    ? sql`AND "batchKey" = ${group.batchKey}::uuid AND "recipientUserId" = ${group.recipientUserId}::uuid`
    : empty;
  return sql`
    SELECT "batchKey", "recipientUserId", "retryAt",
      CASE WHEN "hasLease" THEN 'expired'
           WHEN "retryAt" <= ${cutoff} THEN 'retry'
           ELSE 'new' END AS cohort
    FROM (
      SELECT "batchKey", "recipientUserId", min("createdAt") AS oldest,
        bool_or(status = 'SENDING') AS "hasLease",
        bool_or(status = 'SENDING' AND "claimedUntil" > ${cutoff}) AS "hasActiveLease",
        min("nextAttemptAt") FILTER (WHERE status = 'PENDING' AND attempts > 0) AS "retryAt",
        max("createdAt") FILTER (WHERE status = 'PENDING' AND attempts = 0) AS "newestFresh",
        min("createdAt") FILTER (WHERE status = 'PENDING' AND attempts = 0) AS "oldestFresh"
      FROM "Notification"
      WHERE kind = 'GUEST_FEEDBACK' AND status IN ('PENDING', 'SENDING') ${scope}
      GROUP BY "batchKey", "recipientUserId"
    ) groups
    WHERE NOT "hasActiveLease" AND (
      "hasLease" OR "retryAt" <= ${cutoff}
      OR "newestFresh" <= ${cutoff}::timestamptz - interval '2 minutes'
      OR "oldestFresh" <= ${cutoff}::timestamptz - interval '15 minutes'
    )
    ORDER BY oldest, "batchKey", "recipientUserId"`;
}

export function listReadyFeedbackGroups(cutoff) {
  return prisma.$queryRaw(readyFeedbackGroups(cutoff));
}

export function claimFeedbackBatch(group, cutoff) {
  return prisma.$transaction(async (tx) => {
    // The lock covers the group even when new feedback arrives during a claim.
    // Re-read readiness after acquiring it so a stale candidate cannot split a batch.
    const key = `pinforth-notification-feedback:${group.recipientUserId}:${group.batchKey}`;
    const [{ locked }] = await tx.$queryRaw`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
    if (!locked) return [];
    return tx.$queryRaw`
      WITH ready AS (${readyFeedbackGroups(cutoff, group)}), candidate AS (
        SELECT n.id FROM "Notification" n JOIN ready USING ("batchKey", "recipientUserId")
        WHERE n.kind = 'GUEST_FEEDBACK' AND (
          (ready.cohort = 'expired' AND n.status = 'SENDING')
          OR (ready.cohort = 'retry' AND n.status = 'PENDING' AND n.attempts > 0
            AND n."nextAttemptAt" = ready."retryAt")
          OR (ready.cohort = 'new' AND n.status = 'PENDING' AND n.attempts = 0)
        )
        ORDER BY n.id FOR UPDATE OF n
      )
      UPDATE "Notification" n SET ${claimFields}
      FROM candidate WHERE n.id = candidate.id
      RETURNING ${claimColumns}`;
  }, { isolationLevel: "ReadCommitted" });
}

const leaseRecords = (records) => sql`
  jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS record(
    id uuid, attempts integer, "claimedUntil" timestamptz,
    status "NotificationStatus", "skipReason" text, "lastError" text, "retryMinutes" integer
  )`;
const ownsLease = sql`n.status = 'SENDING' AND n.attempts = record.attempts
  AND n."claimedUntil" = record."claimedUntil"`;

export async function hasSendTime(rows, timeoutSeconds) {
  const [{ count }] = await prisma.$queryRaw`
    SELECT count(*)::int AS count
    FROM "Notification" n JOIN ${leaseRecords(rows)} ON n.id = record.id
    WHERE ${ownsLease} AND n."claimedUntil" > clock_timestamp() + make_interval(secs => ${timeoutSeconds}::int)`;
  return count === rows.length;
}

export async function finishClaim(outcomes) {
  // Lock every still-owned row first. The count guard makes every outcome in a
  // batch commit together and rejects mutations from a reclaimed or expired lease.
  return prisma.$executeRaw`
    WITH outcome AS (
      SELECT * FROM ${leaseRecords(outcomes)}
    ), owned AS (
      SELECT n.id FROM "Notification" n JOIN outcome record ON n.id = record.id
      WHERE ${ownsLease} AND n."claimedUntil" > clock_timestamp()
      ORDER BY n.id FOR UPDATE OF n
    )
    UPDATE "Notification" n SET
      status = outcome.status,
      "claimedUntil" = NULL,
      "sentAt" = CASE WHEN outcome.status = 'SENT' THEN statement_timestamp() ELSE NULL END,
      "skipReason" = outcome."skipReason",
      "lastError" = outcome."lastError",
      "nextAttemptAt" = CASE WHEN outcome."retryMinutes" IS NOT NULL
        THEN statement_timestamp() + make_interval(mins => outcome."retryMinutes")
        ELSE n."nextAttemptAt" END
    FROM outcome JOIN owned ON owned.id = outcome.id
    WHERE n.id = outcome.id AND (SELECT count(*) FROM owned) = ${outcomes.length}`;
}

export function purgeTerminalNotifications() {
  return prisma.$executeRaw`
    DELETE FROM "Notification" WHERE status IN ('SENT', 'SKIPPED', 'FAILED')
      AND "createdAt" < statement_timestamp() - interval '30 days'`;
}
