import { formatEmailDate, renderEmail, sendMailWithDeadline } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { emailExcerpt, emailSubject, withoutCapabilities } from "../notifications/notification-handlers.js";

async function reserveEmailAttempt(organizationId, approvalRequestId) {
  return prisma.$transaction(async (tx) => {
    // Serialize reservations across instances. Neither SMTP nor the original
    // approval transaction waits inside this lock.
    const key = `pinforth-approval-link-email:${organizationId}`;
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const [{ now }] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
    const perRequest = await tx.approvalLinkEmailAttempt.count({ where: { approvalRequestId } });
    const recent = await tx.approvalLinkEmailAttempt.count({
      where: { organizationId, createdAt: { gt: new Date(now.getTime() - 60 * 60 * 1000) } },
    });
    if (perRequest >= 3 || recent >= 20) return null;

    const organization = await tx.organization.findUniqueOrThrow({
      where: { id: organizationId }, select: { name: true },
    });
    await tx.approvalLinkEmailAttempt.create({ data: { organizationId, approvalRequestId, createdAt: now } });
    return organization.name;
  }, { isolationLevel: "ReadCommitted" });
}

export async function deliverApprovalLink(organizationId, { request, link }, emailLink) {
  if (!emailLink || !link) return null;
  try {
    const organization = await reserveEmailAttempt(organizationId, request.id);
    if (organization === null) return "RATE_LIMITED";
    const invitation = `${organization} asks you to review ${request.snapshot.projectName}, version ${request.deployment.label}`;
    await sendMailWithDeadline({
      to: request.approverEmail,
      subject: emailSubject(invitation),
      ...renderEmail({
        greetingName: withoutCapabilities(request.approverName),
        paragraphs: [
          withoutCapabilities(invitation),
          ...(request.message ? [emailExcerpt(request.message, 1000)] : []),
          `This link expires at ${formatEmailDate(request.expiresAt)}. This personal link is for you. Please keep it private.`,
        ],
        action: { label: "Review release", url: link },
      }),
    });
    return "SENT";
  } catch {
    // Transport errors may contain the message or raw link.
    return "FAILED";
  }
}
