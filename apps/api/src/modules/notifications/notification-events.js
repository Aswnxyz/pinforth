import { enqueueNotifications } from "./notification-queue.repository.js";

const managers = { role: { in: ["OWNER", "ADMIN"] } };

export async function enqueueApprovalDecision(tx, organizationId, decisionId, creatorId) {
  const members = await tx.organizationMember.findMany({
    where: { organizationId, OR: [managers, ...(creatorId ? [{ userId: creatorId }] : [])] },
    select: { userId: true },
  });
  const event = { organizationId, kind: "APPROVAL_DECIDED", subjectId: decisionId };
  await enqueueNotifications(tx, { ...event, recipientUserIds: members.map(({ userId }) => userId) });
  return event;
}

export async function enqueueGuestNotification(tx, round, kind, subjectId, assigneeId = null) {
  const organizationId = round.project.organizationId;
  const preferred = [
    ...(assigneeId ? [{ id: assigneeId }] : []),
    ...(round.createdById ? [{ userId: round.createdById }] : []),
  ];
  const candidates = preferred.length ? await tx.organizationMember.findMany({
    where: { organizationId, OR: preferred },
    select: { id: true, userId: true },
  }) : [];
  const recipient = candidates.find(member => assigneeId && member.id === assigneeId)
    ?? candidates.find(member => member.userId === round.createdById);
  const recipients = recipient ? [recipient] : await tx.organizationMember.findMany({
    where: { organizationId, ...managers },
    select: { userId: true },
  });
  const event = { organizationId, kind, subjectId };
  await enqueueNotifications(tx, {
    ...event,
    batchKey: kind === "GUEST_FEEDBACK" ? round.id : null,
    recipientUserIds: recipients.map(({ userId }) => userId),
  });
  return event;
}
