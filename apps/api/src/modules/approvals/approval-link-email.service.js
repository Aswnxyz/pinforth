import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { env } from "../../config/env.js";
import { AppError } from "../../lib/errors.js";
import { formatEmailDate, renderEmail, sendMailWithDeadline } from "../../lib/mailer.js";
import { getPrismaDatabaseIdentity, prisma } from "../../lib/prisma.js";
import { Prisma } from "../../generated/prisma/index.js";
import { hashToken } from "../auth/tokens.js";
import { emailExcerpt, emailSubject, withoutCapabilities } from "../notifications/notification-handlers.js";

const key = env.APPROVAL_LINK_EMAIL_KEY
  ? Buffer.from(env.APPROVAL_LINK_EMAIL_KEY, "hex")
  : Buffer.from(hkdfSync("sha256", env.JWT_ACCESS_SECRET, "", "pinforth-approval-link-email-dev-v1", 32));

const keyId = (bytes) => createHash("sha256").update("pinforth-approval-link-email-key-v1:").update(bytes)
  .digest("hex").slice(0, 32);
const activeKeyId = keyId(key);
const keys = new Map([key, ...(env.APPROVAL_LINK_EMAIL_PREVIOUS_KEYS ?? []).map(hex => Buffer.from(hex, "hex"))]
  .map(bytes => [keyId(bytes), bytes]));

// A separate, session-affine connection holds the dispatch lock without an open transaction.
const deliveryPool = new pg.Pool({
  connectionString: env.APPROVAL_DELIVERY_DATABASE_URL ?? env.DATABASE_URL, max: 10, connectionTimeoutMillis: 3_000, allowExitOnIdle: true,
  application_name: "pinforth-approval-delivery",
});
deliveryPool.on("error", () => console.error("Idle approval delivery database connection failed"));
const deliveryLockKey = (id) => `pinforth-approval-link-send:${id}`;
const dispatchStartDeadlineMs = 15_000;
const dispatchPermitWindowMs = 60 * 60 * 1000 + dispatchStartDeadlineMs;

function encryptLink(id, link) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(link, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

function decryptLink(id, encryptedLink, decryptionKey) {
  const bytes = Buffer.from(encryptedLink, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", decryptionKey, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}

export async function countRecentApprovalLinkEmailAttempts(tx, organizationId, nowMs) {
  // Compare timestamptz values inside PostgreSQL regardless of the session timezone.
  const [{ count }] = await tx.$queryRaw`
    SELECT count(*) AS count FROM "ApprovalLinkEmailAttempt"
    WHERE "organizationId" = ${organizationId}::uuid
      AND "createdAt" > to_timestamp(${nowMs}::bigint / 1000.0) - interval '1 hour'
  `;
  return Number(count);
}

// A row write serializes reservations and dispatch starts, including SERIALIZABLE creation.
function lockEmailQuota(tx, organizationId) {
  return tx.$executeRaw`
    INSERT INTO "ApprovalLinkEmailQuotaLock" ("organizationId") VALUES (${organizationId}::uuid)
    ON CONFLICT ("organizationId") DO UPDATE SET "organizationId" = EXCLUDED."organizationId"
  `;
}

export async function enqueueApprovalLinkEmails(tx, organizationId, approvalRequestId, issued, emailLink) {
  if (!emailLink || !issued.length) return issued;
  await lockEmailQuota(tx, organizationId);
  const [{ nowMs }] = await tx.$queryRaw`
    SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "nowMs"
  `;
  const recent = await countRecentApprovalLinkEmailAttempts(tx, organizationId, nowMs);
  if (recent >= 20) return issued.map((entry) => ({ ...entry, linkEmail: "RATE_LIMITED" }));
  const counts = await tx.approvalLinkEmailAttempt.groupBy({
    by: ["approverId"], where: { approvalRequestId, approverId: { in: issued.map(({ approverId }) => approverId) } },
    _count: { _all: true },
  });
  const attempts = new Map(counts.map(({ approverId, _count }) => [approverId, _count._all]));
  const reserved = issued.filter(({ approverId }) => (attempts.get(approverId) ?? 0) < 3)
    .slice(0, 20 - recent).map(({ approverId, link }) => {
      const id = randomUUID();
      return { approverId, id, encryptedLink: encryptLink(id, link) };
    });
  if (reserved.length) {
    const rows = reserved.map(({ id, approverId, encryptedLink }) => Prisma.sql`(
      ${id}::uuid, ${organizationId}::uuid, ${approvalRequestId}::uuid, ${approverId}::uuid,
      to_timestamp(${nowMs}::bigint / 1000.0), 'PENDING'::"ApprovalLinkEmailDeliveryState", ${encryptedLink}, ${activeKeyId}
    )`);
    await tx.$executeRaw`
      INSERT INTO "ApprovalLinkEmailAttempt"
        (id, "organizationId", "approvalRequestId", "approverId", "createdAt", "deliveryState", "encryptedLink", "encryptionKeyId")
      VALUES ${Prisma.join(rows)}
    `;
  }
  const ids = new Map(reserved.map(({ approverId, id }) => [approverId, id]));
  return issued.map((entry) => {
    const deliveryId = ids.get(entry.approverId);
    return deliveryId ? { ...entry, deliveryId } : { ...entry, linkEmail: "RATE_LIMITED" };
  });
}

// Call while holding the request lock. Locking approver rows also prevents a
// SERIALIZABLE supersession from reading a fence older than an in-flight claim.
export async function invalidatePendingApprovalLinkEmails(tx, approvalRequestId, approverId) {
  const scope = approverId ? Prisma.sql`AND id = ${approverId}::uuid` : Prisma.empty;
  const approvers = await tx.$queryRaw`
    SELECT id, ("emailDeliveryUntil" > clock_timestamp()) AS active
    FROM "ApprovalApprover"
    WHERE "approvalRequestId" = ${approvalRequestId}::uuid ${scope}
    FOR UPDATE
  `;
  const busy = () => new AppError(409, "APPROVAL_LINK_DELIVERY_IN_PROGRESS", "An approval link is being emailed. Try again shortly.");
  for (const approver of approvers) {
    if (approver.active) throw busy();
    // Never wait with the request row locked. The dispatcher may need that row to finish.
    const [{ acquired }] = await tx.$queryRaw`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${deliveryLockKey(approver.id)}, 0)) AS acquired
    `;
    if (!acquired) throw busy();
  }
  if (approverId) {
    const [pending] = await tx.$queryRaw`
      SELECT id FROM "ApprovalLinkEmailAttempt"
      WHERE "approvalRequestId" = ${approvalRequestId}::uuid AND "approverId" = ${approverId}::uuid
        AND "deliveryState" = 'PENDING' AND "createdAt" > clock_timestamp() - interval '30 seconds'
      LIMIT 1
    `;
    if (pending) throw busy();
  }
  await tx.approvalLinkEmailAttempt.updateMany({
    where: { approvalRequestId, approverId, deliveryState: "PENDING" },
    data: { deliveryState: "SKIPPED", encryptedLink: null, encryptionKeyId: null, nextDeliveryAt: null },
  });
}

function expirePending(tx, id) {
  const scope = id ? Prisma.sql`AND id = ${id}::uuid` : Prisma.empty;
  return tx.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt"
    SET "deliveryState" = 'SKIPPED', "deliveryReason" = 'EXPIRED', "encryptedLink" = NULL,
      "encryptionKeyId" = NULL, "nextDeliveryAt" = NULL
    WHERE "deliveryState" = 'PENDING' AND "createdAt" <= clock_timestamp() - interval '1 hour' ${scope}
  `;
}

async function discardPending(tx, id, deliveryState, deliveryReason) {
  await tx.approvalLinkEmailAttempt.update({
    where: { id },
    data: { deliveryState, deliveryReason, encryptedLink: null, encryptionKeyId: null, nextDeliveryAt: null },
  });
}

async function deferForKey(tx, id, reason) {
  await tx.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt" SET "deliveryReason" = ${reason}, "nextDeliveryAt" = clock_timestamp() + interval '5 minutes'
    WHERE id = ${id}::uuid
  `;
  return { state: "PENDING" };
}

function recoverLink(id, attempt) {
  const candidates = attempt.encryptionKeyId ? [keys.get(attempt.encryptionKeyId)] : [...keys.values()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return decryptLink(id, attempt.encryptedLink, candidate);
    } catch {
      // An unversioned job may still be recoverable with a historical key.
    }
  }
  return null;
}

export async function readApprovalDispatchWindow(tx, organizationId, nowMs) {
  const [window] = await tx.$queryRaw`
    SELECT count(*) AS count,
      (extract(epoch FROM min("dispatchStartedAt")) * 1000)::bigint + ${dispatchPermitWindowMs}::bigint AS "nextMs"
    FROM "ApprovalLinkEmailAttempt"
    WHERE "organizationId" = ${organizationId}::uuid
      AND "dispatchStartedAt" > to_timestamp((${nowMs}::bigint - ${dispatchPermitWindowMs}::bigint) / 1000.0)
  `;
  return window;
}

async function claimDelivery(id, approvalRequestId) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ApprovalRequest" WHERE id = ${approvalRequestId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "ApprovalLinkEmailAttempt" WHERE id = ${id}::uuid FOR UPDATE`;
    if (await expirePending(tx, id)) return { state: "SKIPPED" };
    const attempt = await tx.approvalLinkEmailAttempt.findUnique({
      where: { id },
      select: {
        deliveryState: true, encryptedLink: true, encryptionKeyId: true, organizationId: true, approvalRequestId: true,
        organization: { select: { name: true } },
        approver: { select: { id: true, name: true, email: true, expiresAt: true, tokenHash: true } },
        approvalRequest: { select: { status: true, message: true, snapshot: true, deployment: { select: { label: true } } } },
      },
    });
    if (!attempt || attempt.approvalRequestId !== approvalRequestId) return { state: "SKIPPED" };
    if (attempt.deliveryState !== "PENDING") return { state: attempt.deliveryState };

    const [due] = await tx.$queryRaw`
      SELECT id FROM "ApprovalLinkEmailAttempt"
      WHERE id = ${id}::uuid AND ("nextDeliveryAt" IS NULL OR "nextDeliveryAt" <= clock_timestamp())
    `;
    if (!due) return { state: "PENDING" };

    const { approver, approvalRequest: request } = attempt;
    if (attempt.encryptionKeyId && !keys.has(attempt.encryptionKeyId)) {
      return deferForKey(tx, id, "KEY_UNAVAILABLE");
    }
    const link = recoverLink(id, attempt);
    if (!link) {
      if (!attempt.encryptionKeyId) return deferForKey(tx, id, "LEGACY_KEY_UNVERIFIED");
      await discardPending(tx, id, "FAILED", "AUTHENTICATION_FAILED");
      return { state: "FAILED" };
    }
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
    const valid = token && hashToken(token) === approver.tokenHash && request.status === "OPEN";
    if (!valid) {
      await discardPending(tx, id, "SKIPPED", "STALE_LINK");
      return { state: "SKIPPED" };
    }
    await lockEmailQuota(tx, attempt.organizationId);
    if (await expirePending(tx, id)) return { state: "SKIPPED" };

    const [{ nowMs }] = await tx.$queryRaw`
      SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "nowMs"
    `;
    const { count, nextMs } = await readApprovalDispatchWindow(tx, attempt.organizationId, nowMs);
    if (count >= 20n) {
      await tx.$executeRaw`
        UPDATE "ApprovalLinkEmailAttempt" SET "deliveryReason" = 'DISPATCH_QUOTA',
          "nextDeliveryAt" = to_timestamp(${nextMs}::bigint / 1000.0)
        WHERE id = ${id}::uuid
      `;
      return { state: "PENDING" };
    }

    const fenced = await tx.$executeRaw`
      UPDATE "ApprovalApprover" AS approver
      SET "emailDeliveryUntil" = clock_timestamp() + interval '45 seconds'
      WHERE id = ${approver.id}::uuid AND "expiresAt" > clock_timestamp()
        AND ("emailDeliveryUntil" IS NULL OR "emailDeliveryUntil" <= clock_timestamp())
    `;
    if (!fenced) {
      await discardPending(tx, id, "SKIPPED", "STALE_LINK");
      return { state: "SKIPPED" };
    }

    // Once claimed, a crash is ambiguous. Remove the ciphertext in the claim
    // transaction so a recovery sweep cannot send this attempt again. Round
    // the permit up to the next millisecond so it cannot expire too early.
    await tx.$executeRaw`
      UPDATE "ApprovalLinkEmailAttempt" SET "deliveryState" = 'SENDING', "encryptedLink" = NULL,
        "encryptionKeyId" = NULL, "nextDeliveryAt" = NULL, "deliveryReason" = NULL,
        "dispatchStartedAt" = to_timestamp((${nowMs}::bigint + 1) / 1000.0),
        "sendUntil" = (SELECT "emailDeliveryUntil" FROM "ApprovalApprover" WHERE id = ${approver.id}::uuid)
      WHERE id = ${id}::uuid
    `;
    return {
      state: "SENDING", link, approver, organization: attempt.organization.name,
      request: { ...request, snapshot: request.snapshot.client },
    };
  }, { isolationLevel: "ReadCommitted" });
}

async function sendApprovalLink(organization, request, approver, link, signal, startDeadline) {
  const invitation = `${organization} asks you to review ${request.snapshot.projectName}, version ${request.deployment.label}`;
  const message = {
    to: approver.email,
    subject: emailSubject(invitation),
    ...renderEmail({
      greetingName: withoutCapabilities(approver.name),
      paragraphs: [
        withoutCapabilities(invitation),
        ...(request.message ? [emailExcerpt(request.message, 1000)] : []),
        `This link expires at ${formatEmailDate(approver.expiresAt)}. This personal link is for you. Please keep it private.`,
      ],
      action: { label: "Review release", url: link },
    }),
  };
  if (performance.now() >= startDeadline) return "FAILED";
  await sendMailWithDeadline(message, undefined, signal);
  return "SENT";
}

async function dispatchWithLock(id, approvalRequestId, signal) {
  const startDeadline = performance.now() + dispatchStartDeadlineMs;
  const claim = await claimDelivery(id, approvalRequestId);
  if (!claim.link) return claim.state;
  let state = "FAILED";
  // Leave ample time for the 10-second transport deadline within the database fence.
  try {
    state = await sendApprovalLink(claim.organization, claim.request, claim.approver, claim.link, signal, startDeadline);
  } catch (error) {
    // SMTP negative replies are explicit rejections. A lost acknowledgement,
    // socket close or timeout is ambiguous and must not trigger an automatic resend.
    state = Number.isInteger(error?.responseCode) && error.responseCode >= 400 && error.responseCode < 600
      ? "FAILED" : "UNKNOWN";
  }
  return prisma.$transaction(async (tx) => {
    // Keep lock order identical to claim/invalidation and only release our own fence.
    await tx.$queryRaw`SELECT id FROM "ApprovalRequest" WHERE id = ${approvalRequestId}::uuid FOR UPDATE`;
    await tx.$executeRaw`
      UPDATE "ApprovalApprover" AS approver SET "emailDeliveryUntil" = NULL
      FROM "ApprovalLinkEmailAttempt" AS attempt
      WHERE attempt.id = ${id}::uuid AND approver.id = attempt."approverId"
        AND attempt."deliveryState" = 'SENDING' AND approver."emailDeliveryUntil" = attempt."sendUntil"
    `;
    // The sweeper may have recorded UNKNOWN while this single-use claim was
    // in flight. A definitive result can settle it without making it retryable.
    await tx.approvalLinkEmailAttempt.updateMany({
      where: { id, deliveryState: { in: state === "UNKNOWN" ? ["SENDING"] : ["SENDING", "UNKNOWN"] } },
      data: { deliveryState: state, sendUntil: null },
    });
    const attempt = await tx.approvalLinkEmailAttempt.findUnique({
      where: { id }, select: { deliveryState: true },
    });
    return attempt?.deliveryState ?? "UNKNOWN";
  });
}

async function deliveryLockQuery(client, sql, values, deadlineMs) {
  let timer;
  try {
    return await Promise.race([
      client.query(sql, values),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("Approval delivery lock query timed out"), {
          code: "APPROVAL_DELIVERY_QUERY_TIMEOUT",
        })), deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function verifyDeliveryLockDomain(client, deadlineMs) {
  const probe = `pinforth-approval-delivery-probe:${randomUUID()}`;
  await prisma.$transaction(async (tx) => {
    const [{ acquired }] = await tx.$queryRaw`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${probe}, 0)) AS acquired
    `;
    if (!acquired) throw new Error("Could not acquire approval delivery verification lock");

    // The standalone statement cannot leave a session lock on a wrong database.
    const { rows: [delivery] } = await deliveryLockQuery(client,
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [probe], deadlineMs);
    if (delivery?.acquired !== false) {
      throw new Error("Approval delivery and Prisma must share a PostgreSQL advisory-lock domain");
    }
  });
}

export async function withApprovalDeliveryLock(pool, approverId, send, deadlineMs = 3_000, applicationIdentity,
  verifyDomain = false) {
  const client = await pool.connect();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const key = deliveryLockKey(approverId);
  let acquired = false;
  let destroy = true;
  client.on("error", abort);
  client.on("end", abort);
  try {
    if (applicationIdentity) {
      const { rows: [identity] } = await deliveryLockQuery(client,
        "SELECT session_user::text AS role, current_database() AS database", [], deadlineMs);
      // PgBouncer assigns server pools by database alias and backend login role.
      // Distinct session_user values also catch aliases forced to the same backend role.
      if (identity.database !== applicationIdentity.database || identity.role === applicationIdentity.role) {
        throw new Error("Approval delivery requires the same database and a separate PgBouncer backend role");
      }
    }
    if (verifyDomain) await verifyDeliveryLockDomain(client, deadlineMs);
    const { rows } = await deliveryLockQuery(client,
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired", [key], deadlineMs);
    acquired = rows[0].acquired === true;
    destroy = false;
    if (!acquired) return "SENDING";
    controller.signal.throwIfAborted();
    return await send(controller.signal);
  } finally {
    try {
      if (acquired) {
        destroy = true;
        let reason;
        if (controller.signal.aborted) reason = "connection_lost";
        else {
          try {
            const { rows } = await deliveryLockQuery(client,
              "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked", [key], deadlineMs);
            if (rows[0]?.unlocked === true) destroy = false;
            else reason = "lock_not_owned";
          } catch (error) {
            reason = error?.code === "APPROVAL_DELIVERY_QUERY_TIMEOUT" ? "timeout" : "query_failed";
          }
        }
        if (reason) console.warn(JSON.stringify({ event: "approval_delivery_unlock_failed", reason }));
      }
    } finally {
      // A timeout leaves acquisition/ownership unknown. Never reuse that connection.
      // A session pool must also clear locks when a disconnected client is recycled.
      client.removeListener("error", abort);
      client.removeListener("end", abort);
      client.release(destroy || controller.signal.aborted);
    }
  }
}

export async function dispatchApprovalLinkEmail(id, approvalRequestId) {
  const attempt = await prisma.approvalLinkEmailAttempt.findUnique({
    where: { id, approvalRequestId }, select: { approverId: true, deliveryState: true },
  });
  if (attempt?.deliveryState !== "PENDING") return attempt?.deliveryState ?? "SKIPPED";

  const applicationIdentity = env.APPROVAL_DELIVERY_DATABASE_MODE === "session" ? await getPrismaDatabaseIdentity() : undefined;
  return withApprovalDeliveryLock(deliveryPool, attempt.approverId,
    (signal) => dispatchWithLock(id, approvalRequestId, signal), undefined, applicationIdentity, true);
}

export async function deliverApprovalLinks(approvalRequestId, issued) {
  const results = await Promise.allSettled(issued.map(async ({ deliveryId, linkEmail }) => {
    if (!deliveryId) return linkEmail ?? null;
    const state = await dispatchApprovalLinkEmail(deliveryId, approvalRequestId);
    return state === "SENT" ? "SENT" : ["PENDING", "SENDING"].includes(state) ? null : "FAILED";
  }));
  return issued.map(({ approverId, link }, index) => ({
    approverId, link, linkEmail: results[index].status === "fulfilled" ? results[index].value : "FAILED",
  }));
}

export async function sweepApprovalLinkEmails() {
  await expirePending(prisma);
  await prisma.$executeRaw`
    UPDATE "ApprovalLinkEmailAttempt"
    SET "deliveryState" = 'UNKNOWN', "sendUntil" = NULL
    WHERE "deliveryState" = 'SENDING' AND "sendUntil" <= clock_timestamp()
  `;
  const pending = await prisma.$queryRaw`
    SELECT id, "approvalRequestId" FROM (
      SELECT id, "approvalRequestId", "createdAt",
        row_number() OVER (PARTITION BY "organizationId" ORDER BY "createdAt", id) AS turn
      FROM "ApprovalLinkEmailAttempt"
      WHERE "deliveryState" = 'PENDING' AND "createdAt" <= clock_timestamp() - interval '30 seconds'
        AND ("nextDeliveryAt" IS NULL OR "nextDeliveryAt" <= clock_timestamp())
    ) AS due
    ORDER BY turn, "createdAt", id LIMIT 50
  `;
  const outcomes = [];
  for (let i = 0; i < pending.length; i += 5) {
    outcomes.push(...await Promise.allSettled(pending.slice(i, i + 5)
      .map(({ id, approvalRequestId }) => dispatchApprovalLinkEmail(id, approvalRequestId))));
  }
  return outcomes.filter((outcome) => outcome.status === "rejected").length;
}
