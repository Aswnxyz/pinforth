import {
  agentTokenListResponseSchema,
  createAgentTokenResponseSchema,
  revokeAgentTokenResponseSchema,
  type AgentToken,
  type CreateAgentTokenInput,
  type CreateAgentTokenResponse,
} from "@pinforth/shared";
import type { z } from "zod";
import { apiFetch, type ApiResult } from "@/lib/auth/api";

/**
 * Project-scoped tokens for coding agents: docs/contracts/agent-access-v1.md §2.
 * Owners and admins create and revoke; every member can see the list.
 */

export type { AgentToken, CreateAgentTokenInput, CreateAgentTokenResponse };

export type AgentOutcome<Data> =
  | { status: "success"; data: Data }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string }
  | { status: "not-found" }
  /** AGENT_TOKEN_LIMIT or AUTH_ACTOR_MISMATCH. */
  | { status: "conflict"; message: string; code: string | null }
  | { status: "rejected"; message: string }
  /** The request may or may not have landed. */
  | { status: "unavailable"; message: string };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

function mapOutcome<Data>(res: ApiResult<unknown>, schema: z.ZodType<Data>): AgentOutcome<Data> {
  if (res.ok) {
    const parsed = schema.safeParse(res.data);
    return parsed.success ? { status: "success", data: parsed.data } : { status: "unavailable", message: MALFORMED_MESSAGE };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 403) return { status: "forbidden", message: res.message };
  if (res.status === 404) return { status: "not-found" };
  if (res.status === 409) return { status: "conflict", message: res.message, code: res.code ?? null };
  if (res.status === 0 || res.status >= 500) return { status: "unavailable", message: res.message };
  return { status: "rejected", message: res.message };
}

const tokensPath = (orgId: string, projectSlug: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectSlug)}/agent-tokens`;

export async function listAgentTokens(orgId: string, projectSlug: string) {
  return mapOutcome(await apiFetch(tokensPath(orgId, projectSlug), { method: "GET" }), agentTokenListResponseSchema);
}

/**
 * Not idempotent: a retry after an unknown outcome could create a second
 * token. The caller re-reads the list instead of resending.
 */
export async function createAgentToken(orgId: string, projectSlug: string, input: CreateAgentTokenInput, expectedActorId: string) {
  const res = await apiFetch(tokensPath(orgId, projectSlug), {
    method: "POST",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
    body: JSON.stringify(input),
  });
  return mapOutcome(res, createAgentTokenResponseSchema);
}

/** Revoking twice returns the same token, so a retry is safe. */
export async function revokeAgentToken(orgId: string, projectSlug: string, tokenId: string, expectedActorId: string) {
  const res = await apiFetch(`${tokensPath(orgId, projectSlug)}/${encodeURIComponent(tokenId)}`, {
    method: "DELETE",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
  });
  return mapOutcome(res, revokeAgentTokenResponseSchema);
}

export type TokenState = "active" | "expired" | "revoked";

export function tokenState(token: AgentToken, now = Date.now()): TokenState {
  if (token.revokedAt) return "revoked";
  return Date.parse(token.expiresAt) <= now ? "expired" : "active";
}
