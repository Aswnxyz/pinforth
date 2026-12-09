import { z } from "zod";
import { COMMENT_BODY_MAX_LENGTH } from "./comments.js";
import type { IssueCloseReason, IssueStatus } from "./issues.js";

export const clientProgressStateSchema = z.enum([
  "RECEIVED", "IN_PROGRESS", "FIX_BEING_CHECKED", "FIXED_AND_CHECKED", "NOT_CHANGING", "CLOSED",
]);
export type ClientProgressState = z.infer<typeof clientProgressStateSchema>;
export const clientProgressStates = clientProgressStateSchema.options;

export type ClientProgressReason = Extract<IssueCloseReason, "WONT_FIX" | "DUPLICATE" | "NOT_A_BUG">;

export interface ClientProgress {
  state: ClientProgressState;
  /** Set only for NOT_CHANGING. */
  reason: ClientProgressReason | null;
}

export const clientProgressLabels = {
  RECEIVED: "Received",
  IN_PROGRESS: "Being worked on",
  FIX_BEING_CHECKED: "Fixed, being checked",
  FIXED_AND_CHECKED: "Fixed and checked",
  NOT_CHANGING: "Not changing",
  CLOSED: "Closed",
} as const satisfies Record<ClientProgressState, string>;

export const clientProgressReasonLabels = {
  WONT_FIX: "The team decided not to change this",
  DUPLICATE: "Already reported",
  NOT_A_BUG: "Working as intended",
} as const satisfies Record<ClientProgressReason, string>;

// Single source for the API and its tests; see client-progress-v1 section 4.
export function clientProgressFor(status: IssueStatus, closeReason: IssueCloseReason | null): ClientProgress {
  switch (status) {
    case "NEW": return { state: "RECEIVED", reason: null };
    case "IN_PROGRESS": return { state: "IN_PROGRESS", reason: null };
    case "READY_FOR_VERIFICATION": return { state: "FIX_BEING_CHECKED", reason: null };
    case "VERIFIED": return { state: "FIXED_AND_CHECKED", reason: null };
    case "CLOSED":
      if (closeReason === "RESOLVED") return { state: "FIXED_AND_CHECKED", reason: null };
      if (closeReason === "WONT_FIX" || closeReason === "DUPLICATE" || closeReason === "NOT_A_BUG") {
        return { state: "NOT_CHANGING", reason: closeReason };
      }
      return { state: "CLOSED", reason: null };
  }
}

const noNullCharacter = (value: string) => !value.includes("\0");
const pageLimit = (max: number, fallback: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(max))
    .optional().transform((value) => value ?? fallback);
const cursor = z.string().min(1).max(128).optional();

export const clientReportsQuerySchema = z.strictObject({ limit: pageLimit(50, 20), cursor });
export const clientReportQuerySchema = z.strictObject({ limit: pageLimit(100, 50), cursor });

export const createClientReplySchema = z.strictObject({
  body: z.string().trim().min(1, "Reply is required")
    .max(COMMENT_BODY_MAX_LENGTH, "Reply must be at most 10,000 characters").refine(noNullCharacter),
  clientMutationId: z.string().trim().min(1).max(128).refine(noNullCharacter),
});

export type ClientReportsQuery = z.input<typeof clientReportsQuerySchema>;
export type ClientReportQuery = z.input<typeof clientReportQuerySchema>;
export type CreateClientReplyInput = z.input<typeof createClientReplySchema>;

export interface ClientReportSummary {
  number: number;
  title: string;
  pageUrl: string | null;
  progress: ClientProgress;
  createdAt: string;
  publicCommentCount: number;
  lastTeamReplyAt: string | null;
}

export interface ClientReportComment {
  id: string;
  author: { kind: "TEAM" | "YOU"; name: string | null };
  body: string;
  createdAt: string;
  editedAt: string | null;
}

export interface ClientPagination {
  limit: number;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ClientReportsResponse {
  reports: ClientReportSummary[];
  counts: Record<ClientProgressState, number>;
  pagination: ClientPagination;
}

export interface ClientReportResponse {
  report: ClientReportSummary;
  comments: ClientReportComment[];
  pagination: ClientPagination;
}

export interface ClientReplyResponse {
  comment: ClientReportComment;
}

const clientProgressSchema = z.strictObject({
  state: clientProgressStateSchema,
  reason: z.enum(["WONT_FIX", "DUPLICATE", "NOT_A_BUG"]).nullable(),
}).refine(
  ({ state, reason }) => (state === "NOT_CHANGING") === (reason !== null),
  "A reason is required only for NOT_CHANGING",
);

const clientReportSummarySchema = z.strictObject({
  number: z.int().positive(),
  title: z.string(),
  pageUrl: z.string().nullable(),
  progress: clientProgressSchema,
  createdAt: z.iso.datetime(),
  publicCommentCount: z.int().nonnegative(),
  lastTeamReplyAt: z.iso.datetime().nullable(),
});

const clientReportCommentSchema = z.strictObject({
  id: z.uuid(),
  author: z.strictObject({ kind: z.enum(["TEAM", "YOU"]), name: z.string().nullable() }),
  body: z.string(),
  createdAt: z.iso.datetime(),
  editedAt: z.iso.datetime().nullable(),
});

const clientPaginationSchema = z.strictObject({
  limit: z.int().min(1).max(100),
  nextCursor: cursor.unwrap().nullable(),
  hasMore: z.boolean(),
});

export const clientReportsResponseSchema = z.strictObject({
  reports: z.array(clientReportSummarySchema),
  counts: z.record(clientProgressStateSchema, z.int().nonnegative()),
  pagination: clientPaginationSchema.extend({ limit: z.int().min(1).max(50) }),
}) satisfies z.ZodType<ClientReportsResponse>;

export const clientReportResponseSchema = z.strictObject({
  report: clientReportSummarySchema,
  comments: z.array(clientReportCommentSchema),
  pagination: clientPaginationSchema,
}) satisfies z.ZodType<ClientReportResponse>;

export const clientReplyResponseSchema = z.strictObject({
  comment: clientReportCommentSchema.extend({
    author: clientReportCommentSchema.shape.author.extend({ kind: z.literal("YOU") }),
  }),
}) satisfies z.ZodType<ClientReplyResponse>;
