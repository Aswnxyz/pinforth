import { setTimeout as delay } from "node:timers/promises";
import { onBehalfMethodLabels } from "@pinforth/shared";
import { prisma } from "../../lib/prisma.js";
import { formatEmailDate, MAIL_SEND_TIMEOUT_SECONDS, renderEmail, sendMailWithDeadline } from "../../lib/mailer.js";
import { emailSubject, withoutCapabilities } from "../notifications/notification-handlers.js";

async function reserveNotice(decision) {
  const { id, approverId, approvalRequest: { id: requestId, project: { organizationId } } } = decision;
  return prisma.$transaction(async (tx) => {
    const key = `approval-on-behalf-notice:${organizationId}`;
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const existing = await tx.approvalOnBehalfNotice.findUnique({ where: { decisionId: id } });
    if (existing) return { notice: existing, send: false };

    const [{ now }] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
    const perApprover = await tx.approvalOnBehalfNotice.count({
      where: { decision: { approvalRequestId: requestId, approverId }, attemptedAt: { not: null } },
    });
    const recent = await tx.approvalOnBehalfNotice.count({
      where: { organizationId, attemptedAt: { gt: new Date(now.getTime() - 60 * 60 * 1000) } },
    });
    const limited = perApprover >= 3 || recent >= 20;
    const notice = await tx.approvalOnBehalfNotice.create({
      data: {
        decisionId: id, organizationId, attemptedAt: limited ? null : now,
        status: limited ? "RATE_LIMITED" : null,
      },
    });
    return { notice, send: !limited };
  }, { isolationLevel: "ReadCommitted" });
}

async function readExistingNotice(notice) {
  if (notice.status) return notice.status;
  // A retry can arrive during SMTP. Wait briefly for the existing send instead
  // of claiming it again. An abandoned reservation stays used.
  const deadline = notice.attemptedAt.getTime() + (MAIL_SEND_TIMEOUT_SECONDS + 1) * 1000;
  const readStatus = async () => {
    const current = await prisma.approvalOnBehalfNotice.findUniqueOrThrow({
      where: { decisionId: notice.decisionId }, select: { status: true },
    });
    return current.status;
  };
  while (Date.now() < deadline) {
    await delay(100);
    const status = await readStatus();
    if (status) return status;
  }
  // The reservation snapshot can be stale by the time the replay reaches this deadline.
  return (await readStatus()) ?? "FAILED";
}

export async function deliverOnBehalfNotice(decisionId) {
  try {
    const decision = await prisma.approvalDecision.findUniqueOrThrow({
      where: { id: decisionId, source: "TEAM_ON_BEHALF" },
      select: {
        id: true, approverId: true, decision: true, confirmedEmail: true, confirmedName: true, method: true, createdAt: true,
        recordedBy: { select: { name: true } },
        approvalRequest: {
          select: {
            id: true, deployment: { select: { label: true } },
            project: { select: { name: true, organizationId: true, organization: { select: { name: true } } } },
          },
        },
      },
    });
    const { notice, send } = await reserveNotice(decision);
    if (!send) return await readExistingNotice(notice);

    const { project, deployment } = decision.approvalRequest;
    const actor = decision.recordedBy?.name ?? "A team member";
    const action = decision.decision === "APPROVED" ? "approved" : "requested changes to";
    const method = onBehalfMethodLabels[decision.method].toLowerCase();
    let status = "SENT";
    try {
      await sendMailWithDeadline({
        to: decision.confirmedEmail,
        subject: emailSubject(`Your decision for ${project.name} ${deployment.label} was recorded`),
        ...renderEmail({
          greetingName: withoutCapabilities(decision.confirmedName),
          paragraphs: [
            withoutCapabilities(`${actor} recorded that you ${action} ${project.name} ${deployment.label} on ${formatEmailDate(decision.createdAt)}, after your ${method}.`),
            withoutCapabilities(`If this is wrong, contact ${project.organization.name}.`),
          ],
        }),
      });
    } catch {
      status = "FAILED";
    }
    await prisma.approvalOnBehalfNotice.update({ where: { decisionId }, data: { status } });
    return status;
  } catch {
    // The approval has already committed. Transport errors must not expose
    // mail contents or cause a second attempt.
    return "FAILED";
  }
}
