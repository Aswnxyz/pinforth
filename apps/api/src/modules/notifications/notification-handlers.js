import { onBehalfMethodLabels } from "@pinforth/shared";
import { env } from "../../config/env.js";
import { formatEmailDate } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";

export const withoutCapabilities = (text) =>
  text.replace(/pf_(?:ap|gr|ws|hc|dep)_[\w-]+/gi, "[redacted]");
export const emailExcerpt = (text, limit) => [...withoutCapabilities(text)].slice(0, limit).join("");
export const emailSubject = (text) => withoutCapabilities(text).replace(/[\r\n\t]+/g, " ");
const teamText = (text) => withoutCapabilities(text).replace(/(?:https?:\/\/|www\.)[^\s<>"']+/gi, "[link omitted]");
const teamExcerpt = (text, limit) => emailExcerpt(teamText(text), limit);
const teamSubject = (text) => emailSubject(teamText(text));

const projectSelect = { name: true, slug: true, organization: { select: { slug: true } } };
const issueSelect = { number: true, title: true, project: { select: projectSelect } };
const projectPath = (project) =>
  `/w/${encodeURIComponent(project.organization.slug)}/projects/${encodeURIComponent(project.slug)}`;
const dashboardLink = (path) => new URL(path, env.APP_URL).href;
const reviewer = (row) => row.guestName || row.guestEmail || "A reviewer";

// Batch reads are scoped by organization before projecting any subject fields.
async function loadByOrganization(rows, findSubjects, matches = () => true) {
  const loaded = await Promise.all([...Map.groupBy(rows, row => row.organizationId)].map(
    async ([organizationId, group]) => {
      const subjects = await findSubjects({ in: group.map(row => row.subjectId) }, organizationId);
      const byId = new Map(subjects.map(subject => [subject.id, subject]));
      return group.flatMap(row => {
        const subject = byId.get(row.subjectId);
        return subject && matches(row, subject) ? [[row.id, subject]] : [];
      });
    },
  ));
  return new Map(loaded.flat());
}

export const notificationHandlers = {
  APPROVAL_DECIDED: {
    loadSubjects: rows => loadByOrganization(rows, (id, organizationId) => prisma.approvalDecision.findMany({
      where: { id, approvalRequest: { project: { organizationId } } },
      select: {
        id: true, decision: true, confirmedName: true, note: true, createdAt: true, requestStatusAfterDecision: true,
        source: true, method: true, recordedBy: { select: { name: true } },
        approvalRequest: {
          select: {
            id: true, deployment: { select: { label: true } }, project: { select: projectSelect },
            _count: { select: { approvers: true } },
          },
        },
      },
    })),
    render({ entries: [{ subject }] }) {
      const { id, deployment, project, _count } = subject.approvalRequest;
      const decision = subject.decision === "APPROVED" ? "approved" : "changes requested";
      const requestOutcome = _count.approvers > 1 ? {
        OPEN: "The request is awaiting other approvers.",
        APPROVED: `All approvers approved ${deployment.label}.`,
        CHANGES_REQUESTED: `${subject.confirmedName} requested changes. The request is closed.`,
      }[subject.requestStatusAfterDecision] : null;
      const onBehalf = subject.source === "TEAM_ON_BEHALF";
      return {
        subject: teamSubject(`${project.name}: ${deployment.label} ${decision}${onBehalf ? " (recorded on behalf)" : ""}`),
        paragraphs: [
          onBehalf
            ? teamText(`Decision for ${deployment.label}: ${decision}. Recorded by ${subject.recordedBy?.name ?? "A team member"} on behalf of ${subject.confirmedName} (${onBehalfMethodLabels[subject.method]}) on ${formatEmailDate(subject.createdAt)}.`)
            : teamText(`${subject.confirmedName} marked ${deployment.label} as "${decision}" on ${formatEmailDate(subject.createdAt)}.`),
          ...(requestOutcome ? [teamText(requestOutcome)] : []),
          ...(subject.note ? [teamExcerpt(subject.note, 500)] : []),
        ],
        action: { label: "View release decision", url: dashboardLink(`${projectPath(project)}/release/requests/${id}`) },
      };
    },
  },
  GUEST_FEEDBACK: {
    loadSubjects: rows => loadByOrganization(rows, (id, organizationId) => prisma.issue.findMany({
      where: { id, source: "WIDGET", project: { organizationId } },
      select: {
        ...issueSelect, id: true, guestLinkId: true, guestName: true, guestEmail: true, reviewRoundId: true,
        reviewRound: { select: { name: true, projectId: true } }, projectId: true,
      },
    }), (row, subject) => subject.reviewRoundId === row.batchKey && subject.reviewRound?.projectId === subject.projectId),
    render({ entries }) {
      const { project, reviewRound } = entries[0].subject;
      const path = `${projectPath(project)}/issues`;
      const reviewers = new Set(entries.map(({ subject }) =>
        subject.guestLinkId ?? JSON.stringify([subject.guestName, subject.guestEmail])));
      const from = reviewers.size === 1 ? reviewer(entries[0].subject) : "multiple reviewers";
      const count = entries.length;
      const remaining = count - 20;
      return {
        subject: teamSubject(`${project.name}: ${count} new ${count === 1 ? "report" : "reports"} from ${from}`),
        paragraphs: [teamText(reviewRound.name),
          ...(remaining > 0 ? [`${remaining} more ${remaining === 1 ? "report" : "reports"} in the issue list.`] : [])],
        links: entries.slice(0, 20).map(({ subject }) => ({
          label: `#${subject.number} ${teamText(subject.title)}${reviewers.size > 1 ? ` (from ${teamText(reviewer(subject))})` : ""}`,
          url: dashboardLink(`${path}/${subject.number}`),
        })),
        action: { label: "View issues", url: dashboardLink(path) },
      };
    },
  },
  GUEST_REPLY: {
    loadSubjects: rows => loadByOrganization(rows, (id, organizationId) => prisma.issueComment.findMany({
      where: { id, authorKind: "GUEST", visibility: "PUBLIC", deletedAt: null, issue: { project: { organizationId } } },
      select: { id: true, body: true, guestName: true, guestEmail: true, issue: { select: issueSelect } },
    })),
    render({ entries: [{ subject }] }) {
      const { number, title, project } = subject.issue;
      return {
        subject: teamSubject(`${project.name}: #${number} ${teamExcerpt(title, 80)} — reply from ${reviewer(subject)}`),
        paragraphs: [teamExcerpt(subject.body, 1000)],
        action: { label: "View reply", url: dashboardLink(`${projectPath(project)}/issues/${number}`) },
      };
    },
  },
};
