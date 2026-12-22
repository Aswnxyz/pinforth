# Pinforth API Contract: Team Email Notifications (v1)

**Status:** Implemented: backend, Account page settings and approval-link email controls.
**Version:** 1.0.0
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/notifications.ts`

## 1. Purpose and scope

Team members find out by email when a client acts, without watching the dashboard. Approver emails let a manager send the approval link from Pinforth instead of copying it.

In scope: three team email kinds, a durable send queue with retries, per-member on/off settings, and an optional approval-link email.

Out of scope: emails to guest reviewers about progress, an in-app notification list, digests other than the feedback batch, one-click unsubscribe headers, and per-project settings.

## 2. Email kinds and recipients

| Kind | Trigger | Recipients | When sent |
| --- | --- | --- | --- |
| `APPROVAL_DECIDED` | An approver decides via `POST /approvals/current/decision` or a manager records a decision on the approver’s behalf. Replays do not enqueue another notification. | The request's creator if still a member, plus every `OWNER` and `ADMIN` | Right after commit |
| `GUEST_FEEDBACK` | A guest submits a report (`POST /widget/issues`, not on replay) | The round's creator; if none or no longer a member, every `OWNER` and `ADMIN` | Batched (section 4) |
| `GUEST_REPLY` | A guest replies (client-progress-v1 section 5.3, not on replay) | The issue's assignee; else the round's creator; else every `OWNER` and `ADMIN` | Right after commit |

Recipients are de-duplicated per event. A recipient is skipped at send time if they are no longer a member of the organization, their email is unverified, or they switched that kind off.

## 3. Queue

### 3.1 Data model

`NotificationKind` enum: `APPROVAL_DECIDED`, `GUEST_FEEDBACK`, `GUEST_REPLY`.
`NotificationStatus` enum: `PENDING`, `SENDING`, `SENT`, `SKIPPED`, `FAILED`.

`Notification`:

| Column | Type | Notes |
| --- | --- | --- |
| `id` | UUID | |
| `organizationId` | UUID | FK, cascade |
| `recipientUserId` | UUID | FK `User`, cascade |
| `kind` | `NotificationKind` | |
| `subjectId` | UUID | Decision ID, issue ID or comment ID |
| `batchKey` | UUID, nullable | Review round ID for `GUEST_FEEDBACK`, else null |
| `status` | `NotificationStatus` | Default `PENDING` |
| `attempts` | int | Default 0 |
| `nextAttemptAt` | timestamptz(3) | Default now |
| `claimedUntil` | timestamptz(3), nullable | Send lease |
| `sentAt` | timestamptz(3), nullable | |
| `skipReason` | varchar(40), nullable | `NOT_MEMBER`, `EMAIL_UNVERIFIED`, `TURNED_OFF`, `SUBJECT_GONE` |
| `lastError` | varchar(500), nullable | Safe transport error name and code, or `PreparationError:<tag>` for preparation failures |
| `createdAt` | timestamptz(3) | |

UNIQUE `(kind, subjectId, recipientUserId)` makes enqueueing idempotent. INDEX `(status, nextAttemptAt)` and `(batchKey, recipientUserId, status)`.

Rows hold IDs, not email content. Content is rendered at send time from current data; if the subject was deleted the row is `SKIPPED` with `SUBJECT_GONE`.

`NotificationPreference`: `userId` (FK cascade), `kind`, `enabled` boolean, `updatedAt`; primary key `(userId, kind)`. No row means enabled.

### 3.2 Enqueue

The triggering write inserts its `Notification` rows **in the same transaction**, so a rolled-back action never emails and a committed one always has a row. Enqueue never fails the action for recipient reasons; an event with no eligible recipients inserts nothing.

### 3.3 Send

1. **Claim.** `UPDATE … SET status = 'SENDING', claimedUntil = now() + 2 minutes, attempts = attempts + 1 WHERE status = 'PENDING' AND nextAttemptAt <= now()` (or `SENDING` with an expired lease), using `FOR UPDATE SKIP LOCKED` so the in-process dispatcher and the sweep never take the same row.
2. **Check** membership, verified email and preference; mark `SKIPPED` with the reason if any fails.
3. **Render and send** with `sendMail`, 10-second transport timeout.
4. **Record** `SENT` with `sentAt`, or on failure set `PENDING` with `nextAttemptAt` after 1, 5, 15, then 60 minutes. After the fifth failed attempt the row becomes `FAILED`.

Right after the triggering transaction commits, the API dispatches that event's non-batched rows in the background. The response never waits for email and a send failure never changes it.

Delivery is at least once. A duplicate is possible if the SMTP server accepts a message and the worker loses the acknowledgement or the ability to record `SENT` before the lease is reclaimed.

### 3.4 Sweep script

`pnpm --filter @pinforth/api notifications:send`, run by the production scheduler every 5 minutes next to `attachments:cleanup` (more often is safe). Each run:

- sends due `PENDING` rows and reclaims expired `SENDING` leases, up to 100 rows;
- sends ready feedback batches (section 4);
- deletes `SENT`, `SKIPPED` and `FAILED` rows older than 30 days.

Overlapping runs are safe. A run exits non-zero if any send in it failed, so the scheduler can alert.

## 4. Feedback batching

`GUEST_FEEDBACK` rows are never dispatched in-process. The sweep groups fresh `PENDING` rows by `(recipientUserId, batchKey)` and sends a group when its newest row is at least 2 minutes old or its oldest is at least 15 minutes old. One email lists up to 20 reports and says how many more there are. Rows included in the email are marked `SENT` together or retried together after a failure. Fresh reports retain their own batching window while earlier reports back off.

Worst-case delay is about 20 minutes (15-minute cap plus one sweep interval).

## 5. Email content

All emails use `renderEmail` (escaped text and HTML), the configured `MAIL_FROM`, and end with "Manage email notifications: `APP_URL/account#email-notifications`". Guest-written text is untrusted: it is escaped and cut to the lengths below, never used in the subject except for issue titles cut to 80 characters.

| Kind | Subject | Body | Button |
| --- | --- | --- | --- |
| `APPROVAL_DECIDED` | `{Project}: {deployment label} approved` or `… changes requested`, with `(recorded on behalf)` for team recordings | Approver confirmed name, decision, time, note (first 500 characters). For on-behalf decisions, includes the recorder and method. | `APP_URL/w/{orgSlug}/projects/{projectSlug}/release/requests/{requestId}` |
| `GUEST_FEEDBACK` | `{Project}: {n} new report(s) from {reviewer}` | Round name, then `#number title` for each report | Each title links to `…/issues/{number}`; button opens `…/issues` |
| `GUEST_REPLY` | `{Project}: #{number} {title} — reply from {reviewer}` | Reply text (first 1,000 characters) | `…/issues/{number}` |

`{reviewer}` is the reviewer name recorded on the report or reply, else their recorded email, else "A reviewer". A digest spanning multiple reviewers identifies that in the subject and attributes each listed report individually. Team emails exclude internal notes, attachments and capability tokens. Their links point to dashboard pages.

## 6. Notification settings

Mounted at `/api/v1/account/notification-settings`, cookie session required.

| Method | Body | Response |
| --- | --- | --- |
| `GET` | none | 200 `{ settings }` |
| `PATCH` | `{ "APPROVAL_DECIDED"?: boolean, "GUEST_FEEDBACK"?: boolean, "GUEST_REPLY"?: boolean }`, at least one key | 200 `{ settings }` |

`settings` always contains all three kinds, for example `{ "APPROVAL_DECIDED": true, "GUEST_FEEDBACK": false, "GUEST_REPLY": true }`. Settings are per user across all their organizations. `PATCH` requires `X-Pinforth-Expected-Actor` (409 `AUTH_ACTOR_MISMATCH` otherwise) but **not** a verified email, so anyone can always turn emails off. Unknown keys return 400 `VALIDATION_ERROR`. `PATCH` is naturally idempotent. A setting turned off also skips rows already queued and not yet sent.

## 7. Emailing the approval link

### 7.1 Requests

- `POST …/approval-requests` accepts an optional `emailLink: boolean` (default false).
- Both replacement routes (`/:id/link` for one approver and `/:id/approvers/:approverId/link`) accept optional `emailLink` and `clientMutationId`. Reuse the mutation ID on retry. Each keyless call is a new rotation only during the compatibility window. Both routes require a valid key when `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY=true`.

`emailLink` is a delivery choice, not part of the request: **remove it before computing `createPayloadHash`**, so replays match with or without it, and existing stored hashes stay valid.

### 7.2 Behavior

Link emails use a dedicated outbox on the quota attempt records. Issuing a link, reserving quota and inserting the pending delivery commit together. The outbox stores the link encrypted with AES-256-GCM using a separate production key. The API tries delivery after commit, with at most five concurrent sends and a 10-second SMTP deadline per send. Newly issued links and delivery outcomes are returned to the manager. Single-approver responses also keep the top-level fields.

The existing `notifications:send` worker recovers pending work once it is 30 seconds old. Both API and worker verify the current token hash, expiry and open request before claiming a job. A per-approver PostgreSQL advisory lock spans SMTP without an open transaction. A short database fence also blocks invalidation after a session loss. Withdrawal, supersession and replacement never wait for delivery: queued attempts for the old link are cancelled in the same transaction, while an already-claimed SMTP send may finish for a link that transaction has invalidated. Pending deliveries invalidated by those actions, an older replacement or expiry are skipped and their ciphertext is erased. Pending work expires after one hour from reservation. The worker erases expired ciphertext before selecting jobs. A job with an unavailable key ID is deferred for five minutes and can recover when the key returns before expiry. A tagged job that fails authentication with its known key becomes terminal with `AUTHENTICATION_FAILED`, and its ciphertext is erased. Previous untagged jobs are tried with the current and configured previous keys. If none authenticates the payload, the worker defers it with `LEGACY_KEY_UNVERIFIED` until a matching key is restored or the job expires.

A claim erases the ciphertext before SMTP starts. Explicit SMTP rejections are recorded as `FAILED`. A timeout, lost acknowledgement or interrupted claim is recorded as `UNKNOWN` and is never automatically resent. If the original dispatcher subsequently records a definitive outcome, it settles the same attempt without resending. SMTP acceptance can occur before the sender observes a successful acknowledgement. The API reports an unconfirmed send as null, never as `FAILED`; only a definitive terminal failure is reported as `FAILED`. A missing response and unresolved delivery may require a new replacement with a fresh mutation ID. Confirmed and ambiguous attempts both consume quota.

```json
{ "request": { … }, "link": "https://…/approve#token=…", "linkEmail": "SENT" }
```

`linkEmail` is `SENT`, `FAILED` (definitive terminal failures only), `RATE_LIMITED`, or null when no email was requested or the delivery is queued, pending, in progress, skipped or ambiguous. Newly issued links are returned even when delivery fails or is rate-limited. Create replays return `links: []` and null top-level link fields. Keyed replacement replays return `replayed: true`, `link: null`, and `linkEmail: null`. The approval stores a token hash. Only the pending outbox can decrypt the link. Replays cannot return or email it and reserve no email attempts.

The reservation limits are three attempts per request and approver and twenty per organization in a rolling hour. The dispatcher atomically checks and records a separate organization limit of twenty SMTP permits before transport. A permit counts for one hour and fifteen seconds to cover the maximum fifteen-second interval before SMTP can start. The API rechecks that start deadline immediately before invoking transport. Failed and ambiguous starts retain their permits. Deferred jobs become eligible when the oldest counted permit expires. Recovery still ends one hour after reservation. The server reserves an attempt in PostgreSQL before sending. It records the request ID, approver ID, organization ID and time, so limits apply across API instances and failed sends also count. Historical attempts with a sole approver count against that approver's quota. All historical attempts continue to count toward the organization quota while within the rolling window. When reservation capacity is exhausted, the API returns `RATE_LIMITED` with the issued link. When a reserved email waits for dispatch capacity, the job stays pending and the API returns the issued link with `linkEmail: null`.

The email reads "{Organization} asks you to review {Project}, version {deployment label}", includes the team message (first 1,000 characters) and expiry date, and its button is the approval link. It says the link is personal and should not be forwarded. The token never appears in logs; test mail stays in `testOutbox`.

### 7.3 On-behalf notice to the approver

When a manager records a decision on an approver’s behalf, the approver receives a separate notice identifying the decision, recorder and method. The email contains no approval link. These notices have their own quota of three attempts per request per approver and twenty attempts per organization per rolling hour. Failed attempts count. Retries return the existing notice outcome without reserving or sending again. The approval-link quota is independent. See [on-behalf decisions](release-signoff-v1.md#5-decision-recorded-on-the-clients-behalf).

## 8. Errors

Settings use `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, and `409 AUTH_ACTOR_MISMATCH`. SMTP outcomes remain link-level results.

## 9. Tests the backend must include

- Each trigger queues one row per eligible recipient, in the same transaction; a rolled-back action queues nothing; replays queue nothing.
- Recipient fallbacks for `GUEST_FEEDBACK` and `GUEST_REPLY`; de-duplication when the creator is also an admin.
- Skips: removed member, unverified email, turned-off kind (including after queueing), deleted subject.
- Retry backoff, `FAILED` after five attempts, lease reclaim, and two concurrent sweeps never sending the same row.
- Batching: three reports inside the quiet period produce one email; the 15-minute cap sends a still-growing batch.
- Settings: defaults, partial `PATCH`, expected-actor check, unverified user can turn emails off.
- Approval link email: sent once on create and on rotation, not on replay, `createPayloadHash` unchanged by `emailLink`, `FAILED` and `RATE_LIMITED` still return the link, and no token in the database.

## 10. Frontend handover

**Account page (FE-3).** An "Email notifications" section at `#email-notifications` with one switch per kind, labels from shared `notificationKindLabels`. Save each switch as it changes with `PATCH` and the expected-actor header; on failure, put the switch back and show the error.

**Approval form (FE-4).** Add "Email the link to the approver" (unchecked by default) to the create form and to "Replace link". After success, the one-time link panel shows "Emailed to {approverEmail}" for `SENT`, "Couldn't send the email; copy the link instead" for `FAILED`, and "Email limit reached; copy the link instead" for `RATE_LIMITED`. Keep showing the link in every case.

## 11. Rollout

Apply the additive migrations `20261209000000_guest_comment_authorship`, `20261209010000_notification_queue` and `20261209020000_approval_link_email_attempts` with `prisma migrate deploy`, then regenerate Prisma and deploy the API and worker. If Phase 9 migrations are pending, follow the [Phase 9 maintenance window](release-signoff-v1.md#10-rollout) before running `prisma migrate deploy`. Run `pnpm --filter @pinforth/api notifications:send` every five minutes alongside `attachments:cleanup`. Set the same `APP_URL`, `MAIL_FROM`, SMTP configuration, and `APPROVAL_LINK_EMAIL_KEY` for the worker and API. Set `APPROVAL_DELIVERY_DATABASE_URL` to a direct or verified session-pooled endpoint for the same database and declare `APPROVAL_DELIVERY_DATABASE_MODE=direct` or `session`. Transaction pooling is unsupported. PgBouncer must run a lock-clearing reset such as `DISCARD ALL` after client disconnects. `DEALLOCATE ALL` alone leaves advisory locks intact. The API verifies unlock on the same session and destroys the client when ownership is uncertain. Unlock failures emit a structured `approval_delivery_unlock_failed` warning without changing a committed delivery outcome. In session mode, use a dedicated PostgreSQL login role for delivery. The API compares the actual backend `session_user` and database to Prisma before using the lock connection. A different URL alone does not isolate backend pools. Before dispatch, the API also verifies that the delivery connection contends on a fresh advisory lock held by Prisma. Matching database names alone do not pass this check. Lock, unlock and delivery identity queries each have a three-second deadline independent of SMTP. Verify distinct `(database, user)` entries in `SHOW POOLS`. Reserve capacity for Prisma claims and finalization separately from delivery sessions. Each API or worker process can open up to ten delivery connections, while each SMTP batch can use five concurrently. Size per-role pools and database-wide caps for replica count and overlapping worker runs. Keep previous encryption keys in `APPROVAL_LINK_EMAIL_PREVIOUS_KEYS` until their pending jobs have drained or expired. Local SMTP defaults target Mailpit, where delivered messages can be inspected without sending them to real inboxes. Production requires a real SMTP server.
