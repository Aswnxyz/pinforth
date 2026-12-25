import { z } from "zod";

/**
 * docs/contracts/client-experience-v1.md. New exports only; existing schemas change with the backend tasks.
 * Sections are marked 12a (before the pilot) or 12b-A/B/C (built only if the pilot asks for them).
 */

const noNullCharacter = (value: string) => !value.includes("\0");
const text = (max: number) => z.string().trim().max(max).refine(noNullCharacter, "Invalid character");
const datetime = z.iso.datetime();

// Tokens (12a) ------------------------------------------------------------------

export const REVIEWER_LINK_PREFIX = "pf_rl_";
export const REVIEWER_HANDOFF_PREFIX = "pf_rh_";
export const REVIEWER_SESSION_PREFIX = "pf_rs_";
export const REVIEWER_SESSION_DAYS = 30;
export const REVIEWER_SESSION_MAX_DAYS = 90;

const reviewerLinkTokenSchema = z.string().trim().regex(new RegExp(`^${REVIEWER_LINK_PREFIX}[A-Za-z0-9_-]{32}$`), "Invalid link");
const reviewerEmailSchema = z.string().trim().toLowerCase().email("Invalid email address").max(320);

// Team: reviewers (12a) ---------------------------------------------------------

export const reviewerStatusSchema = z.enum(["INVITED", "ACTIVE", "REMOVED"]);
export type ReviewerStatus = z.infer<typeof reviewerStatusSchema>;

export const createReviewerSchema = z.strictObject({
  email: reviewerEmailSchema,
  name: text(160).pipe(z.string().min(1)).nullable().optional(),
  /** Each one without an ACTIVE round gets a "Client review" round. */
  openEnvironmentIds: z.array(z.uuid()).max(10)
    .refine((ids) => new Set(ids).size === ids.length, "Each environment appears once").optional(),
});
export type CreateReviewerInput = z.input<typeof createReviewerSchema>;

export const reviewerSummarySchema = z.strictObject({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  status: reviewerStatusSchema,
  invitedAt: datetime,
  lastSeenAt: datetime.nullable(),
  activeDevices: z.number().int().min(0),
  /** Always true until 12b-C. */
  emailUpdates: z.boolean(),
});
export type ReviewerSummary = z.infer<typeof reviewerSummarySchema>;

export const reviewerListSchema = z.strictObject({ reviewers: z.array(reviewerSummarySchema) });
export type ReviewerList = z.infer<typeof reviewerListSchema>;

export const reviewerInviteEmailStatusSchema = z.enum(["SENT", "FAILED", "RATE_LIMITED"]);
export type ReviewerInviteEmailStatus = z.infer<typeof reviewerInviteEmailStatusSchema>;

export const openedReviewRoundSchema = z.strictObject({ id: z.uuid(), environmentId: z.uuid(), name: z.string() });
export type OpenedReviewRound = z.infer<typeof openedReviewRoundSchema>;

export const reviewerInviteResultSchema = z.strictObject({
  reviewer: reviewerSummarySchema,
  /** Returned once; the server keeps only a hash. */
  inviteUrl: z.url(),
  emailStatus: reviewerInviteEmailStatusSchema,
  openedRounds: z.array(openedReviewRoundSchema),
});
export type ReviewerInviteResult = z.infer<typeof reviewerInviteResultSchema>;

// Client sign-in (12a; target and unsubscribe are 12b-C) ------------------------

export const reviewerOpenSchema = z.strictObject({ token: reviewerLinkTokenSchema });
export type ReviewerOpenInput = z.infer<typeof reviewerOpenSchema>;

const reviewEnvironmentSchema = z.strictObject({ id: z.uuid(), name: z.string(), url: z.url() });

export const reviewerLandingSchema = z.strictObject({
  reviewer: z.strictObject({ name: z.string().nullable() }),
  project: z.strictObject({ name: z.string() }),
  /** Environments with an ACTIVE review round. */
  environments: z.array(reviewEnvironmentSchema),
  /** Set for a 12b-C email link about one report; null in 12a. */
  target: z.strictObject({ environmentId: z.uuid(), path: z.string().startsWith("/").max(2048) }).nullable(),
});
export type ReviewerLanding = z.infer<typeof reviewerLandingSchema>;

export const reviewerHandoffSchema = z.strictObject({
  token: reviewerLinkTokenSchema,
  environmentId: z.uuid(),
  path: z.string().trim().startsWith("/").max(2048).refine((value) => !value.startsWith("//"), "Invalid path").optional(),
});
export type ReviewerHandoffInput = z.infer<typeof reviewerHandoffSchema>;

export const reviewerHandoffResultSchema = z.strictObject({ siteUrl: z.url(), expiresAt: datetime });
export type ReviewerHandoffResult = z.infer<typeof reviewerHandoffResultSchema>;

export const reviewerLinkRequestSchema = z.strictObject({ email: reviewerEmailSchema });
export type ReviewerLinkRequestInput = z.infer<typeof reviewerLinkRequestSchema>;

export const reviewerUnsubscribeSchema = z.strictObject({ token: z.string().trim().min(1).max(512) });
export type ReviewerUnsubscribeInput = z.infer<typeof reviewerUnsubscribeSchema>;

// Widget: install check (12a) ---------------------------------------------------

export const WIDGET_SEEN_INTERVAL_HOURS = 6;

export const widgetSeenSchema = z.strictObject({
  version: z.string().trim().regex(/^[0-9A-Za-z.+-]{1,20}$/).optional(),
});
export type WidgetSeenInput = z.infer<typeof widgetSeenSchema>;

/** Per environment in project reads; null until the widget has been seen. */
export const environmentWidgetStatusSchema = z.strictObject({
  lastSeenAt: datetime,
  version: z.string().nullable(),
}).nullable();
export type EnvironmentWidgetStatus = z.infer<typeof environmentWidgetStatusSchema>;

// Widget: timing (12a), pin (12b-A) and logs (12b-B) ----------------------------

/** Milliseconds from tapping Feedback to sending; team-only. */
export const widgetComposeMsSchema = z.number().int().min(0).max(3_600_000);

export const WIDGET_LOG_LIMIT = 20;

export const widgetPinSchema = z.strictObject({
  x: z.number().finite().min(0).max(100_000),
  y: z.number().finite().min(0).max(100_000),
});
export type WidgetPin = z.infer<typeof widgetPinSchema>;

/** Origin and path only: a query string or fragment is rejected, not stripped. */
const logUrlSchema = z.url().max(500).refine((value) => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password;
}, "Only the origin and path are allowed");

export const widgetLogKindSchema = z.enum(["error", "rejection", "console", "request"]);
export type WidgetLogKind = z.infer<typeof widgetLogKindSchema>;

export const widgetLogEntrySchema = z.strictObject({
  kind: widgetLogKindSchema,
  message: text(300),
  source: text(300).optional(),
  at: datetime,
  request: z.strictObject({
    method: z.string().trim().regex(/^[A-Z]{3,10}$/),
    url: logUrlSchema,
    /** 0 for a network error. */
    status: z.number().int().min(0).max(599),
    durationMs: z.number().int().min(0).max(600_000),
  }).optional(),
}).refine((entry) => (entry.kind === "request") === (entry.request !== undefined), "Only request entries carry a request");
export type WidgetLogEntry = z.infer<typeof widgetLogEntrySchema>;

export const widgetLogsSchema = z.array(widgetLogEntrySchema).max(WIDGET_LOG_LIMIT);

// Widget: fix confirmation and preferences (12b-C) ------------------------------

export const clientFixResultSchema = z.enum(["WORKS", "STILL_BROKEN"]);
export type ClientFixResult = z.infer<typeof clientFixResultSchema>;

export const createClientFixResponseSchema = z.strictObject({
  result: clientFixResultSchema,
  note: text(2000).optional().transform((value) => value || null),
  clientMutationId: z.string().trim().min(1).max(128),
});
export type CreateClientFixResponseInput = z.input<typeof createClientFixResponseSchema>;

export const clientFixCheckSchema = z.strictObject({
  asked: z.boolean(),
  response: clientFixResultSchema.nullable(),
});
export type ClientFixCheck = z.infer<typeof clientFixCheckSchema>;

export const widgetPreferencesSchema = z.strictObject({ emailUpdates: z.boolean() });
export type WidgetPreferences = z.infer<typeof widgetPreferencesSchema>;
