import {
  createFixSubmissionSchema,
  createIssueSchema,
  createVerificationSchema,
  issueNumberSchema,
  issuePrioritySchema,
  issueStatusSchema,
  issueTypeSchema,
  updateIssueSchema,
} from "@pinforth/shared";
import { z } from "zod";
import { notFound } from "../../lib/errors.js";

export {
  createFixSubmissionSchema,
  createIssueSchema,
  createVerificationSchema,
  updateIssueSchema,
};

const enumListSchema = (schema, label) => z.string().trim().min(1).transform((value, ctx) => {
  const values = value.split(",").map((part) => part.trim());
  const seen = new Set();
  for (const part of values) {
    if (!part || seen.has(part) || !schema.safeParse(part).success) {
      ctx.addIssue({ code: "custom", message: `Invalid ${label} filter` });
      return z.NEVER;
    }
    seen.add(part);
  }
  return values;
});

export const listIssuesQuerySchema = z
  .object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: enumListSchema(issueStatusSchema, "status").optional(),
    type: issueTypeSchema.optional(),
    priority: enumListSchema(issuePrioritySchema, "priority").optional(),
    assigneeId: z.union([z.string().uuid(), z.literal("me"), z.literal("unassigned")]).optional(),
    environmentId: z.string().uuid().optional(),
    search: z.string().trim().min(1).max(255).optional(),
  })
  .strict();

export const issueNumberParam = z.coerce.number().pipe(issueNumberSchema);

export function parseIssueNumber(value) {
  const parsed = issueNumberParam.safeParse(value);
  if (!parsed.success) throw notFound("Issue not found");
  return parsed.data;
}
