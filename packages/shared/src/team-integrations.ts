import { z } from "zod";

/** docs/contracts/team-and-integrations-v1.md. New exports only; existing schemas change with the backend tasks. */

const noNullCharacter = (value: string) => !value.includes("\0");

// Work roles --------------------------------------------------------------------

export const workRoleSchema = z.enum(["DEVELOPER", "QA"]);
export type WorkRole = z.infer<typeof workRoleSchema>;
export const workRoles = workRoleSchema.options;

export const workRoleLabels = {
  DEVELOPER: "Developer",
  QA: "QA",
} as const satisfies Record<WorkRole, string>;

export const updateWorkRolesSchema = z.strictObject({
  workRoles: z.array(workRoleSchema).max(2)
    .refine((list) => new Set(list).size === list.length, "Each role appears once")
    .transform((list) => workRoles.filter((role) => list.includes(role))),
});
export type UpdateWorkRolesInput = z.input<typeof updateWorkRolesSchema>;

// Deploy tokens -----------------------------------------------------------------

export const DEPLOY_TOKEN_PREFIX = "pf_dep_";
export const DEPLOY_TOKENS_PER_ENVIRONMENT = 10;
export const deployTokenSecretSchema = z.string().regex(new RegExp(`^${DEPLOY_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));

export const createDeployTokenSchema = z.strictObject({
  name: z.string().trim().min(1).max(80).refine(noNullCharacter),
  expiresInDays: z.number().int().min(1).max(365).default(365),
});
export type CreateDeployTokenInput = z.input<typeof createDeployTokenSchema>;

export const deployTokenSchema = z.strictObject({
  id: z.uuid(),
  environmentId: z.uuid(),
  name: z.string().min(1).max(80),
  createdBy: z.strictObject({ id: z.uuid(), name: z.string().nullable() }).nullable(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type DeployToken = z.infer<typeof deployTokenSchema>;

export const createDeployTokenResponseSchema = z.strictObject({ token: deployTokenSchema, secret: deployTokenSecretSchema });
export const deployTokenListResponseSchema = z.strictObject({ tokens: z.array(deployTokenSchema) });
export const revokeDeployTokenResponseSchema = z.strictObject({ token: deployTokenSchema });
export type CreateDeployTokenResponse = z.infer<typeof createDeployTokenResponseSchema>;

/** Who recorded a deployment; null when that member or token was removed. */
export const deploymentRecorderSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("MEMBER"), id: z.uuid(), name: z.string().nullable() }),
  z.strictObject({ kind: z.literal("TOKEN"), id: z.uuid(), name: z.string() }),
]).nullable();
export type DeploymentRecorder = z.infer<typeof deploymentRecorderSchema>;

/** The curl line shown after creating a token; it never contains the secret. */
export function deployCurlSnippet(apiOrigin: string): string {
  const api = apiOrigin.replace(/\/+$/, "");
  return [
    `curl -fsS -X POST "${api}/api/v1/deployments" \\`,
    `  -H "Authorization: Bearer $PINFORTH_DEPLOY_TOKEN" -H "Content-Type: application/json" \\`,
    `  -d "{\\"label\\":\\"$VERSION\\",\\"commitSha\\":\\"$COMMIT_SHA\\",\\"url\\":\\"$DEPLOY_URL\\"}"`,
  ].join("\n");
}

// Workspace overview -------------------------------------------------------------

const count = z.int().nonnegative();
export const overviewCountsSchema = z.strictObject({
  open: count,
  highPriorityOpen: count,
  waitingForTest: count,
  awaitingApproval: count,
  assignedToMe: count,
});
export type OverviewCounts = z.infer<typeof overviewCountsSchema>;

export const workspaceOverviewSchema = z.strictObject({
  totals: overviewCountsSchema,
  projects: z.array(overviewCountsSchema.extend({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    latestDeployment: z.strictObject({ label: z.string(), environmentName: z.string(), createdAt: z.iso.datetime() }).nullable(),
  })),
});
export type WorkspaceOverview = z.infer<typeof workspaceOverviewSchema>;

// Reported-on deployment -----------------------------------------------------------

export const reportedOnSchema = z.strictObject({ id: z.uuid(), environmentId: z.uuid(), label: z.string(), createdAt: z.iso.datetime() }).nullable();
export type ReportedOn = z.infer<typeof reportedOnSchema>;
