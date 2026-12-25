# Pinforth API Contract: Client Experience (v1)

**Status:** Planned
**Date:** 2026-12-25
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/client-reviewers.ts`
**Extends:** [guest-feedback-v1](guest-feedback-v1.md), [client-progress-v1](client-progress-v1.md), [attachments-v1](attachments-v1.md), [notifications-v1](notifications-v1.md), [verification-v1](verification-v1.md)
**Ships:** before launch, alongside [production-launch-v1](production-launch-v1.md). The launch waits for this phase.

`P` = `/api/v1/organizations/:orgId/projects/:projectSlug`.

## 1. Purpose

Pinforth exists so clients can test the sites built for them and report problems the moment they see them, usually on a phone. Today a client needs a fresh link for every review round, the link expires after 7 days, the widget session lasts 4 hours in one tab, and a report asks for a title, type and priority plus a screenshot taken and attached by hand.

After this phase:

1. A client is invited **once per project**. Pinforth emails the invite.
2. Each device **stays signed in for 30 days**. Opening the staging site shows the Feedback button; no link is needed again.
3. A report is **one box and a tap**: tap the problem, the screen is captured with the spot marked, type one line, send.
4. **Technical details are captured automatically**, including recent console errors and failed requests, for the team only.
5. When a fix is checked, the client is **asked to confirm** it with one tap.
6. The team can **see that the widget is working** on each site, and a client never lands on a closed review by accident.

Clients never install anything, create an account or set a password. The agency adds the widget script to the staging site once, as today.

---

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Clients are **project reviewers**: a name and an email on a project, added by owners and admins. No account, no password | The client's whole setup is opening one email |
| D2 | The **invite link is reusable on every device** until the team resends it (which replaces it) or removes the reviewer. A client who lost it can ask for a new one by email from the review page | Clients use a phone and a laptop; links get lost |
| D3 | A **device session lasts 30 days**, extended on use (at most once a day), never beyond 90 days from sign-in. It is kept in that site's `localStorage`, bound to the environment's origin, and revocable by the team and by the client | Removes the 4-hour, one-tab limit, the biggest daily friction |
| D4 | **Review rounds stay a team tool.** A report goes to the newest `ACTIVE` round of the session's environment. With none, the widget says reviews are paused and keeps the draft (409 `REVIEW_PAUSED`). Clients never see rounds | The team still controls when feedback is accepted, without new links per round |
| D5 | **The report is one box**, "What's wrong?". The API derives the title; type and priority default to `BUG` and `MEDIUM` for the team to triage | Classifying is the team's job |
| D6 | **The screenshot is drawn from the page content**, not a screen capture. It loads only when Feedback is tapped. The tapped spot is drawn into the image. Password, payment-card and one-time-code fields are masked. The client sees it and can remove or retake it; attaching images by hand stays | Browsers can't silently capture the screen, and permission-based capture is desktop-only |
| D7 | **Console errors and failed requests** (last 20, last 10 minutes) are sent with a report: messages, file positions, method, origin and path, status. No bodies, no query strings, secrets redacted on both sides. Shown to the team and to coding agents (redacted), never to AI suggestions or the client | Developers get what they need without asking the client |
| D8 | **Fix confirmation** is asked when an issue becomes `VERIFIED`. "Works now" or "Still broken" (with an optional note) **never changes the status automatically**; the team is notified and decides | Keeps the verification lifecycle and the QA-only rule from phase 10 intact |
| D9 | **Client emails:** the invite (sent immediately when the team sends it), and "fixes ready to check" and "the team replied" (batched per worker run). The last two have one-click unsubscribe | Clients learn about progress without opening the site; email volume stays low |
| D10 | **One-off review links stay** (`GuestAccessLink`, unchanged) as the fallback for people who shouldn't be added as reviewers | No existing flow breaks |
| D11 | Sign-in from the widget for anyone visiting the site, a client portal, screen recording, a browser extension and native-app SDKs are **out of scope** (see the backup ideas in §10) | Keep this phase to what removes the most friction |
| D12 | **Widget install check.** When the script loads on any page, it tells Pinforth it is there (at most once every 6 hours per browser, no visitor data). Each environment shows when the widget was last seen, and inviting a client warns when it hasn't been | Today nothing tells the team the script is missing or blocked, and a client would simply see no Feedback button |
| D13 | **Inviting a client opens the review.** The invite form lists the project's environments; for each one chosen that has no `ACTIVE` round, a round named "Client review" is opened. Teams can still close rounds on purpose | Clients otherwise hit "reviews are paused" because nobody opened a round |
| D14 | **Websites only.** Native iOS and Android apps are out of scope | Confirmed by the product owner: clients test websites and web apps |
| D15 | **A pilot gates the launch** ([production-launch-v1](production-launch-v1.md) §9). The widget records how long each report took to write, for the team | The design is reasoning until real clients use it |

---

## 3. Data model

All migrations are additive and guarded. The new enum values (§3.6) are in their own migration, applied before the migration that uses them.

### 3.1 `ProjectReviewer`

| Field | Rules |
|---|---|
| `id` | UUID |
| `projectId` | FK `Project`, cascade |
| `email` | Stored trimmed and lowercased, max 320. Unique per project |
| `name` | Optional, max 160 |
| `invitedById` | FK `User`, SET NULL |
| `invitedAt`, `lastSeenAt` | `lastSeenAt` set on a successful widget request, at most once an hour |
| `emailUpdatesOptOutAt` | Set by unsubscribe; cleared when the client turns updates back on |
| `removedAt` | Soft removal keeps attribution. Adding the same email again reactivates the row |

### 3.2 `ReviewerLink`

| Field | Rules |
|---|---|
| `id`, `reviewerId` | FK `ProjectReviewer`, cascade |
| `tokenHash` | SHA-256 of `pf_rl_…` (24 random bytes, base64url). Unique |
| `purpose` | `INVITE` (no expiry; one live per reviewer) or `EMAIL` (expires after 14 days) |
| `issueId` | Optional FK `Issue`, SET NULL: the report an `EMAIL` link opens |
| `expiresAt`, `revokedAt`, `createdAt` | Resending the invite revokes the previous `INVITE` link. Removing the reviewer revokes all |

### 3.3 `ReviewerHandoffCode`

| Field | Rules |
|---|---|
| `reviewerId`, `environmentId` | FKs, cascade |
| `codeHash` | SHA-256 of `pf_rh_…`. Unique. Single use, 10 minutes, like guest handoff codes |
| `expiresAt`, `usedAt` | |

### 3.4 `ReviewerSession`

| Field | Rules |
|---|---|
| `reviewerId`, `environmentId` | FKs, cascade |
| `tokenHash` | SHA-256 of `pf_rs_…`. Unique |
| `expiresAt` | 30 days from sign-in, extended to `min(now + 30 days, absoluteExpiresAt)` when `lastUsedAt` is over a day old |
| `absoluteExpiresAt` | 90 days from sign-in |
| `lastUsedAt`, `revokedAt`, `userAgent` (512), `ipAddress` (45), `createdAt` | |

### 3.5 Changes to existing tables

- `Issue.reviewerId`: FK `ProjectReviewer`, SET NULL, unique with `clientMutationId`. A reviewer's report also fills the existing `guestName`, `guestEmail` (snapshots), `source = WIDGET` and `reviewRoundId` (D4); `guestLinkId` stays null.
- `IssueComment.reviewerId`: FK, SET NULL, unique with `clientMutationId`. Reviewer replies use `authorKind = GUEST` with the same snapshots.
- `Attachment.reviewerSessionId`: FK, SET NULL, alongside `guestSessionId`.
- `Environment.widgetLastSeenAt` (nullable) and `widgetVersion` (max 20): updated by the install check, at most once every 5 minutes per environment.
- `ClientFixResponse` (new): `id`, `issueId` (cascade), `reviewerId` (SET NULL), `result` (`WORKS` | `STILL_BROKEN`), `note` (max 2,000), `clientMutationId` (unique with `reviewerId`), `createdAt`. The newest row is the current answer.
- Reviewer emails: an outbox row per email with the reviewer as recipient, sent by `notifications:send` with the existing retry and quota rules. Invites are sent at once with outbox recovery, like approval-link emails.

### 3.6 New enum values

- `IssueActivityType`: `CLIENT_CONFIRMED_FIX`, `CLIENT_REPORTED_STILL_BROKEN`.
- `notificationKindSchema`: `CLIENT_FIX_RESPONSE` (to the team, same recipients and opt-out as `GUEST_REPLY`).

---

## 4. Team API

Reads: any project member. Writes: owners and admins (same rule as review rounds). Team writes send `X-Pinforth-Expected-Actor`.

| Method and path | Request | Response |
|---|---|---|
| `GET P/reviewers` | | 200 `{ reviewers: ReviewerSummary[] }`, active first, then removed |
| `POST P/reviewers` | `{ email, name?, openEnvironmentIds? }` | 201 `ReviewerInviteResult`. 409 `REVIEWER_EXISTS` if already active. A removed email is reactivated with a new invite. Each listed environment (same project, max 10) without an `ACTIVE` round gets one named "Client review" (D13) |
| `POST P/reviewers/:id/invite` | `{}` | 200 `ReviewerInviteResult`. Replaces the invite link and emails it |
| `POST P/reviewers/:id/sign-out` | `{}` | 200 `{ reviewer }`. Revokes every device session |
| `DELETE P/reviewers/:id` | | 204. Revokes sessions and links; keeps attribution |

- `ReviewerSummary`: `id`, `email`, `name`, `status` (`INVITED` until the first device signs in, then `ACTIVE`; `REMOVED`), `invitedAt`, `lastSeenAt`, `activeDevices`, `emailUpdates`.
- `ReviewerInviteResult`: `{ reviewer, inviteUrl, emailStatus, openedRounds }`, where `openedRounds` lists `{ id, environmentId, name }` for rounds this request opened. `inviteUrl` (`https://app.<domain>/review#invite=pf_rl_…`) is returned once so the team can also share it another way. `emailStatus` is `SENT`, `FAILED` or `RATE_LIMITED`.
- Invite emails: at most 5 per reviewer and 50 per organization per rolling hour (`RATE_LIMITED` still returns the link).
- Project and environment reads gain `widget: { lastSeenAt, version } | null` per environment (D12).
- `GET P/issues` gains `clientResponse=STILL_BROKEN`. Issue detail gains `clientFixResponse: { result, note, createdAt, reviewer: { name } } | null`.

---

## 5. Client sign-in (public)

| Method and path | Request | Response |
|---|---|---|
| `POST /api/v1/guest/reviewers/open` | `{ token }` (a `pf_rl_` link) | 200 `ReviewerLanding`: reviewer name, project name, the environments with an `ACTIVE` round (`id`, `name`, `url`) and `target` (`{ environmentId, path } | null` for an `EMAIL` link about a report). 401 for an unknown, revoked or expired link |
| `POST /api/v1/guest/reviewers/handoff` | `{ token, environmentId, path? }` | 200 `{ siteUrl, expiresAt }`: the environment URL plus `path` (same origin only) and `#pf_handoff=pf_rh_…`. 409 `REVIEW_PAUSED` if the environment has no active round |
| `POST /api/v1/guest/reviewers/link-request` | `{ email }` | 202 `{ sent: true }` always. For each active reviewer row with that email, emails a new invite link (replacing the old one; device sessions are unaffected). At most 3 per email and 20 per IP per hour |
| `POST /api/v1/guest/reviewers/unsubscribe` | `{ token }` (signed, from the email) | 200 `{ unsubscribed: true }`. Sets `emailUpdatesOptOutAt` |

- The review page (`/review`) reads `#invite=` or `#link=`, removes it from the address bar, calls `open`, and continues to the site straight away when there is one environment (or a `target`). With several, it lists them. An unusable link shows "Email me a new link".
- Emails link to `/review#link=pf_rl_…` with a fresh `EMAIL` link, so they work on any device.

---

## 6. Widget API

Reviewer sessions use `Authorization: Bearer pf_rs_…` and the same origin enforcement as guest sessions. Guest-link sessions (`pf_ws_…`) keep working unchanged.

| Method and path | Change |
|---|---|
| `POST /widget/sessions/exchange` | Also accepts `pf_rh_` codes. Response gains `kind` (`GUEST` | `REVIEWER`) and, for reviewers, `reviewRound: null` and `expiresAt` 30 days out |
| `POST /widget/issues` | Accepts reviewer sessions (D4 picks the round). **`title` becomes optional**: without it, `description` is required and the title is its first line, cut at a word boundary to 120 characters (or "Feedback on {page path}"). `type` and `priority` stay optional with their defaults, so the current widget keeps working |
| `context.pin` | Optional `{ x, y }`: the tapped point in viewport CSS pixels |
| `POST /widget/seen` | No auth. `{ version? }`. Always 204. The API matches the request `Origin` to environment URLs and updates `widgetLastSeenAt` (D12). Stores no IP, cookie or visitor data. Rate-limited per IP. A forged `Origin` can only mark an environment as seen, which is display-only |
| `context.composeMs` | Optional integer, 0 to 3,600,000: milliseconds from tapping Feedback to sending (D15). Team-only |
| `context.logs` | Optional, up to 20 `WidgetLogEntry` (shared schema): `kind` (`error`, `rejection`, `console`, `request`), `message` (300), `source` (300), `at`, and for requests `{ method, url, status, durationMs }` with `url` limited to origin and path. The API redacts every string with the shared credential and email patterns before storing |
| `GET /widget/reports`, `GET /widget/reports/:number`, `POST /widget/reports/:number/comments`, uploads | Accept reviewer sessions. A reviewer sees **all of their own reports in the project**, across rounds and environments |
| Report summary and detail | Gain `fixCheck: { asked, response }`. `asked` is true once the issue is `VERIFIED` or closed `RESOLVED`. After `STILL_BROKEN`, `progress` shows `STILL_BROKEN_REPORTED` until the issue changes status again |
| `POST /widget/reports/:number/fix-response` | `{ result, note?, clientMutationId }`. 201 `{ fixCheck }`. 409 `FIX_NOT_READY` before `asked`. A replay returns the stored answer. Adds the activity event and the `CLIENT_FIX_RESPONSE` notification |
| `PATCH /widget/me` | `{ emailUpdates }`. 200 `{ emailUpdates }` |
| `DELETE /widget/sessions/current` | 204. Signs this device out |

`clientProgressStateSchema` gains `STILL_BROKEN_REPORTED`, labelled "You said it's still broken; the team has been told".

Rate limits: the existing per-IP and per-session widget limits apply per reviewer session, plus 30 reports per reviewer per hour.

---

## 7. Backend tasks

**BE-1. Reviewers, links and sessions** (§3.1–3.4, §4, §5, §6 exchange and sign-out)
- **Tests:**
  - **Invite links:** an invite link works on two devices; resend breaks the old link but not existing sessions.
  - **Removal:** removing a reviewer ends their sessions on the next request.
  - **Session lifetime:** a session extends only after a day and never past 90 days, and requests from the wrong origin are refused.
  - **Reports:** `REVIEW_PAUSED` with no active round; reports land in the newest active round.
  - **Link requests:** a request for an unknown email still returns 202 and sends nothing.
  - **Opening rounds (D13):** inviting with an environment that has no active round opens one; an environment that already has one is left alone; another project's environment is a 400.

**BE-2. One-box reports, pin and logs** (§6 issues)
- **Tests:**
  - **Title:** derived from the first line, falling back to the page path when there's no text.
  - **Old widget:** the current widget payload is still accepted.
  - **Logs:** more than 20 entries is a 400, a query string in a log URL is a 400, and a token in a log message is stored redacted.
  - **Who sees logs:** they appear in MCP issue output (redacted) and never in AI input.
  - **`composeMs`:** stored in the context; out-of-range values are a 400.

**BE-3. Fix confirmation** (§3.5, §6 fix-response, §4 filter and detail)
- **Tests:**
  - **When it's allowed:** 409 before `VERIFIED`.
  - **Effects:** the status is unchanged after `STILL_BROKEN`; the activity event and team notification are created; a replay returns the same answer.
  - **Client view:** the progress override clears when the status next changes.
  - **Team list:** the `clientResponse` filter returns the issue.

**BE-4. Client emails** (D9, §3.5 outbox, §5 unsubscribe)
- **Content:** the invite; "N fixes ready to check" (each linking to its page); and "The team replied", for public comments on the reviewer's reports.
- **Delivery:** batched per reviewer per run. `List-Unsubscribe` and `List-Unsubscribe-Post` headers. No email to removed or opted-out reviewers (opting out never blocks an explicit invite).
- **Tests:**
  - **Batching:** two fixes produce one email.
  - **Opt-out:** unsubscribe stops fix and reply emails; a removed reviewer gets nothing.
  - **Links:** the email link opens the right page.

**BE-5. Contracts and docs**
- **Contracts to update:**
  - [guest-feedback-v1](guest-feedback-v1.md): the optional title and the logs;
  - [client-progress-v1](client-progress-v1.md): the new state;
  - [notifications-v1](notifications-v1.md): reviewer emails and the new kind;
  - [agent-access-v1](agent-access-v1.md): logs in issue output.
- **README:** a short "Inviting clients" section.


**BE-6. Widget install check** (D12, §3.5, §6 `POST /widget/seen`)
- Origin matching uses the stored environment URL's origin. An unknown origin returns 204 and writes nothing. Updates are skipped when `widgetLastSeenAt` is under 5 minutes old.
- **Tests:**
  - **Recording:** a known origin updates `widgetLastSeenAt` and `widgetVersion`; an unknown origin and a missing `Origin` change nothing.
  - **Throttling:** a second ping within 5 minutes writes nothing.
  - **Privacy:** no IP or user agent is stored.
  - **Reads:** the project read returns the widget status per environment.

---

## 8. Frontend tasks

**FE-1. Clients page** (team): project → Clients.
- **Adding:** add a client by email (and optional name), and choose the environments to open for review. Environments with an active round are pre-selected; with none, the first environment with a URL is.
- **Widget status:** each environment shows "Widget active, last seen …" or "Widget not detected yet". Inviting to an environment where it isn't detected asks for confirmation and links to the install card.
- **The list:** shows status, last seen and devices.
- **Actions:** "Resend invite" (shows the link once with a copy button), "Sign out devices" and "Remove", each with a confirmation.
- **Warning:** a notice when no environment has an active review round.
- **Install card:** the project's widget install card shows the same status per environment.

**FE-2. Review page and unsubscribe** (web): `/review` handles `#invite=` and `#link=`.
- **Choosing a site:** an environment picker when there are several; straight through when there's one or a target.
- **Lost links:** "Email me a new link" for an unusable link.
- **Unsubscribe:** `/review/unsubscribe` confirms it.

**FE-3. Widget session and launcher**
- **Storage:** reviewer sessions in `localStorage` for that site; guest-link sessions stay in `sessionStorage`.
- **On load:** the Feedback button shows whenever a stored session exists; a 401 clears it and hides the button.
- **Install check:** sends `POST /widget/seen` with its version at most once every 6 hours per browser (timestamp in `localStorage`), for every visitor, signed in or not. Failures are ignored.
- **Menu:** "Email me updates" and "Sign out on this device".

**FE-4. One-tap report**
- **The flow:** Feedback → "Tap the problem" (or "Whole page") → screenshot with the spot marked → "What's wrong?" → Send.
- **The screenshot:** a thumbnail with Remove and Retake, plus "Add image". If capture fails, the form says so and attaching by hand still works.
- **Drafts:** kept if sending fails or reviews are paused.
- **Timing:** `context.composeMs` is measured from tapping Feedback to Send.
- The title, type and priority fields are removed.

**FE-5. Screen capture chunk**
- `/widget/v1-capture.js`, loaded on the first tap of Feedback.
- **What it draws:** the visible viewport only. Masked fields (D6) show as blocks, and the marker is drawn at the pin.
- **Size budget:** the main widget stays within its 30 KB gzipped budget; the capture chunk has a 60 KB gzipped budget, checked by the widget build.
- **Cross-origin images:** shown as placeholders.

**FE-6. Log collector** (widget, starts when the script loads)
- **What it records:** `console.error`, uncaught errors, unhandled rejections, and failed `fetch` and XHR requests (status 400 or above, or a network error). Pinforth's own calls are excluded.
- **Limits:** a ring buffer of 20 entries, dropped after 10 minutes. Query strings and fragments are stripped, and token patterns redacted before storing in memory.
- **Never collected:** request or response bodies.

**FE-7. Fix check in the widget**
- **Badge:** "Please check" on reports where `fixCheck.asked` and no response.
- **Answering:** "Works now" or "Still broken", with an optional note.
- **Labels:** the new progress label shows.

**FE-8. Team views of client signals**
- **Issue detail:**
  - the client fix response banner;
  - a "Console & network" section listing the logs;
  - the pin shown on the screenshot.
- **Issue list:** a "Client says still broken" filter and badge.

**FE-9. Mobile layout** (widget): below 640px the panel is a bottom sheet, with 44px touch targets and safe-area insets. The launcher sits clear of the site's own bottom navigation, and nothing blocks page scrolling while the panel is closed.

**Tests:**
- **Sessions:** the widget keeps a reviewer session across reloads and drops it on 401.
- **Screenshots:** masked fields aren't drawn; capture failure still allows sending.
- **Logs:** they never contain query strings or bodies.
- **Fix check:** the buttons send once and show the answer.
- **Team page:** the Clients page actions call the right endpoints.

---

## 9. Order

| Step | Backend | Frontend | Notes |
|---|---|---|---|
| 1 | BE-1, BE-6 | FE-1, FE-2, FE-3 | Clients can be invited and stay signed in, and the team sees the widget is installed |
| 2 | BE-2 | FE-4, FE-5, FE-6, FE-8 (logs, pin), FE-9 | The one-tap report |
| 3 | BE-3, BE-4 | FE-7, FE-8 (fix response) | Closing the loop |
| 4 | BE-5 | | Docs |

**Rollout:**
- Apply the enum migration before the others.
- `/widget/v1.js` is updated in place and handles both session kinds, so sites need no change.
- Existing one-off links keep working throughout.

---

## 10. Backup ideas (not in this phase)

Kept for later, if clients need more than invite links and remembered devices:
- A client home page with email-code sign-in, listing projects and reviews.
- A "Leave feedback" button for anyone on a staging site, with email-code sign-in for allowed emails.
- A browser extension for sites where the script can't be added.
- Screen and voice recording.

---

## 11. Done when

- A client invited by email can, on a phone, open the invite, report a problem with a marked screenshot in one box, come back the next day without a link, and confirm a fix from the "ready to check" email.
- The team sees the report with console errors, the pin and the client's fix response, and sees the widget as active on the environment.
- The pilot in [production-launch-v1](production-launch-v1.md) §9 meets its targets.
- All tasks above are merged with CI green, and an independent review of this phase is clean.
