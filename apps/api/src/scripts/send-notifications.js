import { prisma } from "../lib/prisma.js";
import { safeErrorTag } from "../lib/safe-error-tag.js";
import { sweepApprovalLinkEmails } from "../modules/approvals/approval-link-email.service.js";
import { notificationQueue } from "../modules/notifications/notifications.service.js";

try {
  const [team, approvals] = await Promise.allSettled([notificationQueue.sweep(), sweepApprovalLinkEmails()]);
  if (team.status === "fulfilled") {
    console.log(JSON.stringify(team.value));
    if (team.value.failed) process.exitCode = 1;
  } else {
    console.error(`Notification sweep failed: ${safeErrorTag(team.reason)}`);
    process.exitCode = 1;
  }
  if (approvals.status === "rejected") {
    console.error(`Approval link sweep failed: ${safeErrorTag(approvals.reason)}`);
    process.exitCode = 1;
  } else if (approvals.value) {
    console.error(`Approval link recovery failed for ${approvals.value} deliveries`);
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}
