import { z } from "zod";

const noNullCharacter = (value: string) => !value.includes("\0");

export const AGENT_TOKEN_PREFIX = "pf_mcp_";
export const AGENT_TOKENS_PER_PROJECT = 20;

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

export function agentSetupCommand(apiOrigin: string, secret: string): string {
  return `claude mcp add --transport http pinforth ${apiOrigin.replace(/\/+$/, "")}/mcp --header "Authorization: Bearer ${secret}"`;
}
