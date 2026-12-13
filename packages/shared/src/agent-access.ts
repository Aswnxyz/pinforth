import { z } from "zod";

const noNullCharacter = (value: string) => !value.includes("\0");

export const AGENT_TOKEN_PREFIX = "pf_mcp_";
export const AGENT_TOKENS_PER_PROJECT = 20;
export const agentTokenSecretSchema = z.string().regex(new RegExp(`^${AGENT_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));

export const createAgentTokenSchema = z.strictObject({
  name: z.string().trim().min(1).max(80).refine(noNullCharacter),
  expiresInDays: z.number().int().min(1).max(365).default(90),
  canAddNotes: z.boolean().default(true),
});
export type CreateAgentTokenInput = z.input<typeof createAgentTokenSchema>;

export interface AgentToken {
  id: string;
  name: string;
  canAddNotes: boolean;
  createdBy: { id: string; name: string | null } | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreateAgentTokenResponse {
  token: AgentToken;
  /** Shown once; only its hash is stored. */
  secret: string;
}

export interface AgentTokenListResponse {
  tokens: AgentToken[];
}

export interface RevokeAgentTokenResponse {
  token: AgentToken;
}

export const agentTokenSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(80),
  canAddNotes: z.boolean(),
  createdBy: z.strictObject({ id: z.uuid(), name: z.string().nullable() }).nullable(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
}) satisfies z.ZodType<AgentToken>;

export const createAgentTokenResponseSchema = z.strictObject({
  token: agentTokenSchema,
  secret: agentTokenSecretSchema,
}) satisfies z.ZodType<CreateAgentTokenResponse>;

export const agentTokenListResponseSchema = z.strictObject({
  tokens: z.array(agentTokenSchema),
}) satisfies z.ZodType<AgentTokenListResponse>;

export const revokeAgentTokenResponseSchema = z.strictObject({
  token: agentTokenSchema,
}) satisfies z.ZodType<RevokeAgentTokenResponse>;

export function agentSetupCommand(apiOrigin: string, secret: string): string {
  return `claude mcp add --transport http pinforth ${apiOrigin.replace(/\/+$/, "")}/mcp --header "Authorization: Bearer ${secret}"`;
}
