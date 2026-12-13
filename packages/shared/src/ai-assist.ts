import { z } from "zod";
import {
  ACCEPTANCE_CRITERIA_MAX, REPRO_STEPS_MAX, acceptanceCriteriaSchema, issueCloseReasonSchema,
  issueNumberSchema, issueStatusSchema, issueTypeSchema,
  reproStepsSchema, type IssueCloseReason, type IssueStatus,
} from "./issues.js";

export { ACCEPTANCE_CRITERIA_MAX, REPRO_STEPS_MAX, acceptanceCriteriaSchema, reproStepsSchema } from "./issues.js";

const noNullCharacter = (value: string) => !value.includes("\0");
const clientMutationId = z.string().trim().min(1).max(128).refine(noNullCharacter);

export const aiSuggestionKindSchema = z.enum(["WRITE_UP", "DUPLICATES"]);
export const aiSuggestionStatusSchema = z.enum(["RUNNING", "READY", "FAILED", "APPLIED", "DISMISSED"]);
export const aiSuggestionErrorCodeSchema = z.enum(["TIMEOUT", "REFUSED", "INVALID_OUTPUT", "API_ERROR", "RATE_LIMITED"]);
export const aiProviderSchema = z.enum(["groq", "anthropic"]);
export type AiProvider = z.infer<typeof aiProviderSchema>;
export const aiConfidenceSchema = z.enum(["HIGH", "MEDIUM", "LOW"]);
export const duplicateVerdictSchema = z.enum(["SAME_PROBLEM", "RELATED", "DIFFERENT"]);
export type AiSuggestionKind = z.infer<typeof aiSuggestionKindSchema>;
export type AiSuggestionStatus = z.infer<typeof aiSuggestionStatusSchema>;
export type AiSuggestionErrorCode = z.infer<typeof aiSuggestionErrorCodeSchema>;
export type DuplicateVerdict = z.infer<typeof duplicateVerdictSchema>;

// Model output schemas: passed to structured outputs, so keep them free of transforms.
export const writeUpOutputSchema = z.strictObject({
  title: z.string().min(1).max(120),
  type: issueTypeSchema,
  reproSteps: z.array(z.string().min(1).max(300)).max(REPRO_STEPS_MAX),
  acceptanceCriteria: z.array(z.string().min(1).max(300)).max(ACCEPTANCE_CRITERIA_MAX),
  clarifyingQuestions: z.array(z.string().min(1).max(300)).max(5),
  confidence: aiConfidenceSchema,
});
export type WriteUpOutput = z.infer<typeof writeUpOutputSchema>;

export const duplicatesOutputSchema = z.strictObject({
  matches: z.array(z.strictObject({
    number: z.number().int().positive(),
    verdict: duplicateVerdictSchema,
    reason: z.string().min(1).max(300),
  })).max(15),
});
export type DuplicatesOutput = z.infer<typeof duplicatesOutputSchema>;

export const aiRequestSchema = z.strictObject({ clientMutationId });
export type AiRequestInput = z.input<typeof aiRequestSchema>;

export const applyWriteUpSchema = z.strictObject({
  fields: z.strictObject({
    title: z.string().trim().min(1).max(255).refine(noNullCharacter).optional(),
    type: issueTypeSchema.optional(),
    reproSteps: reproStepsSchema.optional(),
    acceptanceCriteria: acceptanceCriteriaSchema.optional(),
  }).refine((fields) => Object.keys(fields).length > 0, "Choose at least one field to apply"),
});
export type ApplyWriteUpInput = z.input<typeof applyWriteUpSchema>;
export type ApplicableWriteUpField = keyof ApplyWriteUpInput["fields"];

export const listAiSuggestionsQuerySchema = z.strictObject({ kind: aiSuggestionKindSchema.optional() });
export const updateAiSettingsSchema = z.strictObject({ enabled: z.boolean() });
export type UpdateAiSettingsInput = z.input<typeof updateAiSettingsSchema>;

export interface AiSettingsResponse {
  enabled: boolean;
  /** Whether the server permits generation and the selected provider is configured. */
  available: boolean;
  monthlyLimit: number;
  usedThisMonth: number;
  resetsAt: string;
}

interface AiSuggestionBase {
  id: string;
  issueId: string;
  status: AiSuggestionStatus;
  requestedBy: { id: string; name: string | null } | null;
  provider: AiProvider;
  model: string | null;
  errorCode: AiSuggestionErrorCode | null;
  appliedFields: ApplicableWriteUpField[];
  createdAt: string;
  completedAt: string | null;
  decidedAt: string | null;
}

export interface WriteUpSuggestion extends AiSuggestionBase {
  kind: "WRITE_UP";
  output: WriteUpOutput | null;
}

export interface DuplicatesSuggestion extends AiSuggestionBase {
  kind: "DUPLICATES";
  output: DuplicatesOutput | null;
}

export type AiSuggestion = WriteUpSuggestion | DuplicatesSuggestion;

export interface AiSuggestionResponse {
  suggestion: AiSuggestion;
}

export interface AiDuplicatesResponse {
  suggestion: DuplicatesSuggestion | null;
  /** Set when no model call was made. */
  reason?: "NO_CANDIDATES";
}

export interface AiSuggestionListResponse {
  suggestions: AiSuggestion[];
}

export interface SimilarIssue {
  number: number;
  title: string;
  status: IssueStatus;
  closeReason: IssueCloseReason | null;
  score: number;
}

export interface SimilarIssuesResponse {
  issues: SimilarIssue[];
}

export const similarIssuesResponseSchema = z.strictObject({
  issues: z.array(z.strictObject({
    number: issueNumberSchema,
    title: z.string(),
    status: issueStatusSchema,
    closeReason: issueCloseReasonSchema.nullable(),
    score: z.number().min(0).max(1),
  })).max(10),
}) satisfies z.ZodType<SimilarIssuesResponse>;

export const aiSettingsResponseSchema = z.strictObject({
  enabled: z.boolean(),
  available: z.boolean(),
  monthlyLimit: z.int().nonnegative(),
  usedThisMonth: z.int().nonnegative(),
  resetsAt: z.iso.datetime(),
}) satisfies z.ZodType<AiSettingsResponse>;

const aiSuggestionBaseSchema = z.strictObject({
  id: z.uuid(),
  issueId: z.uuid(),
  status: aiSuggestionStatusSchema,
  requestedBy: z.strictObject({ id: z.uuid(), name: z.string().nullable() }).nullable(),
  provider: aiProviderSchema,
  model: z.string().nullable(),
  errorCode: aiSuggestionErrorCodeSchema.nullable(),
  appliedFields: z.array(z.enum(["title", "type", "reproSteps", "acceptanceCriteria"])),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  decidedAt: z.iso.datetime().nullable(),
});

const writeUpSuggestionSchema = aiSuggestionBaseSchema.extend({
  kind: z.literal("WRITE_UP"),
  output: writeUpOutputSchema.nullable(),
}) satisfies z.ZodType<WriteUpSuggestion>;
const duplicatesSuggestionSchema = aiSuggestionBaseSchema.extend({
  kind: z.literal("DUPLICATES"),
  output: duplicatesOutputSchema.nullable(),
}) satisfies z.ZodType<DuplicatesSuggestion>;

export const aiSuggestionSchema = z.discriminatedUnion("kind", [
  writeUpSuggestionSchema,
  duplicatesSuggestionSchema,
]) satisfies z.ZodType<AiSuggestion>;

export const aiSuggestionResponseSchema = z.strictObject({
  suggestion: aiSuggestionSchema,
}) satisfies z.ZodType<AiSuggestionResponse>;

export const aiSuggestionListResponseSchema = z.strictObject({
  suggestions: z.array(aiSuggestionSchema),
}) satisfies z.ZodType<AiSuggestionListResponse>;

export const aiDuplicatesResponseSchema = z.strictObject({
  suggestion: duplicatesSuggestionSchema.nullable(),
  reason: z.literal("NO_CANDIDATES").optional(),
}) satisfies z.ZodType<AiDuplicatesResponse>;
