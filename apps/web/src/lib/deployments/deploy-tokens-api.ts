import {
  createDeployTokenResponseSchema,
  deployTokenListResponseSchema,
  revokeDeployTokenResponseSchema,
  type CreateDeployTokenInput,
  type CreateDeployTokenResponse,
  type DeployToken,
} from "@pinforth/shared";
import type { z } from "zod";
import { apiFetch, type ApiResult } from "@/lib/auth/api";

/**
 * Environment-scoped tokens that let CI record deployments:
 * docs/contracts/team-and-integrations-v1.md §4. Owners and admins create and
 * revoke; every member can see the list.
 */

export type { CreateDeployTokenInput, CreateDeployTokenResponse, DeployToken };

export type DeployTokenOutcome<Data> =
  | { status: "success"; data: Data }
  | { status: "unauthorized" }
  | { status: "forbidden"; message: string }
  | { status: "not-found" }
  /** DEPLOY_TOKEN_LIMIT or AUTH_ACTOR_MISMATCH. */
  | { status: "conflict"; message: string; code: string | null }
  | { status: "rejected"; message: string }
  /** The request may or may not have landed. */
  | { status: "unavailable"; message: string };

const MALFORMED_MESSAGE = "Pinforth received an unexpected response. Please refresh and try again.";

function mapOutcome<Data>(res: ApiResult<unknown>, schema: z.ZodType<Data>): DeployTokenOutcome<Data> {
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

const tokensPath = (orgId: string, projectSlug: string, environmentId: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectSlug)}` +
  `/environments/${encodeURIComponent(environmentId)}/deploy-tokens`;

export async function listDeployTokens(orgId: string, projectSlug: string, environmentId: string) {
  return mapOutcome(await apiFetch(tokensPath(orgId, projectSlug, environmentId), { method: "GET" }), deployTokenListResponseSchema);
}

/** Not idempotent: after an unknown outcome the caller re-reads the list instead of resending. */
export async function createDeployToken(
  orgId: string,
  projectSlug: string,
  environmentId: string,
  input: CreateDeployTokenInput,
  expectedActorId: string,
) {
  const res = await apiFetch(tokensPath(orgId, projectSlug, environmentId), {
    method: "POST",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
    body: JSON.stringify(input),
  });
  return mapOutcome(res, createDeployTokenResponseSchema);
}

/** Revoking twice returns the same token, so a retry is safe. */
export async function revokeDeployToken(
  orgId: string,
  projectSlug: string,
  environmentId: string,
  tokenId: string,
  expectedActorId: string,
) {
  const res = await apiFetch(`${tokensPath(orgId, projectSlug, environmentId)}/${encodeURIComponent(tokenId)}`, {
    method: "DELETE",
    headers: { "X-Pinforth-Expected-Actor": expectedActorId },
  });
  return mapOutcome(res, revokeDeployTokenResponseSchema);
}

export type DeployTokenState = "active" | "expired" | "revoked";

export function deployTokenState(token: DeployToken, now = Date.now()): DeployTokenState {
  if (token.revokedAt) return "revoked";
  return Date.parse(token.expiresAt) <= now ? "expired" : "active";
}

/** A GitHub Actions step. Labels must be unique per environment, hence the run number. */
export function githubActionsSnippet(apiOrigin: string): string {
  const api = apiOrigin.replace(/\/+$/, "");
  return [
    "- name: Record the deployment in Pinforth",
    "  env:",
    "    PINFORTH_DEPLOY_TOKEN: ${{ secrets.PINFORTH_DEPLOY_TOKEN }}",
    "  run: |",
    `    curl -fsS -X POST "${api}/api/v1/deployments" \\`,
    `      -H "Authorization: Bearer $PINFORTH_DEPLOY_TOKEN" -H "Content-Type: application/json" \\`,
    `      -d "{\\"label\\":\\"\${{ github.ref_name }}-\${{ github.run_number }}\\",\\"commitSha\\":\\"\${{ github.sha }}\\"}"`,
  ].join("\n");
}
