# Pinforth API Contract: Release Checklists, Multiple Approvers and Sign-off Records (v1)

**Status:** Implemented: backend (BE-1 to BE-5) and frontend (FE-1 to FE-5). Follow-up fixes are listed in the review of PRs #62 to #64.
**Version:** 1.0.0
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/release-signoff.ts`
**Extends:** [approvals-v1](approvals-v1.md), [attachments-v1](attachments-v1.md), [notifications-v1](notifications-v1.md)

## 1. Purpose and rules

Phase 9 completes release sign-off from AGENTS.md: checklist completion in release readiness, several people signing off one release, approvals given outside Pinforth, and a durable sign-off document.

Rules that do not change:

- Approval belongs to one deployment. Nothing here moves an approval, a test or a checklist tick to another deployment.
- Every decision is final and records who decided, when, and how.
- The client sees a frozen copy. Later edits never change a sent request.
- Internal notes, hidden issues and network metadata never reach the client or the PDF.

Out of scope: a candidate deployment on review rounds, digitally signed PDFs, ordered approval, approval templates, approvers changing after sending.

P = `/organizations/:orgId/projects/:projectSlug`. Team writes need a verified account and `X-Pinforth-Expected-Actor`, as in approvals-v1.

## 2. Release checklist

### 2.1 Model

`ChecklistItem`:

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `projectId` | FK, cascade |
| `title` | 1–200 characters |
| `description` | nullable, up to 1,000 |
| `required` | boolean, default true |
| `visibleToClient` | boolean, default true |
| `position` | int; ordering, unique per project among active items |
| `archivedAt` | nullable; archived items are kept for history, never deleted |
| `createdById`, `createdAt`, `updatedAt` | creator SET NULL |

At most 50 active items per project (409 `CHECKLIST_LIMIT`).

`ChecklistCheck`, one row per tick:

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `itemId` | FK `ChecklistItem`, RESTRICT |
| `deploymentId` | FK `Deployment`, RESTRICT |
| `checkedById` | FK `User`, SET NULL |
| `checkedAt` | timestamptz |
| `note` | nullable, up to 1,000 |
| `copiedFromDeploymentId` | nullable FK `Deployment`; set when created by "copy from" |
| `uncheckedAt`, `uncheckedById` | nullable; unticking keeps the row |

A partial unique index allows one active tick (`uncheckedAt IS NULL`) per `(itemId, deploymentId)`. The item and deployment must belong to the same project (checked in the transaction).

### 2.2 Routes

| Route | Access | Body | Success |
| --- | --- | --- | --- |
| `GET P/checklist` | member | none | 200 `{ items }`, active items by position |
| `POST P/checklist` | `OWNER`, `ADMIN` | `{ title, description?, required?, visibleToClient? }` | 201 `{ item }`, added last |
| `PATCH P/checklist/:itemId` | `OWNER`, `ADMIN` | any of the create fields | 200 `{ item }` |
| `POST P/checklist/order` | `OWNER`, `ADMIN` | `{ itemIds }`, every active item exactly once | 200 `{ items }` |
| `POST P/checklist/:itemId/archive` | `OWNER`, `ADMIN` | none | 200 `{ item }`; repeating returns the same |
| `GET P/environments/:environmentId/deployments/:deploymentId/checklist` | member | none | 200 `{ deploymentId, entries }` |
| `PUT P/environments/:environmentId/deployments/:deploymentId/checklist/:itemId` | member | `{ checked: boolean, note? }` | 200 `{ entry }` |
| `POST P/environments/:environmentId/deployments/:deploymentId/checklist/copy` | member | `{ fromDeploymentId }` | 200 `{ deploymentId, entries, copied }` |

- An entry is `{ item, check: { id, checkedBy: { id, name } \| null, checkedAt, note, copiedFrom: { id, label } \| null } \| null }`, one per active item.
- `PUT` is idempotent: ticking a ticked item or unticking an unticked one returns the current entry unchanged.
- Copy ticks every active item that is ticked on `fromDeploymentId` and not ticked on the target. Each new tick is a new row by the caller, with `copiedFromDeploymentId` set. The source must be another deployment of the same environment (409 `DEPLOYMENT_ENVIRONMENT_MISMATCH`). `copied` is the number of new ticks.
- Archived items keep their ticks but leave readiness and new snapshots.

### 2.3 Readiness

Readiness (approvals-v1) adds:

```json
"checklist": {
  "entries": [{ "item": { "id": "…", "title": "Forms tested on mobile", "required": true, "visibleToClient": true }, "checked": false }],
  "total": 6, "checked": 5, "missingRequired": 1
},
"totalBlockers": 3
```

`totalBlockingIssues` keeps its meaning (issues only). `totalBlockers = totalBlockingIssues + checklist.missingRequired`. Creating a request uses `totalBlockers` for the acknowledgement rule (`APPROVAL_BLOCKERS_UNACKNOWLEDGED`), and the snapshot's `hasBlockers` is `totalBlockers > 0`.

## 3. Frozen client copy, version 2

New requests store snapshot `version: 2`. It is version 1 plus:

```json
"checklist": [{ "title": "Forms tested on mobile", "done": true }]
```

Only active, `visibleToClient` items appear, in position order. Readers accept both versions; version 1 requests are never rewritten. The internal comparison baseline adds the full checklist state (all items, ticks and the deployment), and detail `comparison` adds `checklistChanged: boolean`.

## 4. Multiple approvers

### 4.1 Model

`ApprovalApprover`:

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `approvalRequestId` | FK, RESTRICT |
| `position` | 0–4; unique per request |
| `name`, `email` | as approvals-v1; email unique per request (lowercased) |
| `tokenHash` | unique |
| `expiresAt` | 7 days from issue or rotation |
| `createdAt` | |

`ApprovalDecision` gains `approverId` (FK, unique) and loses its unique `approvalRequestId`. It also gains `source` (`APPROVER_LINK` or `TEAM_ON_BEHALF`), `recordedById` (SET NULL) and `method`, `evidenceNote` (section 5). `ApprovalLinkRotation` gains `approverId`.

`ApprovalRequest.tokenHash`, `approverName`, `approverEmail` remain for history but are no longer written by new code; the request's `expiresAt` becomes the latest approver expiry.

**Migration:** for every existing request, create approver 0 from `approverName`, `approverEmail`, `tokenHash` and `expiresAt`, and point its decision (if any) and rotations at that approver with `source = APPROVER_LINK`. Existing links keep working. The backfill runs in one transaction. Follow the [Phase 9 maintenance window](#10-rollout) before applying it.

### 4.2 Status rules

- The request stays `OPEN` until every approver has approved: then `APPROVED`.
- The first `CHANGES_REQUESTED` from any approver makes the request `CHANGES_REQUESTED` at once. Approvers who have not decided can no longer decide (409 `APPROVAL_NOT_OPEN`); their link shows the outcome.
- Decisions already made stay recorded whatever happens next, including withdrawal and supersession.
- Each approver decides once. Status changes happen in the decision's transaction, under a lock on the request.

### 4.3 Team routes (changes to approvals-v1)

Create accepts either `approvers: [{ name, email }]` (1–5, distinct emails) **or** the old `approverName` + `approverEmail` (one approver). Both together: 400. The response:

```json
{
  "request": { "…": "…", "approvers": [{ "id": "…", "position": 0, "name": "Ana", "email": "ana@client.com", "expiresAt": "…", "decision": null }] },
  "links": [{ "approverId": "…", "link": "https://…/approve#token=…", "linkEmail": "SENT" }],
  "link": null,
  "linkEmail": null
}
```

- `links` lists every new link; `link` and `linkEmail` repeat the single entry when there is exactly one approver, else are null. Replays return `links: []`.
- `emailLink: true` sends personal links in parallel, with at most five sends per request. Limits are three attempts per request per approver and twenty attempts per organization per rolling hour. Newly issued links are returned even when email fails or is rate-limited.
- `createPayloadHash` is computed on the body as received without `emailLink`, so old-shape replays still match.

Request detail and list rows add `approvers` (each with `decision` summary or null, and `decisionSource`), and `approvalProgress: { approved, total }`. The old `approverName`, `approverEmail` and `decision` fields stay, filled from approver 0, until the web moves to `approvers`.

Link replacement is per approver at `POST P/approval-requests/:id/approvers/:approverId/link`. The old `POST …/:id/link` works for single-approver requests (409 `APPROVER_REQUIRED` for a still-open multi-approver request, or 409 `APPROVAL_NOT_OPEN` when the request is closed). Both accept `{ emailLink?, clientMutationId? }` and respond with `{ request, replayed, link, linkEmail }`. A key is scoped to the request and approver across both routes. The first call decides whether to email. Reusing the key returns `replayed: true` with null link fields and reserves no email attempt. During the compatibility window, each keyless call is a new rotation. After frontend rollout and verification, enable `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY=true` to reject missing keys on both routes. Create and keyed replacement replays return no raw links. The approval stores a token hash, and recoverable links are encrypted in the outbox. Replacement and withdrawal never wait for active email delivery: queued attempts for the old link are cancelled in the same transaction and an in-flight send may finish for a link that is now invalid. Replacing the link of an approver who has already decided returns `409 APPROVER_ALREADY_DECIDED`. See the [email recovery policy](notifications-v1.md#72-behavior).

### 4.4 Public routes

`Bearer pf_ap_…` now identifies one approver. Routes stay `GET /approvals/current` and `POST /approvals/current/decision`; rate limits are counted per approver.

`GET /approvals/current` for an open or decided request returns:

```json
{
  "status": "OPEN",
  "expiresAt": "…",
  "snapshot": { "version": 2, "…": "…" },
  "decision": null,
  "approvers": [
    { "name": "Ana", "isYou": true, "decision": null, "onBehalf": false },
    { "name": "Ben", "isYou": false, "decision": "APPROVED", "onBehalf": true }
  ]
}
```

`decision` is this approver's own receipt. Other approvers show only name, decision and whether it was recorded on their behalf; never emails, notes or times. Withdrawn and superseded still return `{ status }` only. The confirmed email must match this approver's email (403 `APPROVER_EMAIL_MISMATCH`).

### 4.5 Notifications

`APPROVAL_DECIDED` (notifications-v1) is queued per approver decision, subject ID the decision ID. When the request reaches `APPROVED` or `CHANGES_REQUESTED`, the email says so ("All approvers approved v2" or "Ana requested changes; the request is closed").

## 5. Decision recorded on the client's behalf

`POST P/approval-requests/:id/approvers/:approverId/decision-on-behalf`, `OWNER` or `ADMIN`.

```json
{
  "decision": "APPROVED",
  "method": "EMAIL",
  "evidenceNote": "Ana replied 'approved, go ahead' to our email on 9 Dec at 14:05.",
  "note": null,
  "evidenceIds": ["…"],
  "clientMutationId": "…"
}
```

- `method`: `EMAIL`, `CALL`, `MEETING` or `OTHER`. Lowercase input is normalized to these values. `evidenceNote` required, 1–2,000 characters, team-only. `note` is the client-facing decision note, required for `CHANGES_REQUESTED` as usual. `evidenceIds` optional, up to 5.
- Allowed while the request is `OPEN` and that approver has not decided, including when their link has expired. A closed request or an already-decided approver returns 409 `APPROVER_ALREADY_DECIDED`, except for an identical replay.
- Stored as that approver's decision with `source = TEAM_ON_BEHALF`, `recordedById`, `method`, `evidenceNote`; `confirmedName` and `confirmedEmail` are the approver's own. Status rules in 4.2 apply.
- Evidence uses attachments-v1 uploads with a new purpose `APPROVAL_EVIDENCE` and field `approvalRequestId` (required for that purpose). Evidence is immutable once used and team-only. Its signed delivery link also requires a session for the member it was issued to. It never appears on client screens or in the PDF (only the team PDF says how many files are attached).
- Idempotent per `(recordedById, clientMutationId)`; changed input returns 409 `IDEMPOTENCY_KEY_REUSED`.
- **Approver email:** after commit, the approver is emailed: "{Member} recorded that you approved / requested changes to {Project} {label} on {date}, after your {method}. If this is wrong, contact {organization}." The notice never contains a link token. There is one notice per decision, at most 20 per organization per rolling hour. The server reserves an attempt after committing the decision and before sending. Failed attempts count. Retrying the decision never reserves an additional attempt, and these notices never consume the approval-link email quota. Failure does not undo the decision; the response reports `approverEmail: "SENT" | "FAILED" | "RATE_LIMITED"`.

Everywhere a decision appears, team screens, the client page and the PDF label it "Recorded by {member} on behalf of {approver} ({method})". The team notification subject identifies the decision as recorded on behalf, and the body gives the decision, deployment, recorder, approver and method.

## 6. Sign-off PDF

| Route | Access | Notes |
| --- | --- | --- |
| `GET P/approval-requests/:id/signoff.pdf` | member | Any status. Open requests are marked "Awaiting decision" on every page. Limited to 20 requests per authenticated user per 15 minutes across requests and projects. |
| `GET /approvals/current/signoff.pdf` | approval Bearer token | Only once the request is `APPROVED` or `CHANGES_REQUESTED`; otherwise 409 `APPROVAL_NOT_DECIDED` |

Contents, in order:

1. Organization, project, environment, request ID, status and created time (UTC). The team PDF shows the request-level decided time only for `APPROVED` and `CHANGES_REQUESTED`. A public PDF shows this time only when the viewing approver made the final decision. Individual decision times remain visible in team PDFs for open requests.
2. Deployment: label, destination URL, commit SHA when recorded, recorded time.
3. Approvers: the team PDF shows names, emails, decisions, times, methods, decision notes, and evidence file counts. The public PDF shows the viewing approver’s own receipt, with recorder and method for on-behalf decisions. For other approvers, it shows only name, decision, and whether it was recorded on their behalf.
4. Team message, the blocker warning when `hasBlockers`, and the first 100 frozen issues in snapshot order with client states. If more issues are present, the PDF adds a `+N more` line.
5. Client-visible checklist with done / not done (version 2 snapshots).
6. Fingerprint: SHA-256 of the canonical JSON of the full frozen client copy plus the decision records visible to the export’s audience, with sorted keys and capability tokens redacted before hashing. For decisions recorded on a client's behalf, the fingerprint uses `recordedById` and the recording method instead of the recorder's printed name, so renaming the recorder does not change an issued fingerprint; the printed text still shows the name. The PDF also shows its generation time. The display cap applies only to the PDF issue list. Every frozen issue remains in the snapshot and contributes to the fingerprint.

Never in the PDF: blocker note, hidden issues, internal comments, evidence content, IP addresses, user agents, tokens, member emails.

Built with `pdfkit` on the server, embedding Noto Sans (OFL) so names in Latin, Greek and Cyrillic scripts print correctly; characters the font lacks are replaced with `?` and never fail the request. `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="signoff-{project-slug}-{label}.pdf"` (ASCII-safe), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`. The document paginates the displayed issues and should generate in under 2 seconds for a frozen snapshot with 500 issues. The team download uses the existing in-memory limiter when `AUTH_RATE_LIMIT` is enabled. It applies per API process and sends `Retry-After` when it returns 429.

## 7. Errors (new codes)

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Both approver shapes, duplicate approver emails, more than 5 approvers, bad checklist order |
| 409 | `CHECKLIST_LIMIT` | More than 50 active items |
| 409 | `APPROVER_REQUIRED` | Old link route on a still-open multi-approver request (a closed request returns 409 `APPROVAL_NOT_OPEN` instead) |
| 409 | `APPROVER_ALREADY_DECIDED` | On-behalf decision when the request is closed or the approver has decided |
| 409 | `APPROVAL_NOT_DECIDED` | Client PDF before a final decision |
| 429 | `TOO_MANY_REQUESTS` | Team PDF download rate limit exceeded |

Existing approvals-v1 and attachments-v1 codes keep their meanings.

## 8. Backend tests

- Checklist: ticks belong to one deployment; copy only fills gaps and records its source; unticking keeps history; archived items leave readiness; required unticked items count in `totalBlockers` and force the acknowledgement.
- Snapshot v2 has only client-visible items; v1 requests still read.
- Migration: every existing request reads the same before and after, its link still works, its decision is approver 0's.
- Multiple approvers: all approve → `APPROVED`; one change request → `CHANGES_REQUESTED` and others refused; concurrent last approvals and a concurrent change request resolve to one final status.
- Old create shape and old link route still work for one approver; old-shape replays match.
- On-behalf: only managers, only open and undecided, evidence purpose and ownership enforced, labelled everywhere, approver emailed, idempotent.
- PDF: contains the listed sections, none of the excluded data, identical bytes apart from "generated at" across downloads, client route refused before a decision. Covers the per-user team limit, open requests with partial decisions, scoped public receipts and fingerprints, capability redaction, and the issue display cap with the full snapshot fingerprint.

## 9. Frontend handover

**Release page (FE-1).** Owners and admins manage checklist items (add, edit, reorder, archive). Everyone sees the checklist for the chosen deployment with who ticked each item and when, "Copy from {label}" for another deployment of the environment, and unticked required items listed with the blockers.

**Approval form and request page (FE-2).** Up to five approvers (name and email each); show each new link once with its email result. The request page shows every approver's decision, "2 of 3 approved", and per-approver link replacement.

**On-behalf (FE-3).** A manager-only form: decision, method, evidence note, optional evidence files, client-facing note, and a confirmation that the approver will be emailed. Label these decisions everywhere.

**Client page (FE-4).** Show the client-visible checklist, other approvers' progress, labels for on-behalf decisions, and "Download sign-off (PDF)" once decided.

**Request page download (FE-5).** "Download sign-off" for every request; open ones are marked as awaiting a decision.

## 10. Rollout

Apply the checklist migration before the multiple-approver, approval-link email quota, link-replacement idempotency, email outbox, and delivery reliability migrations. Schedule an API maintenance window for the multiple-approver migration and follow this order.

1. Pause the scheduled notification worker. Drain in-flight API requests and email sends, then stop all running API instances.
2. Apply the database migrations with `pnpm --filter @pinforth/api exec prisma migrate deploy` against the intended database.
3. After the migrations succeed, start the new API version and resume the notification worker on the same version, both with a regenerated Prisma client.

Rolling deployments are prohibited across the multiple-approver migration. Old API instances cannot safely process approval decisions after it makes the approver ID and resulting request status mandatory on decision writes.

Before restarting the API and the scheduled `notifications:send` worker, configure the same 32-byte hex `APPROVAL_LINK_EMAIL_KEY` on both. Configure `APPROVAL_DELIVERY_DATABASE_URL` for the same PostgreSQL database via a direct or verified session-pooled endpoint, and set `APPROVAL_DELIVERY_DATABASE_MODE` to `direct` or `session`. Transaction pooling is prohibited for the lock connection. In session mode, give the delivery endpoint a distinct backend login role. Check `SHOW POOLS` for separate application and delivery roles in the same database and reserve backend slots for both. Account for up to ten delivery connections per API or worker process in database-wide connection limits. The application checks the actual authenticated roles before using the lock connection. Configure PgBouncer to clear advisory locks on disconnect with `DISCARD ALL` or an equivalent reset. Do not use `DEALLOCATE ALL` by itself. Verify that the shortest production upstream response deadline covers up to 12 seconds of replacement waiting, the 10-second SMTP window, connection and lock-query deadlines, and database and response overhead. Deploy the public approval page compatibility release before this API rollout. The team dashboard can continue to use the legacy response fields until it moves to `approvers` and `links`. The later PDF feature adds `pdfkit` and the Noto Sans font files to the API.

For replacement keys, start with enforcement disabled on the compatible API. Deploy the frontend with stable keys, verify key presence and reuse on both routes without logging mutation keys or link payloads, then enable `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY=true` on all API instances. Remove the legacy compatibility switch after the rollback window closes and old clients are retired.

## 11. Delivery plan

### Backend

**BE-1. Contract and shared schemas.** This document and `packages/shared/src/release-signoff.ts`. Changes to the existing `approvals.ts` schemas (snapshot union, create shape, approver fields) land with the task that implements them.

**BE-2. Release checklist** (needs BE-1). Section 2: `ChecklistItem` and `ChecklistCheck` migration, item routes for managers, per-deployment tick, untick and copy routes for members, readiness `checklist` and `totalBlockers`, the acknowledgement rule on `totalBlockers`, snapshot version 2 (section 3) and `checklistChanged`. Section 8 checklist and snapshot tests.

**BE-3. Multiple approvers** (needs BE-1). Section 4: `ApprovalApprover` migration with the data move, per-approver decisions and rotations, status rules, the new and old create shapes and `links`, `approvers` and `approvalProgress` on detail and list, per-approver link replacement, public routes per approver, per-decision notifications. Section 8 migration and approver tests. **Merge and test this on its own** before BE-4 and BE-5: it changes the approval routes and moves existing data.

**BE-4. Decision on the client's behalf** (needs BE-3). Section 5: the route, `APPROVAL_EVIDENCE` uploads with `approvalRequestId`, labelled decisions, the approver email and its result. Section 8 on-behalf tests.

**BE-5. Sign-off PDF** (needs BE-2 and BE-3). Section 6: both routes, contents and exclusions, fingerprint, embedded font. Section 8 PDF tests.

### Frontend

FE-1 to FE-5 as in section 9.

### Order

| Backend | Unblocks |
| --- | --- |
| BE-1 | everything else |
| BE-2 | FE-1 |
| BE-3, merged and tested on its own | FE-2 |
| BE-4 (after BE-3) | FE-3 |
| BE-5 (after BE-2 and BE-3) | FE-4, FE-5 |

BE-2 and BE-3 can be built at the same time.
