import {
  approvalLinkEmailOptionsSchema,
  clientProgressFor,
  clientReplyResponseSchema,
  clientReportResponseSchema,
  clientReportsResponseSchema,
  notificationSettingsResponseSchema,
} from "@pinforth/shared";
import { expect, it } from "vitest";

const createdAt = "2026-12-09T09:30:00.000Z";
const report = {
  number: 15,
  title: "Mobile checkout",
  pageUrl: null,
  progress: clientProgressFor("CLOSED", "DUPLICATE"),
  createdAt,
  publicCommentCount: 1,
  lastTeamReplyAt: null,
};
const pagination = { limit: 20, nextCursor: null, hasMore: false };
const counts = {
  RECEIVED: 0,
  IN_PROGRESS: 0,
  FIX_BEING_CHECKED: 0,
  FIXED_AND_CHECKED: 0,
  NOT_CHANGING: 1,
  CLOSED: 0,
};
const comment = {
  id: "5c5a1d6e-2b3f-4a44-9d61-2b0c7f8e9a12",
  author: { kind: "YOU", name: null },
  body: "It also happens on iPad.",
  createdAt,
  editedAt: null,
};

it("validates report lists and requires every progress count", () => {
  const list = { reports: [report], counts, pagination };
  expect(clientReportsResponseSchema.parse(list)).toEqual(list);
  expect(clientReportsResponseSchema.safeParse({ ...list, counts: { RECEIVED: 0 } }).success)
    .toBe(false);
});

it("validates report detail and rejects internal fields on guest-facing responses", () => {
  const teamComment = { ...comment, author: { kind: "TEAM", name: "Priya" } };
  const detail = { report, comments: [teamComment, comment], pagination };
  expect(clientReportResponseSchema.parse(detail)).toEqual(detail);
  expect(clientReportResponseSchema.safeParse({
    ...detail, report: { ...report, description: "Internal detail" },
  }).success).toBe(false);
  expect(clientReportResponseSchema.safeParse({
    ...detail, comments: [{ ...teamComment, author: { ...teamComment.author, email: "team@example.com" } }],
  }).success).toBe(false);
  expect(clientReplyResponseSchema.parse({ comment })).toEqual({ comment });
  expect(clientReplyResponseSchema.safeParse({ comment: teamComment }).success).toBe(false);
});

it("requires complete notification settings and defaults approval-link email to off", () => {
  const settings = { APPROVAL_DECIDED: true, GUEST_FEEDBACK: false, GUEST_REPLY: true };
  expect(notificationSettingsResponseSchema.parse({ settings })).toEqual({ settings });
  expect(notificationSettingsResponseSchema.safeParse({ settings: { GUEST_REPLY: false } }).success)
    .toBe(false);
  expect(approvalLinkEmailOptionsSchema.parse(undefined)).toEqual({ emailLink: false });
  expect(approvalLinkEmailOptionsSchema.parse({})).toEqual({ emailLink: false });
  expect(approvalLinkEmailOptionsSchema.parse({ emailLink: true })).toEqual({ emailLink: true });
  expect(approvalLinkEmailOptionsSchema.safeParse({ emailLink: "true" }).success).toBe(false);
});
