# Pinforth API Contract: Client Progress and Guest Replies (v1)

**Status:** Implemented: backend, widget "Your reports" and team timeline.
**Version:** 1.0.0
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/client-progress.ts`

## 1. Purpose and scope

A guest reviewer can follow what happened to the feedback they sent, read the team's public comments, and reply, all inside the widget on the staging site. This closes the "track relevant progress" part of the client journey in AGENTS.md.

In scope:

- a "Your reports" list and a report view in the widget, served by three widget routes;
- guest-authored public comments (replies), shown on the team's issue timeline;
- a client-safe progress state for each report.

Out of scope: emails to clients, files in replies, guest editing or deleting replies, reports sent through other links, and changes to how sessions are opened.

## 2. Who sees what

A guest's scope is **their review link, project and review round**. Links are per reviewer (`GuestAccessLink.reviewerName` / `reviewerEmail`), so "my reports" means widget issues submitted through the session's link in that project and round.

| Data | Guest sees it |
| --- | --- |
| Issues sent through their link | Yes |
| Issues sent through other links, or created by the team | Never; the number returns 404 |
| Current issue title, page URL, created time | Yes |
| Description | No. The team may have edited it with internal detail, and edits keep no history |
| Progress state (section 4) | Yes, never the raw status, assignee, priority or type |
| `PUBLIC` comments, team and guest, not deleted | Yes |
| `INTERNAL` comments, deleted comments, activity rows | Never |
| Attachments, evidence, fix and verification records | Never |

Team member names on public comments are shown as the member's display name (`User.name`), or `null`. Email addresses of team members are never returned.

## 3. Access rules

All routes use the existing widget session: `Authorization: Bearer pf_ws_…`, the environment `Origin` check, and `authenticateWidgetSession` unchanged. So reads and replies work only while the session and link are unrevoked and unexpired **and the review round is `ACTIVE`**; otherwise the existing 401/403 responses apply.

Replies lock the session, link and round `FOR SHARE` (as widget uploads do) so a revoke or round close that commits first wins.

The widget router advertises `GET, POST, DELETE, OPTIONS` in CORS preflight. All three report routes send `Cache-Control: no-store`.

## 4. Progress states

The API maps issue status and close reason to one client state. The mapping lives in shared `clientProgressFor(status, closeReason)` and both the API and tests use it.

| Issue | `state` | `reason` | Widget label |
| --- | --- | --- | --- |
| `NEW` | `RECEIVED` | null | Received |
| `IN_PROGRESS` | `IN_PROGRESS` | null | Being worked on |
| `READY_FOR_VERIFICATION` | `FIX_BEING_CHECKED` | null | Fixed, being checked |
| `VERIFIED` | `FIXED_AND_CHECKED` | null | Fixed and checked |
| `CLOSED` + `RESOLVED` | `FIXED_AND_CHECKED` | null | Fixed and checked |
| `CLOSED` + `WONT_FIX` / `DUPLICATE` / `NOT_A_BUG` | `NOT_CHANGING` | that reason | Not changing, plus the reason label |
| `CLOSED` + `OTHER` or no reason | `CLOSED` | null | Closed |

Reason labels: `WONT_FIX` "The team decided not to change this", `DUPLICATE` "Already reported", `NOT_A_BUG` "Working as intended". Close notes are internal and never returned.

"Fixed and checked" means QA recorded a pass. It never means the client approved anything; approval stays on the approval link (AGENTS.md rule 3).

## 5. Routes

| Method and path | Success |
| --- | --- |
| `GET /widget/reports?limit&cursor` | 200 `{ reports, counts, pagination }` |
| `GET /widget/reports/:number?limit&cursor` | 200 `{ report, comments, pagination }` |
| `POST /widget/reports/:number/comments` | 201 `{ comment }`, 200 on replay |

### 5.1 List reports

Query: `limit` 1–50 (default 20), `cursor` opaque. Unknown query fields return 400 `VALIDATION_ERROR`; a malformed cursor returns 400 `BAD_REQUEST`. Order is `number DESC`; the cursor encodes the last number.

```json
{
  "success": true,
  "data": {
    "reports": [
      {
        "number": 15,
        "title": "Checkout button overlaps floating cart on mobile",
        "pageUrl": "https://staging.example.com/checkout",
        "progress": { "state": "FIX_BEING_CHECKED", "reason": null },
        "createdAt": "2026-12-08T14:35:15.000Z",
        "publicCommentCount": 2,
        "lastTeamReplyAt": "2026-12-09T09:10:00.000Z"
      }
    ],
    "counts": { "RECEIVED": 1, "IN_PROGRESS": 0, "FIX_BEING_CHECKED": 1, "FIXED_AND_CHECKED": 3, "NOT_CHANGING": 0, "CLOSED": 0 },
    "pagination": { "limit": 20, "nextCursor": null, "hasMore": false }
  }
}
```

- `counts` covers all of the link's reports, not just the page. Every key is always present.
- `publicCommentCount` counts non-deleted `PUBLIC` comments, team and guest.
- `lastTeamReplyAt` is the newest non-deleted `PUBLIC` comment by a team member, or null. The widget uses it for a "new reply" badge.

### 5.2 One report

Query: `limit` 1–100 (default 50) and `cursor` page the comments, **oldest first**, keyset on `(createdAt, id)`. `:number` must be a positive integer; a report outside the link's scope returns 404 `NOT_FOUND`, the same as a missing one.

```json
{
  "success": true,
  "data": {
    "report": { "number": 15, "title": "…", "pageUrl": "…", "progress": { "state": "FIX_BEING_CHECKED", "reason": null }, "createdAt": "…", "publicCommentCount": 2, "lastTeamReplyAt": "…" },
    "comments": [
      { "id": "5c5a1d6e-2b3f-4a44-9d61-2b0c7f8e9a12", "author": { "kind": "TEAM", "name": "Priya" }, "body": "Thanks, we've reproduced this on Safari.", "createdAt": "2026-12-09T09:10:00.000Z", "editedAt": null },
      { "id": "8a3e…", "author": { "kind": "YOU", "name": "Alice Client" }, "body": "It also happens on iPad.", "createdAt": "2026-12-09T09:30:00.000Z", "editedAt": null }
    ],
    "pagination": { "limit": 50, "nextCursor": null, "hasMore": false }
  }
}
```

`author.kind` is `TEAM` for member comments and `YOU` for this link's replies. `name` is the member's display name or the reviewer name recorded on the reply, either may be null.

### 5.3 Reply

```json
{ "body": "It also happens on iPad.", "clientMutationId": "reply-7f3c2a" }
```

- `body`: trimmed, 1–10,000 characters (the comment limit). `clientMutationId`: trimmed, 1–128 characters. Unknown fields return 400.
- Allowed in every progress state, including closed ones. A reply never changes the issue's status.
- Stored as a `PUBLIC` comment with `authorKind = GUEST`, `authorId = null`, the session's `guestLinkId`, and the link's reviewer name and email copied onto the row.
- Does not create an activity row; the comment is already a timeline entry (comments contract section 8).
- Queues a `GUEST_REPLY` notification in the same transaction (see notifications-v1).
- Response is the comment in the section 5.2 shape, with `author.kind = "YOU"`.

Idempotency is unique on `(guestLinkId, clientMutationId)`. The same ID with the same issue and body returns 200 and the original comment; a different issue or body returns 409 `IDEMPOTENCY_KEY_REUSED`. Concurrent duplicates create one row. If the original reply has since been deleted by the team, a replay returns 404 `NOT_FOUND` and enqueues nothing.

## 6. Rate limits

In-memory, per process, 15-minute windows. The IP limit runs before session lookup; the review-link limit runs after it.

| Route | Per IP | Per review link |
| --- | --- | --- |
| Both `GET` routes (shared budget) | 300 | 150 |
| Reply | 60 | 20 |

Exceeding a limit returns 429 `TOO_MANY_REQUESTS`.

## 7. Team-side changes

### 7.1 Data model

`IssueComment` gains:

| Column | Type | Notes |
| --- | --- | --- |
| `authorKind` | enum `MEMBER` / `GUEST`, default `MEMBER` | Existing rows backfill as `MEMBER` |
| `guestLinkId` | UUID, nullable | FK `GuestAccessLink`, `ON DELETE SET NULL` |
| `guestName` | varchar(160), nullable | Snapshot of `reviewerName` at reply time |
| `guestEmail` | varchar(320), nullable | Snapshot of `reviewerEmail` at reply time |
| `clientMutationId` | varchar(128), nullable | Guest replies only |

`authorKind` exists because `authorId = null` already means "member account deleted", and `guestLinkId` can later become null through SET NULL.

Constraints and indexes:

- For `GUEST` comments, the database requires `authorId IS NULL` and `visibility = 'PUBLIC'`. The agent-access migration extends the authorship check to also cover internal `AGENT` notes.
- UNIQUE `(guestLinkId, clientMutationId)`.
- INDEX `(issueId, visibility, createdAt)`, the guest-timeline index the comments contract deferred.

One additive migration. No existing row changes except the default backfill.

### 7.2 Timeline and comment responses

The team timeline (`GET …/issues/:number/timeline`) and comment responses add one field to every comment:

```json
"guest": { "name": "Alice Client", "email": "alice@clientbrand.com" }
```

`guest` is non-null exactly when `authorKind = GUEST`; `author` is then null. The reviewer name and email are independently nullable, and the object is still present after link deletion. A member comment has `"guest": null`, and its `author` becomes null if the member account is deleted. `commentsCount` includes guest replies.

Team responses also include `agent` as documented in [agent-access-v1](agent-access-v1.md). It is null for member and guest comments. Agent notes are internal and excluded from client report responses and public comment counts.

### 7.3 Permissions on guest replies

| Action | Rule |
| --- | --- |
| Edit | Nobody. The edit route returns 403 `FORBIDDEN` for every member role, including `OWNER` and `ADMIN`. |
| Delete | `OWNER` and `ADMIN` can soft-delete. `MEMBER` receives 403 `FORBIDDEN`. Existing access checks apply. |
| Read | Every organization member, as today |

## 8. Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Bad body, bad `limit`, unknown field |
| 400 | `BAD_REQUEST` | Malformed cursor |
| 401 | `UNAUTHORIZED` | Missing, invalid, expired or revoked session or link |
| 403 | `FORBIDDEN` | Round not active, or origin not allowed |
| 404 | `NOT_FOUND` | Report missing or not sent through this link |
| 409 | `IDEMPOTENCY_KEY_REUSED` | Reply mutation ID reused with different input |
| 413 | `PAYLOAD_TOO_LARGE` | Body over the widget's 64 KB limit |
| 429 | `TOO_MANY_REQUESTS` | Rate limit |

Comment bodies never appear in error messages or logs.

## 9. Tests the backend must include

- A second link in the same round, and a link in another project, get 404 for each other's reports, and neither appears in the list or counts.
- `INTERNAL` and deleted comments never appear; a description edit never leaks.
- Every row of the section 4 table maps correctly.
- A replayed reply returns 200 with one row; changed input returns 409; concurrent duplicates create one row. Replaying a reply the team deleted returns 404 `NOT_FOUND` and enqueues nothing.
- A revoked link, an expired session and a closed round are refused for all three routes; a reply racing a revoke never lands after it.
- The team timeline shows the reply with `guest` set. Every member role receives 403 on edit. Owners and admins can soft-delete, members receive 403 on delete, and deleted replies disappear from the widget report.

## 10. Frontend handover

**Widget (FE-1).** Add a "Your reports" entry to the start view and to the "sent" confirmation. Show the list with progress labels and the `counts` summary, a report view with comments oldest first, and a reply box. Generate one `clientMutationId` per reply attempt and keep it for retries of that same text. Labels come from shared `clientProgressLabels` and `clientProgressReasonLabels`. The widget may remember the last `lastTeamReplyAt` it showed per report in `sessionStorage` for the badge; never store comment bodies. Keep the IIFE bundle under its 30 KB budget. On 403 (round closed) show "This review has ended" instead of the list.

**Web (FE-2).** On the issue timeline, render `guest` comments with the reviewer's name and a "Client" badge. Hide Edit for everyone. Show Delete for active replies to owners and admins.

## 11. Known limitations

- Progress is visible only while the round is active and the link valid. A reviewer given a new link in a later round sees only reports sent through that new link.
- Soft deletion hides the reply in the widget report and keeps a tombstone in the team timeline. Pending notifications skip deleted replies when loading their subjects. Previously delivered emails remain in recipients' inboxes.
- The team's current title is shown; the client's original title is not kept separately.
