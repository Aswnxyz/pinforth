# Release readiness and client approval v1

## Scope and defaults

A deployment identifies the version recorded for QA and sign-off. The API never contacts the deployment URL. Recording a newer deployment leaves existing requests, snapshots and decisions intact.

Phase 6 adopts the following defaults for readiness and approval, where earlier contracts left the behavior open.

- Readiness covers issues assigned to the selected environment and a separate list of project issues with no environment. Other environments are excluded. Both lists sort by issue number ascending.
- Use the highest-numbered fix attempt, even when it was withdrawn or failed. For `VERIFIED` or `CLOSED / RESOLVED`, a current, non-withdrawn attempt with a PASS on the selected deployment yields `VERIFIED_ON_DEPLOYMENT`. A different deployment or missing valid PASS yields `NEEDS_REVERIFICATION`.
- `READY_FOR_VERIFICATION` with a latest, non-withdrawn and unverified fix yields `AWAITING_VERIFICATION`. A stale pending status without an actionable fix falls back to `UNRESOLVED`, as do `NEW` and `IN_PROGRESS`. Explicit non-resolved closures, including legacy closures with no reason, yield `CLOSED_WITHOUT_RESOLUTION`.
- HIGH and CRITICAL issues block in `UNRESOLVED`, `AWAITING_VERIFICATION` and `NEEDS_REVERIFICATION`. Unscoped issues in those groups also block, with their scope explicitly marked. An unscoped historical PASS cannot count as verification of the selected environment. Hiding issues affects only client visibility.
- Client snapshots include all scoped issue titles except those the manager hides. Unscoped issues remain team-only and can contribute to the aggregate blocker warning. Hidden IDs must refer to issues assigned to the selected environment at creation.
- One request can be OPEN per environment, including after expiration. The only transitions are OPEN to APPROVED, CHANGES_REQUESTED, WITHDRAWN or SUPERSEDED. Link replacement keeps the request OPEN. Every terminal status is final. Approval leaves issue and QA state intact.

## Routes and access

All paths below are under `/api/v1`. The project prefix is `/organizations/:orgId/projects/:projectSlug`.

| Route | Authorization | Success data |
| --- | --- | --- |
| GET project prefix + `/environments/:environmentId/readiness?deploymentId=UUID` | Organization member | Readiness (200) |
| GET project prefix + `/approval-requests` | Organization member | `{ requests, nextCursor }` (200) |
| GET project prefix + `/approval-requests/:id` | Organization member | `{ request, comparison }` (200) |
| POST project prefix + `/approval-requests` | OWNER or ADMIN | `{ request, link, linkEmail }` (201), both link fields null on replay (200) |
| POST project prefix + `/approval-requests/:id/withdraw` | OWNER or ADMIN | `{ request }` (200) |
| POST project prefix + `/approval-requests/:id/link` | OWNER or ADMIN | `{ request, link, linkEmail }` (200) |
| GET `/organizations/:orgId/approval-count` | Organization member | `{ awaitingApprovalCount }` (200) |
| GET `/approvals/current` | Approval Bearer token | Public current approval (200) |
| POST `/approvals/current/decision` | Approval Bearer token | `{ status, decision }` (201), same receipt on replay (200) |

All success data is wrapped in `{ "success": true, "data": … }`. Team mutations require a verified account and `X-Pinforth-Expected-Actor` containing the initiating signed-in user UUID. Team reads use the existing dashboard session. Approval routes send `Cache-Control: no-store`.

## Team requests and responses

Create takes `{ environmentId, deploymentId, message?, blockersAcknowledged?, blockerNote?, hiddenIssueIds?, approverName, approverEmail, clientMutationId, supersedeRequestId?, emailLink? }`. Identifiers are UUIDs except the required opaque mutation ID. Acknowledgement defaults to false and hidden IDs default to an empty list. Acks require a nonempty blocker note when blockers exist. Replacing an OPEN request requires its exact ID in the same environment. Withdraw accepts an absent body or `{}`. Replace-link also accepts `{ emailLink: boolean }`.

`emailLink` defaults to false and is excluded from the create fingerprint. When true, the API tries direct delivery after the new link commits. `linkEmail` is `SENT`, `FAILED`, `RATE_LIMITED` or null when delivery was omitted or the create was replayed. The one-time `link` is still returned for copying on creation and rotation. See [notifications-v1](notifications-v1.md) for limits and delivery behavior.

Each list row contains `id, projectId, status, environment, deployment, approverName, approverEmail, expiresAt, createdAt, decision`. Environment is `{ id, name, slug, url }`, deployment is `{ id, environmentId, label, url, createdAt }`, and decision summary is `{ decision, createdAt }` or null. Request details add `message, blockersAcknowledged, blockerNote, hiddenIssueIds, snapshot, createdById, withdrawnAt, withdrawnById, supersededAt, supersededByRequestId, supersededById, linkRotations` and the complete team decision record. Each rotation is `{ id, rotatedById, createdAt, expiresAt }`. Audit network metadata stays server-side. All dates are ISO 8601 strings and absent historical fields are null.

List accepts `environmentId`, `status`, `limit` (default 25, range 1–100) and an opaque `cursor`; validate the environment within the project. Order by `createdAt DESC, id DESC` and reuse the same filters with the returned cursor. `nextCursor: null` ends traversal. Count is organization-wide across projects and includes expired OPEN requests.

Readiness returns `{ environment, deployment, latestDeployment, hasNewerDeployment, groups, counts, unscopedIssues, totalBlockingIssues, blockingIssues, calculatedAt }`. The five group keys always appear in both maps. Counts describe scoped issues only. Issue rows carry `id, number, title, environmentId, status, priority, closeReason, group, blocking, latestAttempt`. Blocking references carry `id, number, environmentId`; null means unscoped.

An issue's `latestAttempt` is null or `{ id, attemptNumber, deploymentId, withdrawnAt, verification }`. Its `verification` is null or `{ id, result, deploymentId }`. Fix deployment and verification deployment can differ. Only the verification deployment determines where a PASS applies.

Detail comparison returns `{ changedIssues, newIssues, removedIssues, latestDeployment, hasNewerDeployment }`. Changed rows carry `{ before, current }`; new and removed rows use the readiness issue shape. Each array sorts by issue number. Relevant fields are title, scope, status, priority, closure reason, classification and latest attempt/verification. The original baseline includes hidden and unscoped issues. A moved-out issue or a deleted issue appears as removed. An issue moved between unscoped and the selected environment appears as changed.

## Frozen client content

The versioned snapshot contains a frozen client projection and a separate internal comparison baseline. The client projection is `{ version: 1, projectName, environmentName, deployment: { label, url, recordedAt }, message, issues, hasBlockers, createdAt }`. Each issue contains `{ number, title, state }`; state is `VERIFIED`, `NEEDS_RETEST`, `WAITING_FOR_RETEST`, `OPEN` or `CLOSED`, in readiness-group order. The aggregate `hasBlockers` includes hidden and unscoped blockers and must be shown as a warning even when the visible list is empty.

Message and visible issue titles are intentionally shared. The client projection does not carry internal notes, descriptions, comments, guest or member information, issue IDs, hidden titles, QA notes, selectors, audit metadata or the baseline. The destination uses the recorded deployment URL when present and otherwise the environment URL at creation. It must be HTTP(S) without credentials. Query and fragment are removed to avoid sharing URL parameters or fragment secrets. An unsafe legacy destination becomes null. The destination is recorded for sign-off and provides no guarantee about hosted content.

## Public API and link handling

Links are built from configured `APP_URL`, at `/approve#token=…`. A token is `pf_ap_` plus 32 random bytes encoded as unpadded base64url. Only its SHA-256 hash is persisted. Send it as `Authorization: Bearer TOKEN` to the two public endpoints, with cookies omitted. It grants access only to that approval. The default lifetime is seven days from issue or rotation. Rotation overwrites the hash, records an audit event and immediately invalidates the prior token. Another deliberate rotation recovers from a lost response and invalidates the intervening link.

For a valid, unexpired OPEN or decided request, current returns `{ status, expiresAt, snapshot, decision }` with `decision: null` while OPEN. For a withdrawn or superseded request it returns only `{ status }`. Public receipts use `{ decision, note, confirmedName, createdAt }`. The client confirmation form submits `{ decision, note?, confirmedName, confirmedEmail, clientMutationId }`. The normalized email must match the designated email. Possession of the link is the access capability. Confirming an email does not prove control of that mailbox. Decision IP and user agent are recorded server-side using the configured trust-proxy policy, with limits of 45 and 512 characters.

Within 15 minutes, current allows 90 requests per IP and 45 per approval request; decision allows 30 per IP and 15 per approval request. Only recognized tokens consume the request-specific budget, which persists across rotations in the same window. After general HTTP middleware and the IP limit, missing, malformed, unknown and rotated tokens return 401. The recognized-token limit applies next. Expiration returns 410 even for a terminal request. With a valid current token, decision body validation precedes replay matching. A matching replay returns the original receipt. A reused identifier with changed input returns 409. A different identifier on a terminal request returns 409. On an OPEN request a mismatched approver email returns 403.

Strings are trimmed. Optional notes and message normalize blank, null and omission to null. Names are required and capped at 160 characters. Emails are lowercased and capped at 320 characters. Message and notes are capped at 5,000 characters; `CHANGES_REQUESTED` requires a nonblank note. Mutation IDs are 1–128 characters. Hidden IDs are normalized, deduplicated and sorted. Unknown fields are rejected.

## Database and transactions

`ApprovalRequest` records project, environment, deployment, status, team message and acknowledgement, versioned snapshot JSON, hidden issue IDs, designated approver, token hash, expiry, creator and creation time, withdrawal and supersession attribution, and the create mutation ID and normalized payload fingerprint. `ApprovalDecision` has its own UUID, a unique request FK, result, confirmation, note, bounded IP and user agent, mutation ID and creation time. `ApprovalLinkRotation` records each replacement actor, time and expiry without token material. Actor FKs are nullable with SET NULL. History FKs use RESTRICT. Composite FKs enforce project/environment/deployment ownership and the replacement FK is deferred to permit atomic replacement. A partial unique index enforces one OPEN request per environment. Scoped list, status, deployment, rotation and token hash indexes support reads.

Team writes lock organization membership, then the scoped environment and affected request. Authorization is rechecked within the transaction. Public decisions lock the request directly and check the token and expiry again. Request replacement and decision writes are atomic. Creation uses SERIALIZABLE with up to three attempts on concurrency conflicts. Readiness, list, detail and public current reads use REPEATABLE READ. Later edits are visible in detail comparison. The database backs the OPEN and decision uniqueness guarantees.

Create idempotency is scoped to project, actor and operation. Identical normalized input returns the original request record in its current status with `link: null`, even after rotation or supersession. A different normalized payload under that key returns 409. Withdrawal of an already withdrawn request returns its original metadata. Link rotation is a deliberate non-idempotent action. Decision idempotency is scoped to one approval request and requires its current, unexpired token, even on retries. Decision retries never mutate the stored receipt.

## Errors

| Status | Code | Condition |
| --- | --- | --- |
| 400 | VALIDATION_ERROR | Invalid or unknown inputs, missing expected actor, nonblank change note required |
| 400 | BAD_REQUEST | Invalid pagination cursor |
| 401 | UNAUTHORIZED | Missing team session or missing/invalid approval capability |
| 403 | FORBIDDEN | Role or trusted-origin restriction |
| 403 | EMAIL_NOT_VERIFIED | Team manager email is unverified |
| 403 | APPROVER_EMAIL_MISMATCH | Confirmed email differs |
| 404 | NOT_FOUND | Missing or out-of-scope resource |
| 409 | AUTH_ACTOR_MISMATCH | Expected actor differs from signed-in actor |
| 409 | DEPLOYMENT_ENVIRONMENT_MISMATCH | Deployment belongs to another environment in the resolved project |
| 409 | APPROVAL_BLOCKERS_UNACKNOWLEDGED | Blockers require acknowledgement and a note |
| 409 | APPROVAL_ALREADY_OPEN | OPEN request exists and no replacement was specified |
| 409 | APPROVAL_NOT_OPEN | Target can no longer be changed or decided |
| 409 | IDEMPOTENCY_KEY_REUSED | Mutation ID reused with a different payload |
| 410 | APPROVAL_LINK_EXPIRED | Recognized token has expired |
| 429 | TOO_MANY_REQUESTS | Public rate limit exceeded |

Errors use `{ success: false, code, message, details? }`. Existing parser errors and unexpected 500 responses follow API conventions. Foreign resources are indistinguishable from missing resources.

## HTTP examples

The examples use illustrative IDs, dates and a redacted link. The response shapes are covered by the readiness and approval integration suites.

### Readiness with an unscoped blocker

`GET /api/v1/organizations/57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761/projects/website/environments/f88bfd7e-ecc8-42f7-9282-f9bdd1b75086/readiness?deploymentId=645b21c1-7566-4d3f-a72d-ce99c14b3b8c`

```json
{
  "success": true,
  "data": {
    "environment": { "id": "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", "name": "Staging", "slug": "staging", "url": "https://staging.example.com" },
    "deployment": { "id": "645b21c1-7566-4d3f-a72d-ce99c14b3b8c", "environmentId": "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", "label": "v1", "url": null, "createdAt": "2026-11-29T10:30:00.000Z" },
    "latestDeployment": { "id": "645b21c1-7566-4d3f-a72d-ce99c14b3b8c", "environmentId": "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", "label": "v1", "url": null, "createdAt": "2026-11-29T10:30:00.000Z" },
    "hasNewerDeployment": false,
    "groups": { "VERIFIED_ON_DEPLOYMENT": [], "NEEDS_REVERIFICATION": [], "AWAITING_VERIFICATION": [], "UNRESOLVED": [], "CLOSED_WITHOUT_RESOLUTION": [] },
    "counts": { "VERIFIED_ON_DEPLOYMENT": 0, "NEEDS_REVERIFICATION": 0, "AWAITING_VERIFICATION": 0, "UNRESOLVED": 0, "CLOSED_WITHOUT_RESOLUTION": 0 },
    "unscopedIssues": [
      { "id": "f905fe9f-2ee0-435c-874c-189633afa526", "number": 2, "title": "Payment redirect", "environmentId": null, "status": "NEW", "priority": "HIGH", "closeReason": null, "group": "UNRESOLVED", "blocking": true, "latestAttempt": null }
    ],
    "totalBlockingIssues": 1,
    "blockingIssues": [{ "id": "f905fe9f-2ee0-435c-874c-189633afa526", "number": 2, "environmentId": null }],
    "calculatedAt": "2026-11-30T07:00:00.000Z"
  }
}
```

### Create and display a one-time link

`POST /api/v1/organizations/57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761/projects/website/approval-requests` with the existing session and `X-Pinforth-Expected-Actor: a8db7d04-35bf-4ff0-aa24-f111d5749a45`.

```json
{
  "environmentId": "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086",
  "deploymentId": "645b21c1-7566-4d3f-a72d-ce99c14b3b8c",
  "message": "Review checkout.",
  "blockersAcknowledged": true,
  "blockerNote": "The team is investigating the payment redirect.",
  "approverName": "Client Reviewer",
  "approverEmail": "reviewer@example.com",
  "clientMutationId": "create-checkout-v1"
}
```

`201 Created` with `Cache-Control: no-store`.

```json
{
  "success": true,
  "data": {
    "request": {
      "id": "dd581034-a64c-465a-98eb-0e31d938ba37",
      "projectId": "ec76433c-8aa7-49a9-8cd1-662458b73026",
      "status": "OPEN",
      "environment": { "id": "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", "name": "Staging", "slug": "staging", "url": "https://staging.example.com" },
      "deployment": { "id": "645b21c1-7566-4d3f-a72d-ce99c14b3b8c", "environmentId": "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", "label": "v1", "url": null, "createdAt": "2026-11-29T10:30:00.000Z" },
      "approverName": "Client Reviewer",
      "approverEmail": "reviewer@example.com",
      "expiresAt": "2026-12-07T07:00:00.000Z",
      "createdAt": "2026-11-30T07:00:00.000Z",
      "decision": null,
      "message": "Review checkout.",
      "blockersAcknowledged": true,
      "blockerNote": "The team is investigating the payment redirect.",
      "hiddenIssueIds": [],
      "snapshot": {
        "version": 1,
        "projectName": "Client Website",
        "environmentName": "Staging",
        "deployment": { "label": "v1", "url": "https://staging.example.com/", "recordedAt": "2026-11-29T10:30:00.000Z" },
        "message": "Review checkout.",
        "issues": [],
        "hasBlockers": true,
        "createdAt": "2026-11-30T07:00:00.000Z"
      },
      "createdById": "a8db7d04-35bf-4ff0-aa24-f111d5749a45",
      "withdrawnAt": null,
      "withdrawnById": null,
      "supersededAt": null,
      "supersededByRequestId": null,
      "supersededById": null,
      "linkRotations": []
    },
    "link": "https://dashboard.example.com/approve#token=REDACTED",
    "linkEmail": null
  }
}
```

An identical retry returns HTTP 200 with the same request representation and both `link` and `linkEmail` set to null. A replacement request adds `"supersedeRequestId": "dd581034-a64c-465a-98eb-0e31d938ba37"` to a new create payload with a new mutation ID. List rows omit fields added by the detail shape. Detail returns the request plus `comparison`. A team decision record includes the receipt fields plus `id, approvalRequestId, confirmedEmail, clientMutationId`.

### Open a link and confirm a decision

`GET /api/v1/approvals/current` with `Authorization: Bearer TOKEN` returns HTTP 200.

```json
{
  "success": true,
  "data": {
    "status": "OPEN",
    "expiresAt": "2026-12-07T07:00:00.000Z",
    "snapshot": {
      "version": 1,
      "projectName": "Client Website",
      "environmentName": "Staging",
      "deployment": { "label": "v1", "url": "https://staging.example.com/", "recordedAt": "2026-11-29T10:30:00.000Z" },
      "message": "Review checkout.",
      "issues": [],
      "hasBlockers": true,
      "createdAt": "2026-11-30T07:00:00.000Z"
    },
    "decision": null
  }
}
```

`POST /api/v1/approvals/current/decision` uses the same Bearer header.

```json
{
  "decision": "CHANGES_REQUESTED",
  "note": "Update checkout.",
  "confirmedName": "Client Reviewer",
  "confirmedEmail": "reviewer@example.com",
  "clientMutationId": "checkout-review-v1"
}
```

`201 Created` for the first decision and `200 OK` on an identical replay. The next GET includes this receipt alongside the frozen snapshot and expiry. For APPROVED the outer status and receipt decision both read `APPROVED`, and the note may be null.

```json
{
  "success": true,
  "data": {
    "status": "CHANGES_REQUESTED",
    "decision": {
      "decision": "CHANGES_REQUESTED",
      "note": "Update checkout.",
      "confirmedName": "Client Reviewer",
      "createdAt": "2026-11-30T07:15:00.000Z"
    }
  }
}
```

For a valid withdrawn link, GET returns `{"success":true,"data":{"status":"WITHDRAWN"}}`. For supersession the status is `SUPERSEDED`. An expired capability returns HTTP 410 with `{"success":false,"code":"APPROVAL_LINK_EXPIRED","message":"This approval link has expired"}`.

The workspace count route returns `{"success":true,"data":{"awaitingApprovalCount":1}}` while the example request remains OPEN.

## Frontend handover and rollout

Use existing project environments and recorded deployment lists for the pickers. Show the selected version, newer-record warning, five scoped groups, separate unscoped list and blocker references. Offer hide controls on scoped issues, and require acknowledgement plus an internal note when blockers exist. Preview by iterating shared `readinessGroups`, keeping issue order within each group, mapping state via `approvalClientStates`, removing hidden rows and applying `approvalDestinationUrl(deployment.url ?? environment.url)`. Set the preview warning from `totalBlockingIssues > 0`. Mark the preview provisional and render the returned `request.snapshot` as the definitive version. If readiness changes before submission, refetch on a blocker conflict or when a hidden issue is no longer in scope. A successful submission can contain changed issue rows or warning state, so present its frozen preview before the manager copies the link.

Show a new link once. Retain the original input and mutation ID for create retry, then offer link replacement if the link is unavailable. On `APPROVAL_ALREADY_OPEN`, read the environment's OPEN request with the list filters. Offer to open that request or explicitly replace it by submitting its ID and a new mutation ID. On `APPROVAL_NOT_OPEN`, refresh the request before showing any further action. List and detail display status, expiry, scope, receipt, withdrawal/supersession and changed/new/removed issues. Provide withdrawal and link replacement for OPEN requests and explain that expired OPEN requests still count on the workspace dashboard.

Serve `/approve` without a dashboard auth redirect, with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Read the fragment and remove it immediately with `history.replaceState` before telemetry or outgoing calls. Keep the token in page memory, omit it from telemetry and error reports, and use it only against the approval API. After reload, reopen the original link. Render only the frozen snapshot and client-safe receipt. Render expiry, withdrawn, superseded and invalid-link states without showing a stale cached snapshot. Preserve the decision input and mutation ID for retries. Require a confirmed name and email and a note for change requests.

Deploy `20261130090000_add_release_approvals` with `prisma migrate deploy` and regenerate Prisma before enabling API routes. If Phase 9 migrations are pending, follow the [Phase 9 maintenance window](release-signoff-v1.md#10-rollout) first. The transaction creates new tables and indexes, including two unique indexes on existing environment and deployment IDs for composite foreign keys. Plan for the DDL locking window on those tables. Use PostgreSQL 17 and the existing `APP_URL`, `WEB_ORIGIN` and `TRUST_PROXY` configuration. Set `APP_URL` to the public HTTPS dashboard origin in production and keep `AUTH_RATE_LIMIT=true` outside tests. Redact authorization headers and sensitive request/response data in any proxy or observability configuration. In-memory throttles are per process and reset on restart.
