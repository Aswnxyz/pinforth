import { z } from "zod";
import { issueTypeSchema, type IssueCloseReason, type IssueStatus } from "./issues.js";

const noNullCharacter = (value: string) => !value.includes("\0");
const clientMutationId = z.string().trim().min(1).max(128).refine(noNullCharacter);
const line = z.string().trim().min(1).max(300).refine(noNullCharacter);

export const REPRO_STEPS_MAX = 10;
export const ACCEPTANCE_CRITERIA_MAX = 8;
export const reproStepsSchema = z.array(line).max(REPRO_STEPS_MAX);
export const acceptanceCriteriaSchema = z.array(line).max(ACCEPTANCE_CRITERIA_MAX);

export const aiSuggestionKindSchema = z.enum(["WRITE_UP", "DUPLICATES"]);
export const aiSuggestionStatusSchema = z.enum(["RUNNING", "READY", "FAILED", "APPLIED", "DISMISSED"]);
export const aiSuggestionErrorCodeSchema = z.enum(["TIMEOUT", "REFUSED", "INVALID_OUTPUT", "API_ERROR"]);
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
  /** False when the server has no model credential. */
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
