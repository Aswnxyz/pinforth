# Pinforth API Contract: Work Roles, CI Deployments, Workspace Overview and Reported-on Deployment (v1)

**Status:** Implemented
**Version:** 1.0.0
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/team-integrations.ts`
**Extends:** [verification-v1](verification-v1.md), [deployments-v1](deployments-v1.md), [guest-feedback-v1](guest-feedback-v1.md)

## 1. Purpose and rules

Phase 10 fits Pinforth to larger teams and to the tools agencies already use: who is a developer or tester, deployments recorded by CI, one view of every project, and which version each report was found on.

Rules that do not change:

- `OWNER`, `ADMIN` and `MEMBER` keep their permissions. Work roles are labels, not new permission levels.
- A fix submitter can't verify their own fix; a one-member workspace may self-verify, labelled as such (verification-v1).
- Deployments are immutable. A token can never change or delete one.
- Verification and approval belong to one deployment.

Out of scope: GitHub, Vercel or Netlify apps, inbound webhooks, custom roles, per-project permissions, dashboard history or charts, sprints and backlogs.

`P` = `/organizations/:orgId/projects/:projectSlug`. Team writes need a verified account and `X-Pinforth-Expected-Actor`, as in earlier contracts.

## 2. Work roles

### 2.1 Model

- `OrganizationMember.workRoles`: `WorkRole[]`, enum `DEVELOPER`, `QA`, default `{DEVELOPER, QA}`.
- `Organization.qaRequiredForTests`: boolean, default false.

**Migration:** add both columns with their defaults, so every existing and future member starts with both labels and nothing changes until a workspace opts in. Each statement is guarded so a re-run is a no-op. Invitations are unchanged: an accepted invite gets the default.

### 2.2 Routes

| Route | Access | Body | Success |
| --- | --- | --- | --- |
| `PATCH /organizations/:orgId/members/:memberId/work-roles` | `OWNER`, `ADMIN` | `{ workRoles: ("DEVELOPER" \| "QA")[] }`, distinct, may be empty | 200 `{ member }` |
| `PATCH /organizations/:orgId` | `OWNER`, `ADMIN` (existing route) | adds optional `qaRequiredForTests: boolean` | 200 organization |

- The members list and member responses add `workRoles`. The organization response adds `qaRequiredForTests`.
- **No lockout:** turning `qaRequiredForTests` on needs at least one member with `QA` (409 `QA_MEMBER_REQUIRED`). While it is on, removing `QA` from the last member who has it returns 409 `QA_MEMBER_REQUIRED`. Both checks run under the organization lock used for membership changes, so concurrent edits can't bypass them. Removing that member from the workspace is refused the same way.
- Setting the same roles again is a no-op returning 200.

### 2.3 Recording tests

`POST P/issues/:number/verifications` (verification-v1) adds one rule, checked inside its existing transaction after the membership lock: when `qaRequiredForTests` is true and the actor's `workRoles` lacks `QA`, return 403 `QA_ROLE_REQUIRED`. The own-fix rule and one-member self-verification apply as before, after this check. Submitting fixes is unaffected by work roles.

Fix and verification records in issue detail and attempt history add `workRoles` to `submittedBy` and `verifiedBy` (the person's current labels, display only, never part of history checks). Assignee options (the members list) carry `workRoles` for display.

## 3. Deploy tokens and CI deployments

### 3.1 Model

`DeployToken`:

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `organizationId`, `projectId`, `environmentId` | FKs; environment RESTRICT, so tokens keep their history |
| `name` | 1–80 characters, e.g. "GitHub Actions staging" |
| `tokenHash` | SHA-256, unique |
| `createdById`, `revokedById` | FK `User`, SET NULL |
| `createdAt`, `expiresAt`, `lastUsedAt`, `revokedAt` | `expiresAt` 1–365 days after creation, default 365; `lastUsedAt` updated at most once a minute |

A token is `pf_dep_` plus 32 random bytes as unpadded base64url. At most 10 active (unrevoked, unexpired) tokens per environment (409 `DEPLOY_TOKEN_LIMIT`), enforced under the environment lock.

Deploy tokens belong to the environment. They stay active when their creator is demoted or leaves; managers revoke them.

`Deployment` gains `createdByTokenId` (nullable FK `DeployToken`, SET NULL) and `createdByTokenName` (varchar(80), the name at the time). A deployment has a member creator or a token creator, never both.

### 3.2 Team routes

Under `P/environments/:environmentId/deploy-tokens`; changes need `OWNER` or `ADMIN`.

| Route | Body | Success |
| --- | --- | --- |
| `POST /` | `{ name, expiresInDays? }` | 201 `{ token, secret }`; the only response with the secret |
| `GET /` | none | 200 `{ tokens }`, newest first, active, expired and revoked; any member |
| `DELETE /:id` | none | 200 `{ token }`; repeating returns the same |

A token row is `{ id, environmentId, name, createdBy: { id, name } \| null, createdAt, expiresAt, lastUsedAt, revokedAt }`. Responses use `Cache-Control: no-store`.

### 3.3 CI route

`POST /api/v1/deployments`, `Authorization: Bearer pf_dep_…`.

| Item | Value |
| --- | --- |
| Body | `createDeploymentSchema` from deployments-v1: `{ label, commitSha?, url?, notes? }` |
| Environment | Taken from the token; a body field naming an environment or project is rejected as unknown |
| Auth | Missing, unknown, expired or revoked token, or an environment or project that no longer exists: 401 with `WWW-Authenticate: Bearer`. Cookies are never read |
| Browsers | Not supported: no CORS headers; a request with an `Origin` header is rejected with 403 |
| Rate limit | 60 requests per token and 120 per IP per 15 minutes, 429 with `Retry-After` |
| Success | 201 `{ deployment }` new; 200 `{ deployment }` when the same label already exists with the same `commitSha` (compared lowercase), `url` and `notes` |
| Conflict | 409 `DEPLOYMENT_LABEL_TAKEN` when the label exists with different values |

The insert is the source of truth for label uniqueness, as for manual deployments: on a unique violation the route reads the existing row and returns 200 or 409 per the table, so concurrent retries never create two.

Deployment responses everywhere add `recordedBy: { kind: "MEMBER", id, name } \| { kind: "TOKEN", id, name } \| null` alongside the existing `createdBy`, which stays a member or null. `null` means the member or token was removed.

### 3.4 Setup snippets

The project page shows, after creating a token:

```bash
curl -fsS -X POST "$PINFORTH_API/api/v1/deployments" \
  -H "Authorization: Bearer $PINFORTH_DEPLOY_TOKEN" -H "Content-Type: application/json" \
  -d "{\"label\":\"$VERSION\",\"commitSha\":\"$COMMIT_SHA\",\"url\":\"$DEPLOY_URL\"}"
```

and a GitHub Actions step using `secrets.PINFORTH_DEPLOY_TOKEN`, `github.sha` and the workflow's version or run number as the label. Snippets never contain the secret itself; the UI tells the person to store it as a CI secret.

## 4. Workspace overview

`GET /organizations/:orgId/overview`, any member.

```json
{
  "totals": { "open": 42, "highPriorityOpen": 5, "waitingForTest": 7, "awaitingApproval": 2, "assignedToMe": 6 },
  "projects": [
    {
      "id": "…", "name": "Client Website", "slug": "client-website",
      "open": 18, "highPriorityOpen": 2, "waitingForTest": 3, "awaitingApproval": 1, "assignedToMe": 4,
      "latestDeployment": { "label": "v1.4", "environmentName": "Staging", "createdAt": "…" }
    }
  ]
}
```

| Count | Definition |
| --- | --- |
| `open` | status `NEW`, `IN_PROGRESS` or `READY_FOR_VERIFICATION` |
| `highPriorityOpen` | `open` with priority `HIGH` or `CRITICAL` |
| `waitingForTest` | status `READY_FOR_VERIFICATION` |
| `awaitingApproval` | approval requests with status `OPEN`, including expired ones (as approvals-v1's count) |
| `assignedToMe` | `open` issues assigned to the caller's membership |

- Projects sort by name. `latestDeployment` is the newest deployment across the project's environments, or null.
- Computed with grouped counts (no per-project query loop). Read in one `REPEATABLE READ` transaction so totals equal the sum of the rows.
- It never says "blocker": release blockers depend on a deployment and stay on each project's Release page.

## 5. Reported-on deployment

`Issue.reportedOnDeploymentId`: nullable FK `Deployment`, SET NULL. A guarded additive migration; existing issues stay null.

- Widget feedback (`POST /widget/issues`) sets it to the newest deployment of the round's environment, read inside the issue-creation transaction. No deployment: null.
- Dashboard-created issues leave it null. It never changes after creation and is not editable.
- Team issue detail always carries `reportedOn: { id, environmentId, label, createdAt } \| null`, so consumers link by the deployment's own environment. Widget, client-progress, public approval and MCP responses don't include it.

## 6. Errors (new codes)

| Status | Code | When |
| --- | --- | --- |
| 403 | `QA_ROLE_REQUIRED` | Recording a test without `QA` while the workspace requires it |
| 409 | `QA_MEMBER_REQUIRED` | The change would leave a QA-required workspace without a QA member |
| 409 | `DEPLOY_TOKEN_LIMIT` | More than 10 active deploy tokens in an environment |
| 409 | `DEPLOYMENT_LABEL_TAKEN` | Existing code; on the CI route, the label exists with different values |

## 7. Backend tests

- Work roles: existing members get both labels; with the setting off, verification is unchanged; with it on, only `QA` members can test; own-fix and one-member rules still hold; the no-lockout checks hold under concurrent edits and member removal.
- Deploy tokens: a token records only for its environment; revoked, expired, unknown and missing tokens get 401; a request with `Origin` gets 403; cookies never authenticate; same label and values return 200, different values 409, concurrent retries create one row; limits and the 10-token cap; the secret appears only in the creation response.
- Overview: each count matches its definition; other workspaces never appear; `assignedToMe` follows the caller; totals equal the sum of the rows.
- Reported-on: set for widget reports when a deployment exists, null otherwise; absent from client, widget and MCP responses.

## 8. Frontend handover

**Members page (FE-1).** Developer and QA checkboxes per member for owners and admins (read-only for others), and "Only QA can record test results" with an explanation. Show `QA_MEMBER_REQUIRED` as "Keep at least one QA member while this setting is on."

**Labels in context (FE-2).** Show "QA" and "Developer" next to names in the assignee picker and in fix and test history. On `QA_ROLE_REQUIRED`, the test form says "This workspace only lets QA members record test results."

**Deploy tokens (FE-3).** Per environment on the project page: create (name, expiry), show the secret once with the snippets, list with status and last use, revoke with confirmation. Deployment history shows "Recorded by CI ({name})" for token-recorded deployments.

**Workspace dashboard (FE-4).** Totals cards and a project table on the workspace home. Each number links to the project's filtered issue list (open, high priority, waiting for test, assigned to me) or its Release page (awaiting approval).

**Reported on (FE-5).** "Reported on {label}" on the issue page for widget reports, linking to the environment's deployment history.

## 9. Rollout

Three additive migrations: work roles, deploy tokens with the deployment columns, and the reported-on column. Deploy the API before the web; the web treats missing new fields as absent. Proxies must forward `Authorization` to `/api/v1/deployments` and omit it from logs.

## 10. Delivery plan

### Backend

**BE-1. Contract and shared schemas.** This document and `packages/shared/src/team-integrations.ts`. Changes to existing shared schemas (members, organization, deployment, issue detail) land with the task that implements them.

**BE-2. Work roles** (needs BE-1). Section 2: migration, work-roles and setting routes, no-lockout checks, the `QA_ROLE_REQUIRED` rule, labels on fix and test records and members. Section 7 work-role tests.

**BE-3. Deploy tokens and the CI route** (needs BE-1). Section 3: `DeployToken` and the deployment columns, team routes, CI route with auth, Origin, limits and idempotency, `recordedBy` on deployment responses. Section 7 token tests.

**BE-4. Workspace overview** (needs BE-1). Section 4 and its tests.

**BE-5. Reported-on deployment** (needs BE-1). Section 5 and its tests.

### Frontend

FE-1 to FE-5 as in section 8.

### Order

| Backend | Unblocks |
| --- | --- |
| BE-1 | everything else |
| BE-2 | FE-1, FE-2 |
| BE-3 | FE-3 |
| BE-4 | FE-4 |
| BE-5 | FE-5 |

BE-2 to BE-5 are independent and can be built at the same time.
