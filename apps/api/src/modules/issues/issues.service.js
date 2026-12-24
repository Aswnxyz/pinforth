import { ISSUE_DUPLICATES_LIMIT } from "@pinforth/shared";
import { attachmentSelect, toAttachment, consumeAttachments, authorizeAttachmentMember } from "../attachments/attachments.service.js";
import { AppError, forbidden, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { lockOrganizationMembership } from "../organizations/members.service.js";

const userSelect = {
  id: true,
  name: true,
  email: true,
};

const memberSelect = {
  id: true,
  user: { select: userSelect },
};

const environmentSelect = {
  id: true,
  name: true,
  slug: true,
};

const personSelect = {
  id: true,
  name: true,
};

const workRoleActorSelect = (organizationId) => ({
  ...personSelect,
  memberships: {
    where: { organizationId },
    select: { workRoles: true },
  },
});

const deploymentSummarySelect = {
  id: true,
  label: true,
  environmentId: true,
  createdAt: true,
};

const issueSelectSummary = {
  id: true,
  number: true,
  title: true,
  type: true,
  priority: true,
  status: true,
  source: true,
  closeReason: true,
  guestName: true,
  guestEmail: true,
  createdAt: true,
  updatedAt: true,
  environment: { select: environmentSelect },
  reporter: { select: userSelect },
  assignee: { select: memberSelect },
  reviewRound: {
    select: {
      id: true,
      name: true,
    },
  },
  _count: { select: { comments: { where: { deletedAt: null } } } },
};

const fixFields = {
  id: true,
  issueId: true,
  attemptNumber: true,
  note: true,
  clientMutationId: true,
  createdAt: true,
  withdrawnAt: true,
  deployment: { select: deploymentSummarySelect },
  withdrawnBy: { select: personSelect },
};

const fixSelect = (organizationId) => ({
  ...fixFields,
  submittedBy: { select: workRoleActorSelect(organizationId) },
});

const verificationSelect = (organizationId) => ({
  evidence: { select: attachmentSelect, orderBy: { id: "asc" } },
  id: true,
  issueId: true,
  fixSubmissionId: true,
  result: true,
  note: true,
  selfVerified: true,
  createdAt: true,
  deployment: { select: deploymentSummarySelect },
  verifiedBy: { select: workRoleActorSelect(organizationId) },
});

// Detail adds verification state without changing the summary shape used by
// the list. `_count.fixSubmissions` is the stable attempt count.
const issueSelectDetail = (organizationId, projectId) => ({
  attachments: { where: { deletedAt: null, verificationId: null, state: "READY" }, select: attachmentSelect, orderBy: { createdAt: "asc" } },
  ...issueSelectSummary,
  description: true,
  reproSteps: true,
  acceptanceCriteria: true,
  projectId: true,
  pageUrl: true,
  reportedOn: { select: { id: true, environmentId: true, label: true, createdAt: true } },
  context: true,
  closeNote: true,
  closedAt: true,
  closedBy: { select: personSelect },
  duplicateOf: { select: { number: true, projectId: true } },
  duplicates: {
    where: { projectId },
    orderBy: { number: "desc" },
    take: ISSUE_DUPLICATES_LIMIT + 1,
    select: { number: true, title: true },
  },
  _count: {
    select: {
      comments: { where: { deletedAt: null } },
      fixSubmissions: true,
    },
  },
  fixSubmissions: {
    orderBy: [{ attemptNumber: "desc" }],
    take: 1,
    select: {
      ...fixSelect(organizationId),
      verification: { select: verificationSelect(organizationId) },
    },
  },
});

const toAssignee = (member) => {
  if (!member) return null;
  return {
    id: member.id,
    name: member.user.name,
    email: member.user.email,
  };
};

const iso = (value) => value.toISOString();

const toWorkRoleActor = (actor) => actor ? {
  id: actor.id,
  name: actor.name,
  workRoles: actor.memberships[0]?.workRoles ?? [],
} : null;

const toFixDeployment = (deployment) => ({
  id: deployment.id,
  label: deployment.label,
  environmentId: deployment.environmentId,
  createdAt: iso(deployment.createdAt),
});

const toFix = (fix) => ({
  id: fix.id,
  issueId: fix.issueId,
  attemptNumber: fix.attemptNumber,
  deployment: toFixDeployment(fix.deployment),
  submittedBy: toWorkRoleActor(fix.submittedBy),
  note: fix.note,
  clientMutationId: fix.clientMutationId,
  createdAt: iso(fix.createdAt),
  withdrawnAt: fix.withdrawnAt ? iso(fix.withdrawnAt) : null,
  withdrawnBy: fix.withdrawnBy ?? null,
});

const toVerification = (verification) => ({
  evidence: verification.evidence.map(toAttachment),
  id: verification.id,
  issueId: verification.issueId,
  fixSubmissionId: verification.fixSubmissionId,
  deployment: toFixDeployment(verification.deployment),
  verifiedBy: toWorkRoleActor(verification.verifiedBy),
  result: verification.result,
  note: verification.note,
  selfVerified: verification.selfVerified,
  createdAt: iso(verification.createdAt),
});

const toPendingFix = (fix) => ({
  id: fix.id,
  issueId: fix.issueId,
  attemptNumber: fix.attemptNumber,
  deployment: toFixDeployment(fix.deployment),
  submittedBy: toWorkRoleActor(fix.submittedBy),
  note: fix.note,
  createdAt: iso(fix.createdAt),
});

const toVerifiedOn = (verification) => ({
  verificationId: verification.id,
  deployment: {
    id: verification.deployment.id,
    label: verification.deployment.label,
  },
  verifiedBy: toWorkRoleActor(verification.verifiedBy),
  selfVerified: verification.selfVerified,
  verifiedAt: iso(verification.createdAt),
});

const toIssueSummary = (issue) => ({
  id: issue.id,
  number: issue.number,
  title: issue.title,
  type: issue.type,
  priority: issue.priority,
  status: issue.status,
  source: issue.source,
  environment: issue.environment,
  reporter: issue.reporter ?? null,
  guest:
    issue.guestName || issue.guestEmail
      ? {
          name: issue.guestName,
          email: issue.guestEmail,
        }
      : null,
  reviewRound: issue.reviewRound
    ? {
        id: issue.reviewRound.id,
        name: issue.reviewRound.name,
      }
    : null,
  assignee: toAssignee(issue.assignee),
  commentsCount: issue._count.comments,
  closeReason: issue.closeReason ?? null,
  createdAt: iso(issue.createdAt),
  updatedAt: iso(issue.updatedAt),
});

const toIssueDetail = (issue) => {
  const latestFix = issue.fixSubmissions?.[0] ?? null;
  const pendingFix =
    issue.status === "READY_FOR_VERIFICATION" &&
    latestFix &&
    !latestFix.withdrawnAt &&
    !latestFix.verification
      ? toPendingFix(latestFix)
      : null;

  const latestVerification = latestFix?.verification;
  const showsVerification =
    issue.status === "VERIFIED" || (issue.status === "CLOSED" && issue.closeReason === "RESOLVED");

  return {
    ...toIssueSummary(issue),
    attachments: (issue.attachments ?? []).map(toAttachment),
    description: issue.description,
    reproSteps: issue.reproSteps,
    acceptanceCriteria: issue.acceptanceCriteria,
    projectId: issue.projectId,
    pageUrl: issue.pageUrl,
    reportedOn: issue.reportedOn ? {
      id: issue.reportedOn.id,
      environmentId: issue.reportedOn.environmentId,
      label: issue.reportedOn.label,
      createdAt: iso(issue.reportedOn.createdAt),
    } : null,
    context: issue.context,
    attemptCount: issue._count.fixSubmissions,
    pendingFix,
    verifiedOn:
      showsVerification && latestVerification?.result === "PASS"
        ? toVerifiedOn(latestVerification)
        : null,
    closeNote: issue.closeNote ?? null,
    closedAt: issue.closedAt ? iso(issue.closedAt) : null,
    closedBy: issue.closedBy ?? null,
    duplicateOfNumber: issue.duplicateOf?.projectId === issue.projectId ? issue.duplicateOf.number : null,
    duplicates: {
      issues: issue.duplicates.slice(0, ISSUE_DUPLICATES_LIMIT),
      hasMore: issue.duplicates.length > ISSUE_DUPLICATES_LIMIT,
    },
  };
};

const invalidTransition = (message = "This status change is not allowed") =>
  new AppError(409, "INVALID_TRANSITION", message);
const validationError = (message) => new AppError(400, "VALIDATION_ERROR", message);
const fixAlreadyPending = () =>
  new AppError(
    409,
    "FIX_ALREADY_PENDING",
    "This issue already has a fix awaiting verification"
  );
const fixNotCurrent = () =>
  new AppError(
    409,
    "FIX_NOT_CURRENT",
    "This fix is not the current fix awaiting verification"
  );
const idempotencyKeyReused = () =>
  new AppError(
    409,
    "IDEMPOTENCY_KEY_REUSED",
    "This clientMutationId was already used with different input"
  );
const deploymentEnvironmentMismatch = () =>
  new AppError(
    409,
    "DEPLOYMENT_ENVIRONMENT_MISMATCH",
    "The deployment belongs to a different environment than this issue"
  );
const deploymentNotNewer = () =>
  new AppError(
    409,
    "DEPLOYMENT_NOT_NEWER",
    "The selected deployment is older than the fix deployment"
  );
const selfVerificationNotAllowed = () =>
  new AppError(
    403,
    "SELF_VERIFICATION_NOT_ALLOWED",
    "Another organization member must verify your fix"
  );
const environmentLocked = () =>
  new AppError(
    409,
    "ENVIRONMENT_LOCKED",
    "The environment cannot change once a fix has been submitted"
  );

// The client is injectable so updateIssue can validate inside its transaction.
async function assertAssigneeInOrg(organizationId, memberId, client = prisma) {
  if (!memberId) return null;
  const member = await client.organizationMember.findFirst({
    where: { id: memberId, organizationId },
    select: { id: true, user: { select: { name: true } } },
  });
  if (!member) {
    throw new AppError(400, "BAD_REQUEST", "Assignee must be a member of this organization");
  }
  return member;
}

const toAssigneeActivityValue = (assignee) =>
  assignee ? { id: assignee.id, name: assignee.user.name } : null;

const sameList = (left, right) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

// Non-status tracked fields only. Lifecycle changes write their own dedicated
// activity type so a single action never produces contradictory entries.
function buildFieldActivityRows(issueId, actorId, existing, input, nextAssignee) {
  const rows = [];
  const add = (type, oldValue, newValue) => {
    rows.push({ issueId, actorId, type, oldValue, newValue });
  };

  if (input.priority !== undefined && input.priority !== existing.priority) {
    add("PRIORITY_CHANGED", existing.priority, input.priority);
  }
  if (input.type !== undefined && input.type !== existing.type) {
    add("TYPE_CHANGED", existing.type, input.type);
  }
  if (input.assigneeId !== undefined && input.assigneeId !== (existing.assignee?.id ?? null)) {
    add(
      "ASSIGNEE_CHANGED",
      toAssigneeActivityValue(existing.assignee),
      toAssigneeActivityValue(nextAssignee)
    );
  }
  if (input.title !== undefined && input.title !== existing.title) {
    add("TITLE_CHANGED", existing.title, input.title);
  }
  if (
    input.description !== undefined &&
    (input.description ?? null) !== (existing.description ?? null)
  ) {
    add("DESCRIPTION_CHANGED", null, null);
  }
  if (input.reproSteps !== undefined && !sameList(input.reproSteps, existing.reproSteps)) {
    add("REPRO_STEPS_CHANGED", null, null);
  }
  if (input.acceptanceCriteria !== undefined && !sameList(input.acceptanceCriteria, existing.acceptanceCriteria)) {
    add("ACCEPTANCE_CRITERIA_CHANGED", null, null);
  }

  return rows;
}

async function assertEnvironmentInProject(projectId, environmentId, client = prisma) {
  if (!environmentId) return;
  const env = await client.environment.findFirst({
    where: { id: environmentId, projectId },
    select: { id: true },
  });
  if (!env) {
    throw new AppError(400, "BAD_REQUEST", "Environment not found in this project");
  }
}

// Locks the issue row so every lifecycle mutation reads a stable state. The
// query is fully parameterized; no request values are interpolated into SQL.
async function lockIssueRow(tx, projectId, number) {
  const rows = await tx.$queryRaw`
    SELECT id
    FROM "Issue"
    WHERE "projectId" = ${projectId}::uuid AND number = ${number}::int
    FOR UPDATE
  `;

  if (rows.length === 0) {
    throw notFound("Issue not found");
  }

  return rows[0].id;
}

export async function readIssueForUpdate(tx, projectId, number) {
  const issueId = await lockIssueRow(tx, projectId, number);

  const issue = await tx.issue.findUnique({
    where: { id: issueId },
    select: {
      id: true,
      projectId: true,
      number: true,
      title: true,
      description: true,
      reproSteps: true,
      acceptanceCriteria: true,
      type: true,
      priority: true,
      status: true,
      environmentId: true,
      closeReason: true,
      closeNote: true,
      duplicateOfId: true,
      assignee: { select: { id: true, user: { select: { name: true } } } },
      fixSubmissions: {
        orderBy: [{ attemptNumber: "desc" }],
        take: 1,
        select: {
          ...fixFields,
          submittedById: true,
          verification: { select: { id: true } },
        },
      },
      _count: { select: { fixSubmissions: true, verifications: true } },
    },
  });

  if (!issue) {
    throw notFound("Issue not found");
  }

  return issue;
}

async function loadIssueDetail(tx, organizationId, projectId, number) {
  const issue = await tx.issue.findUnique({
    where: { projectId_number: { projectId, number } },
    select: issueSelectDetail(organizationId, projectId),
  });

  if (!issue) {
    throw notFound("Issue not found");
  }

  return issue;
}

const ALLOWED_STATUS_TRANSITIONS = {
  NEW: ["IN_PROGRESS", "CLOSED"],
  IN_PROGRESS: ["NEW", "CLOSED"],
  READY_FOR_VERIFICATION: ["IN_PROGRESS", "CLOSED"],
  VERIFIED: ["IN_PROGRESS", "CLOSED"],
  CLOSED: ["IN_PROGRESS"],
};

function assertStatusTransitionAllowed(from, to) {
  if (!ALLOWED_STATUS_TRANSITIONS[from]?.includes(to)) {
    throw invalidTransition(`Cannot move an issue from ${from} to ${to}`);
  }
}

export async function createIssue(organizationId, projectId, reporterId, input) {
  await assertAssigneeInOrg(organizationId, input.assigneeId);
  await assertEnvironmentInProject(projectId, input.environmentId);

  return prisma.$transaction(async (tx) => {
    if (input.attachmentIds?.length) await authorizeAttachmentMember(tx, { organizationId, uploaderId: reporterId });
    const [counter] = await tx.$queryRaw`
      UPDATE "Project"
      SET "lastIssueNumber" = "lastIssueNumber" + 1
      WHERE id = ${projectId}::uuid
      RETURNING "lastIssueNumber"
    `;

    const nextNumber = Number(counter.lastIssueNumber);

    const issue = await tx.issue.create({
      data: {
        projectId,
        number: nextNumber,
        title: input.title,
        description: input.description ?? null,
        type: input.type ?? "BUG",
        priority: input.priority ?? "MEDIUM",
        status: "NEW",
        source: "DASHBOARD",
        reporterId,
        assigneeId: input.assigneeId ?? null,
        environmentId: input.environmentId ?? null,
      },
      select: issueSelectDetail(organizationId, projectId),
    });

    await tx.issueActivity.create({
      data: { issueId: issue.id, actorId: reporterId, type: "ISSUE_CREATED" },
    });

    await consumeAttachments(tx, input.attachmentIds, {
      organizationId, projectId, uploaderId: reporterId, purpose: "ISSUE",
    }, { issueId: issue.id });
    return toIssueDetail(await loadIssueDetail(tx, organizationId, projectId, nextNumber));
  });
}

export async function listIssues(organizationId, projectId, currentMemberId, query) {
  const asList = (value) => (!value ? null : Array.isArray(value) ? value : [value]);
  const statuses = asList(query.status);
  const priorities = asList(query.priority);
  const baseWhere = {
    projectId,
    ...(query.type ? { type: query.type } : {}),
    ...(priorities ? { priority: { in: priorities } } : {}),
    ...(query.environmentId ? { environmentId: query.environmentId } : {}),
    ...(query.search ? { title: { contains: query.search, mode: "insensitive" } } : {}),
  };

  if (query.assigneeId === "me") {
    baseWhere.assigneeId = currentMemberId;
  } else if (query.assigneeId === "unassigned") {
    baseWhere.assigneeId = null;
  } else if (query.assigneeId) {
    baseWhere.assigneeId = query.assigneeId;
  }

  const [totalCount, statusGroups] = await Promise.all([
    prisma.issue.count({ where: baseWhere }),
    prisma.issue.groupBy({
      by: ["status"],
      where: baseWhere,
      _count: { _all: true },
    }),
  ]);

  const counts = {
    all: totalCount,
    NEW: 0,
    IN_PROGRESS: 0,
    READY_FOR_VERIFICATION: 0,
    VERIFIED: 0,
    CLOSED: 0,
  };

  for (const group of statusGroups) {
    counts[group.status] = group._count._all;
  }

  const listWhere = {
    ...baseWhere,
    ...(statuses ? { status: { in: statuses } } : {}),
  };

  const { page = 1, limit = 20 } = query;
  const totalFiltered = statuses ? statuses.reduce((sum, status) => sum + counts[status], 0) : counts.all;

  const issues = await prisma.issue.findMany({
    where: listWhere,
    select: issueSelectSummary,
    orderBy: { number: "desc" },
    skip: (page - 1) * limit,
    take: limit,
  });

  return {
    issues: issues.map(toIssueSummary),
    pagination: {
      page,
      limit,
      total: totalFiltered,
      totalPages: Math.ceil(totalFiltered / limit) || 1,
    },
    counts,
  };
}

export async function getIssue(organizationId, projectId, number) {
  return toIssueDetail(await loadIssueDetail(prisma, organizationId, projectId, number));
}

export async function updateIssue(organizationId, projectId, number, actorId, input) {
  return prisma.$transaction(async (tx) => {
    // Serialize duplicate graph changes with one another and with target deletion.
    if (input.status === "CLOSED" || input.status === "IN_PROGRESS") {
      await lockOrganizationMembership(tx, organizationId);
    }
    const existing = await readIssueForUpdate(tx, projectId, number);
    return updateLockedIssue(tx, organizationId, existing, actorId, input);
  }, { isolationLevel: "ReadCommitted" });
}

async function resolveDuplicateTarget(tx, issue, number) {
  const [target] = await tx.$queryRaw`
    WITH RECURSIVE chain(id, "duplicateOfId") AS (
      SELECT id, "duplicateOfId" FROM "Issue"
      WHERE "projectId" = ${issue.projectId}::uuid AND number = ${number}::int
      UNION
      SELECT i.id, i."duplicateOfId" FROM "Issue" i
      JOIN chain ON i.id = chain."duplicateOfId"
      WHERE i."projectId" = ${issue.projectId}::uuid
    )
    SELECT target.id, EXISTS(SELECT 1 FROM chain WHERE id = ${issue.id}::uuid) AS circular
    FROM "Issue" target
    WHERE target."projectId" = ${issue.projectId}::uuid AND target.number = ${number}::int
  `;
  if (!target) throw validationError("Duplicate target must be an issue in this project");
  if (target.circular) throw validationError("A duplicate relationship cannot form a cycle");
  return target.id;
}

// Apply the normal issue update and audit rules with the caller's issue lock.
export async function updateLockedIssue(tx, organizationId, existing, actorId, input) {
  const { projectId, number } = existing;
  const latestFix = existing.fixSubmissions[0] ?? null;
  const fixCount = existing._count.fixSubmissions;

  if (input.environmentId !== undefined) {
    if (fixCount > 0 && input.environmentId !== existing.environmentId) {
      throw environmentLocked();
    }
    await assertEnvironmentInProject(projectId, input.environmentId, tx);
  }

  const nextAssignee =
    input.assigneeId !== undefined && input.assigneeId !== null
      ? await assertAssigneeInOrg(organizationId, input.assigneeId, tx)
      : null;

  const data = {
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.type !== undefined ? { type: input.type } : {}),
    ...(input.reproSteps !== undefined && !sameList(input.reproSteps, existing.reproSteps)
      ? { reproSteps: input.reproSteps } : {}),
    ...(input.acceptanceCriteria !== undefined && !sameList(input.acceptanceCriteria, existing.acceptanceCriteria)
      ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
    ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
  };

  const activityRows = buildFieldActivityRows(
    existing.id,
    actorId,
    existing,
    input,
    nextAssignee
  );
  const addActivity = (type, oldValue, newValue) => {
    activityRows.push({ issueId: existing.id, actorId, type, oldValue, newValue });
  };

  const nextStatus = input.status;

  if (nextStatus !== undefined && nextStatus !== existing.status) {
    assertStatusTransitionAllowed(existing.status, nextStatus);

    const isClosing = nextStatus === "CLOSED";
    const isReopening =
      (existing.status === "VERIFIED" || existing.status === "CLOSED") &&
      nextStatus === "IN_PROGRESS";
    const isWithdrawal =
      existing.status === "READY_FOR_VERIFICATION" && nextStatus === "IN_PROGRESS";

    if (isClosing) {
      const reason =
        existing.status === "VERIFIED" ? "RESOLVED" : input.closeReason ?? null;

      if (existing.status === "VERIFIED") {
        if (input.closeReason !== undefined && input.closeReason !== "RESOLVED") {
          throw invalidTransition("A verified issue can only be closed as RESOLVED");
        }
      } else if (!reason) {
        throw validationError("A close reason is required");
      } else if (reason === "RESOLVED") {
        throw invalidTransition(
          "RESOLVED can only be used when closing a verified issue"
        );
      }

      const closeNote = input.closeNote ?? null;
      if (reason === "OTHER" && !closeNote) {
        throw validationError("A close note is required when the reason is OTHER");
      }

      data.status = "CLOSED";
      data.closeReason = reason;
      data.closeNote = closeNote;
      data.closedAt = new Date();
      data.closedById = actorId;
      const duplicateOfNumber = input.duplicateOfNumber;
      if (duplicateOfNumber !== undefined) {
        data.duplicateOfId = await resolveDuplicateTarget(tx, existing, duplicateOfNumber);
      }

      addActivity("ISSUE_CLOSED", existing.status, {
        closeReason: reason,
        closeNote,
        ...(reason === "DUPLICATE" ? { duplicateOfNumber: duplicateOfNumber ?? null } : {}),
      });
    } else if (isReopening) {
      data.status = "IN_PROGRESS";
      data.closeReason = null;
      data.closeNote = null;
      data.closedAt = null;
      data.closedById = null;
      data.duplicateOfId = null;

      addActivity("ISSUE_REOPENED", existing.status, "IN_PROGRESS");
    } else if (isWithdrawal) {
      if (!latestFix || latestFix.withdrawnAt || latestFix.verification) throw fixNotCurrent();
      if (latestFix.submittedById !== actorId) {
        throw forbidden("Only the submitter can withdraw this fix");
      }

      const withdrawnAt = new Date();
      const withdrawn = await tx.fixSubmission.updateMany({
        where: { id: latestFix.id, withdrawnAt: null },
        data: { withdrawnAt, withdrawnById: actorId },
      });

      if (withdrawn.count !== 1) {
        throw fixNotCurrent();
      }

      data.status = "IN_PROGRESS";
      addActivity("FIX_WITHDRAWN", {
        fixId: latestFix.id,
        attemptNumber: latestFix.attemptNumber,
        deploymentId: latestFix.deployment.id,
        deploymentLabel: latestFix.deployment.label,
      }, null);
    } else {
      data.status = nextStatus;
      addActivity("STATUS_CHANGED", existing.status, nextStatus);
    }
  } else if (nextStatus === "CLOSED" && existing.status === "CLOSED") {
    // Changing closure metadata after the fact would rewrite history.
    const sameReason =
      input.closeReason === undefined || input.closeReason === existing.closeReason;
    const sameNote =
      input.closeNote === undefined ||
      (input.closeNote ?? null) === (existing.closeNote ?? null);

    if (!sameReason || !sameNote) {
      throw invalidTransition("A closed issue's close details cannot be changed");
    }
    if (input.duplicateOfNumber !== undefined &&
        await resolveDuplicateTarget(tx, existing, input.duplicateOfNumber) !== existing.duplicateOfId) {
      throw invalidTransition("A closed issue's duplicate target cannot be changed");
    }
  }

  const changed = Object.entries(data).some(([field, value]) =>
    value !== (field === "assigneeId" ? existing.assignee?.id ?? null : existing[field])
  );
  if (!changed) return toIssueDetail(await loadIssueDetail(tx, organizationId, projectId, number));

  const updated = await tx.issue.update({
    where: { id: existing.id },
    data,
    select: issueSelectDetail(organizationId, projectId),
  });

  if (activityRows.length > 0) {
    await tx.issueActivity.createMany({ data: activityRows });
  }

  return toIssueDetail(updated);
}

export async function createFixSubmission(organizationId, projectId, number, actorId, input) {
  return prisma.$transaction(async (tx) => {
    const issue = await readIssueForUpdate(tx, projectId, number);

    // Idempotency is checked after authorization and before transition checks,
    // so an uncertain retry still returns the earlier successful result.
    const existingFix = await tx.fixSubmission.findFirst({
      where: {
        issueId: issue.id,
        submittedById: actorId,
        clientMutationId: input.clientMutationId,
      },
      select: fixSelect(organizationId),
    });

    if (existingFix) {
      const sameInput =
        existingFix.deployment.id === input.deploymentId &&
        (existingFix.note ?? null) === (input.note ?? null);

      if (!sameInput) throw idempotencyKeyReused();

      const detail = await loadIssueDetail(tx, organizationId, projectId, number);
      return { fix: toFix(existingFix), issue: toIssueDetail(detail), created: false };
    }

    if (issue.status === "READY_FOR_VERIFICATION") throw fixAlreadyPending();
    if (issue.status === "VERIFIED" || issue.status === "CLOSED") {
      throw invalidTransition(`Cannot submit a fix while the issue is ${issue.status}`);
    }

    const deployment = await tx.deployment.findFirst({
      where: { id: input.deploymentId, environment: { projectId } },
      select: deploymentSummarySelect,
    });

    if (!deployment) throw notFound("Deployment not found");

    if (issue.environmentId && issue.environmentId !== deployment.environmentId) {
      throw deploymentEnvironmentMismatch();
    }

    const aggregate = await tx.fixSubmission.aggregate({
      where: { issueId: issue.id },
      _max: { attemptNumber: true },
    });
    const attemptNumber = (aggregate._max.attemptNumber ?? 0) + 1;

    const fix = await tx.fixSubmission.create({
      data: {
        issueId: issue.id,
        deploymentId: deployment.id,
        submittedById: actorId,
        note: input.note ?? null,
        clientMutationId: input.clientMutationId,
        attemptNumber,
      },
      select: fixSelect(organizationId),
    });

    await tx.issue.update({
      where: { id: issue.id },
      data: {
        status: "READY_FOR_VERIFICATION",
        // A fix on an unassigned issue anchors the issue to the deployment's
        // environment so later attempts cannot silently switch environments.
        ...(issue.environmentId ? {} : { environmentId: deployment.environmentId }),
      },
    });

    await tx.issueActivity.create({
      data: {
        issueId: issue.id,
        actorId,
        type: "FIX_SUBMITTED",
        newValue: {
          fixId: fix.id,
          attemptNumber,
          deploymentId: deployment.id,
          deploymentLabel: deployment.label,
        },
      },
    });

    const detail = await loadIssueDetail(tx, organizationId, projectId, number);
    return { fix: toFix(fix), issue: toIssueDetail(detail), created: true };
  });
}

const isSameOrNewerDeployment = (candidate, baseline) => {
  const candidateTime = candidate.createdAt.getTime();
  const baselineTime = baseline.createdAt.getTime();

  return (
    candidateTime > baselineTime ||
    (candidateTime === baselineTime && candidate.id >= baseline.id)
  );
};

async function runVerificationTransaction(work) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(work, {
        isolationLevel: "ReadCommitted",
      });
    } catch (error) {
      if (attempt < 2 && error?.code === "P2034") {
        continue;
      }
      throw error;
    }
  }
}

export async function createVerification(organizationId, projectId, number, actorId, input) {
  return runVerificationTransaction(async (tx) => {
    await lockOrganizationMembership(tx, organizationId);
    const membership = await tx.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId: actorId } },
      select: {
        workRoles: true,
        organization: { select: { qaRequiredForTests: true } },
      },
    });
    if (!membership) throw notFound("Organization not found");

    const issue = await readIssueForUpdate(tx, projectId, number);

    const fix = await tx.fixSubmission.findFirst({
      where: { id: input.fixSubmissionId, issueId: issue.id },
      select: {
        id: true,
        attemptNumber: true,
        deploymentId: true,
        submittedById: true,
        withdrawnAt: true,
        deployment: { select: deploymentSummarySelect },
        verification: { select: { id: true } },
      },
    });

    if (!fix) throw notFound("Fix submission not found");

    const existingVerification = await tx.verification.findFirst({
      where: {
        issueId: issue.id,
        verifiedById: actorId,
        clientMutationId: input.clientMutationId,
      },
      select: verificationSelect(organizationId),
    });

    if (existingVerification) {
      const sameFix = existingVerification.fixSubmissionId === input.fixSubmissionId;
      const sameResult = existingVerification.result === input.result;
      const sameNote = (existingVerification.note ?? null) === (input.note ?? null);

      const sameDeployment =
        existingVerification.deployment.id === (input.deploymentId ?? fix.deploymentId);

      const sameEvidence = JSON.stringify(existingVerification.evidence.map(e => e.id).sort()) === JSON.stringify([...(input.evidenceIds ?? [])].sort());
      if (!sameFix || !sameResult || !sameNote || !sameDeployment || !sameEvidence) {
        throw idempotencyKeyReused();
      }

      const detail = await loadIssueDetail(tx, organizationId, projectId, number);
      return {
        verification: toVerification(existingVerification),
        issue: toIssueDetail(detail),
        created: false,
      };
    }

    if (membership.organization.qaRequiredForTests && !membership.workRoles.includes("QA")) {
      throw new AppError(403, "QA_ROLE_REQUIRED", "This workspace only lets QA members record test results");
    }

    if (issue.status !== "READY_FOR_VERIFICATION") throw fixNotCurrent();

    if (fix.withdrawnAt || fix.verification) throw fixNotCurrent();

    if (issue.fixSubmissions[0]?.id !== fix.id) throw fixNotCurrent();

    let selfVerified = false;
    if (fix.submittedById === actorId) {
      const memberCount = await tx.organizationMember.count({
        where: { organizationId },
      });

      if (memberCount !== 1) throw selfVerificationNotAllowed();
      selfVerified = true;
    }

    const deploymentId = input.deploymentId ?? fix.deploymentId;
    const deployment = await tx.deployment.findFirst({
      where: { id: deploymentId, environment: { projectId } },
      select: deploymentSummarySelect,
    });

    if (!deployment) throw notFound("Deployment not found");
    if (deployment.environmentId !== fix.deployment.environmentId) {
      throw deploymentEnvironmentMismatch();
    }
    if (!isSameOrNewerDeployment(deployment, fix.deployment)) {
      throw deploymentNotNewer();
    }

    const verification = await tx.verification.create({
      data: {
        issueId: issue.id,
        fixSubmissionId: fix.id,
        deploymentId: deployment.id,
        verifiedById: actorId,
        result: input.result,
        note: input.note ?? null,
        selfVerified,
        clientMutationId: input.clientMutationId,
      },
      select: verificationSelect(organizationId),
    });

    verification.evidence = await consumeAttachments(tx, input.evidenceIds, {
      organizationId, projectId, uploaderId: actorId, purpose: "VERIFICATION", intendedIssueId: issue.id,
    }, { issueId: issue.id, verificationId: verification.id });
    await tx.issue.update({
      where: { id: issue.id },
      data: { status: input.result === "PASS" ? "VERIFIED" : "IN_PROGRESS" },
    });

    await tx.issueActivity.create({
      data: {
        issueId: issue.id,
        actorId,
        type: input.result === "PASS" ? "VERIFICATION_PASSED" : "VERIFICATION_FAILED",
        oldValue: {
          fixId: fix.id,
          attemptNumber: fix.attemptNumber,
          deploymentId: fix.deployment.id,
          deploymentLabel: fix.deployment.label,
        },
        newValue: {
          verificationId: verification.id,
          fixId: fix.id,
          deploymentId: deployment.id,
          deploymentLabel: deployment.label,
          result: input.result,
          selfVerified,
        },
      },
    });

    const detail = await loadIssueDetail(tx, organizationId, projectId, number);
    return {
      verification: toVerification(verification),
      issue: toIssueDetail(detail),
      created: true,
    };
  });
}

export async function listAttempts(projectId, number) {
  const issue = await prisma.issue.findUnique({
    where: { projectId_number: { projectId, number } },
    select: { id: true, project: { select: { organizationId: true } } },
  });

  if (!issue) {
    throw notFound("Issue not found");
  }

  const { organizationId } = issue.project;
  const fixes = await prisma.fixSubmission.findMany({
    where: { issueId: issue.id },
    orderBy: [{ attemptNumber: "desc" }],
    select: {
      ...fixSelect(organizationId),
      verification: { select: verificationSelect(organizationId) },
    },
  });

  return fixes.map((fix) => ({
    attempt: fix.attemptNumber,
    fix: toFix(fix),
    verification: fix.verification ? toVerification(fix.verification) : null,
  }));
}

export async function deleteIssue(organizationId, projectId, number) {
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembership(tx, organizationId);
    const existing = await readIssueForUpdate(tx, projectId, number);

    if (existing._count.fixSubmissions > 0 || existing._count.verifications > 0) {
      throw new AppError(
        409,
        "ISSUE_HAS_VERIFICATION_HISTORY",
        "Issues with fix or verification history cannot be deleted"
      );
    }

    if (await tx.attachment.count({ where: { OR: [{ issueId: existing.id }, { intendedIssueId: existing.id }] } })) {
      throw new AppError(409, "ISSUE_HAS_ATTACHMENT_HISTORY", "Issues with attachment history cannot be deleted");
    }
    await tx.issue.delete({ where: { id: existing.id } });

    return { deleted: true, number };
  });
}
