import { env } from "../../config/env.js";
import { NotificationKind } from "../../generated/prisma/index.js";
import { MAIL_SEND_TIMEOUT_SECONDS, renderEmail, sendMail, sendMailWithDeadline, trackPendingMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { safeErrorTag } from "../../lib/safe-error-tag.js";
import { notificationHandlers, withoutCapabilities } from "./notification-handlers.js";
import {
  claimFeedbackBatch,
  claimIndividual,
  finishClaim,
  hasSendTime,
  listReadyFeedbackGroups,
  purgeTerminalNotifications,
  queueTime,
} from "./notification-queue.repository.js";

export { enqueueNotifications } from "./notification-queue.repository.js";

const RETRY_MINUTES = [1, 5, 15, 60];
const SMTP_ERROR_NAMES = new Set(["Error", "TypeError", "TimeoutError", "AbortError"]);
const SMTP_ERROR_CODES = new Set([
  "EAI_AGAIN", "EAUTH", "ECONNECTION", "ECONNREFUSED", "ECONNRESET", "EDNS", "EENVELOPE",
  "EHOSTUNREACH", "EMESSAGE", "ENETUNREACH", "ENOTFOUND", "EPIPE", "ESOCKET", "ETIMEDOUT", "ETLS",
]);
const FEEDBACK = NotificationKind.GUEST_FEEDBACK;

function transportError(error) {
  const { name, code } = error ?? {};
  const safeName = SMTP_ERROR_NAMES.has(name) ? name : "TransportError";
  return SMTP_ERROR_CODES.has(code) ? `${safeName}:${code}` : safeName;
}

function recipientSkipReason(recipient, membershipIds, organizationId) {
  if (!membershipIds.has(organizationId)) return "NOT_MEMBER";
  if (!recipient.emailVerifiedAt) return "EMAIL_UNVERIFIED";
  if (recipient.notificationPreferences[0]?.enabled === false) return "TURNED_OFF";
  return null;
}

async function prepareClaim(rows, handler, skips) {
  const { recipientUserId, kind } = rows[0];
  const recipient = await prisma.user.findUnique({
    where: { id: recipientUserId },
    select: {
      email: true,
      name: true,
      emailVerifiedAt: true,
      memberships: {
        where: { organizationId: { in: [...new Set(rows.map(row => row.organizationId))] } },
        select: { organizationId: true },
      },
      notificationPreferences: { where: { kind }, select: { enabled: true } },
    },
  });
  const membershipIds = new Set(recipient?.memberships.map(member => member.organizationId));
  for (const row of rows) {
    const reason = recipientSkipReason(recipient, membershipIds, row.organizationId);
    if (reason) skips.set(row.id, reason);
  }
  const eligible = rows.filter(row => !skips.has(row.id));
  if (!eligible.length) return null;

  // A handler returns a map keyed by notification ID. Missing subjects include
  // deleted or inaccessible subjects and are skipped without rendering.
  const subjects = await handler.loadSubjects(eligible);
  const entries = [];
  for (const row of eligible) {
    const subject = subjects.get(row.id);
    if (subject == null) skips.set(row.id, "SUBJECT_GONE");
    else entries.push({ notification: row, subject });
  }
  if (!entries.length) return null;

  const { subject, paragraphs, action, links } = await handler.render({
    recipient: { id: recipientUserId, name: recipient.name },
    entries,
  });
  const manageUrl = new URL("/account#email-notifications", env.APP_URL);
  return {
    to: recipient.email,
    subject,
    ...renderEmail({
      greetingName: recipient.name ? withoutCapabilities(recipient.name) : undefined,
      paragraphs,
      action,
      links,
      footer: `Manage email notifications: ${manageUrl}`,
    }),
  };
}

function deliveryOutcome(attempts, skipReason, lastError) {
  if (skipReason) return { status: "SKIPPED", skipReason };
  if (!lastError) return { status: "SENT" };
  const retryMinutes = RETRY_MINUTES[attempts - 1];
  return { status: retryMinutes ? "PENDING" : "FAILED", lastError, retryMinutes };
}

function compareRows(a, b) {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

// A handler loads current subjects within
// each row's organization and renders one message for the surviving entries.
// The sweep leaves unregistered kinds queued until their handlers are wired.
export function createNotificationQueue({ handlers = {}, send = sendMail } = {}) {
  const individualKinds = Object.values(NotificationKind).filter(kind => kind !== FEEDBACK && handlers[kind]);

  async function processClaim(rows, result) {
    const skips = new Map();
    let message;
    let lastError;
    try {
      message = await prepareClaim(rows.sort(compareRows), handlers[rows[0].kind], skips);
    } catch (error) {
      lastError = `PreparationError:${safeErrorTag(error)}`;
    }

    if (message) {
      if (!await hasSendTime(rows, MAIL_SEND_TIMEOUT_SECONDS)) return;
      try {
        await sendMailWithDeadline(message, send);
      } catch (error) {
        lastError = transportError(error);
      }
    }
    if (lastError) result.failed++;

    const outcomes = rows.map(({ id, attempts, claimedUntil }) => ({
      id, attempts, claimedUntil, ...deliveryOutcome(attempts, skips.get(id), lastError),
    }));
    const finished = await finishClaim(outcomes);
    if (!finished) return;
    result.sent += outcomes.filter(({ status }) => status === "SENT").length;
    result.skipped += skips.size;
  }

  async function sendIndividuals(result, cutoff, kinds, event, limit) {
    for (let i = 0; i < limit; i++) {
      const row = await claimIndividual(kinds, cutoff, event);
      if (!row) break;
      await processClaim([row], result);
    }
  }

  async function sendFeedback(result, cutoff) {
    if (!handlers[FEEDBACK]) return;
    for (const candidate of await listReadyFeedbackGroups(cutoff)) {
      for (;;) {
        const rows = await claimFeedbackBatch(candidate, cutoff);
        if (!rows.length) break;
        await processClaim(rows, result);
      }
    }
  }

  return {
    // Start this after the caller commits. Its promise can be ignored by the
    // caller because unexpected errors are contained here and leases recover.
    async dispatchAfterCommit(event) {
      if (!individualKinds.includes(event.kind)) return;
      try {
        const result = { sent: 0, skipped: 0, failed: 0 };
        await sendIndividuals(result, await queueTime(), [event.kind], event, Infinity);
        return result;
      } catch (error) {
        console.error(`Notification dispatcher failed: ${safeErrorTag(error)}`);
      }
    },

    async sweep() {
      const result = { sent: 0, skipped: 0, failed: 0, purged: 0 };
      const cutoff = await queueTime();
      const outcomes = await Promise.allSettled([
        sendIndividuals(result, cutoff, individualKinds, null, 100),
        sendFeedback(result, cutoff),
        purgeTerminalNotifications(),
      ]);
      // Let all connections finish before the CLI disconnects, even on database errors.
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
      result.purged = outcomes[2].value;
      return result;
    },
  };
}

// Scheduled sweeps and post-commit dispatch use the same handlers.
export const notificationQueue = createNotificationQueue({ handlers: notificationHandlers });

export function dispatchNotificationAfterCommit(event) {
  trackPendingMail(notificationQueue.dispatchAfterCommit(event));
}
