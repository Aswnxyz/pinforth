# Pinforth API Contract: Client Experience (v1)

**Status:** Deferred design proposal
**Date:** 2026-12-25
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/client-reviewers.ts`
**Extends:** [guest-feedback-v1](guest-feedback-v1.md), [client-progress-v1](client-progress-v1.md), [attachments-v1](attachments-v1.md), [notifications-v1](notifications-v1.md), [verification-v1](verification-v1.md)

This contract has two phases:

- **Phase 12a** is deferred. Phase 11 and its pilot use the existing round-scoped guest link and widget session flow. See [production-launch-v1](production-launch-v1.md) and the [guest feedback contract](guest-feedback-v1.md).
- **Selected-area screenshots (former Phase 12b part A)** are included in the Phase 11 widget. Phase 12b parts B and C remain proposals informed by the pilot.

`P` = `/api/v1/organizations/:orgId/projects/:projectSlug`.

## 1. Purpose

Pinforth exists so clients can test the sites built for them and report problems the moment they see them, usually on a phone. Today a client needs a fresh link for every review round, the link expires after 7 days, the widget session lasts 4 hours in one tab, and a report asks for a title, type and priority.

**After phase 12a:**

1. A client is invited **once per project**. Pinforth emails the invite.
2. Each device **stays signed in for 30 days**. Opening the staging site shows the Feedback button; no link is needed again.
3. A report is **one box**: tap the problem (or "Whole page"), say what's wrong, optionally add a photo, send.
4. The team can **see that the widget is working** on each site, and a client never lands on a closed review by accident.

**Phase 11 widget:** an offered selected-area screenshot of the picked element's visible pixels, with the selection marked (A). **Phase 12b candidates:** console errors and failed requests attached for the team (B), and fix confirmation with client emails (C).

Clients never install anything, create an account or set a password. The agency adds the widget script to the staging site once, as today.

---

## 2. Decisions

| # | Phase | Decision | Why |
|---|---|---|---|
| D1 | 12a | Clients are **project reviewers**: a name and an email on a project, added by owners and admins. No account, no password | The client's whole setup is opening one email |
| D2 | 12a | The **invite link is reusable on every device** until the team resends it (which replaces it) or removes the reviewer. A client who lost it can ask for a new one by email from the review page | Clients use a phone and a laptop; links get lost |
| D3 | 12a | A **device session lasts 30 days**, extended on use (at most once a day), never beyond 90 days from sign-in. It is kept in that site's `localStorage`, bound to the environment's origin, and revocable by the team and by the client | Phone browsers drop background tabs, so the 4-hour, one-tab session is the biggest daily friction |
| D4 | 12a | **Review rounds stay a team tool.** A report goes to the newest `ACTIVE` round of the session's environment. With none, the widget says reviews are paused and keeps the draft (409 `REVIEW_PAUSED`). Clients never see rounds | The team still controls when feedback is accepted, without new links per round |
| D5 | 12a | **The report is one box**, "What's wrong?". The API derives the title; type and priority default to `BUG` and `MEDIUM` for the team to triage. Element picking and attaching images by hand stay | Classifying is the team's job |
| D6 | 12a | **Widget install check.** When the script loads, it tells Pinforth it is there (at most once every 6 hours per browser, no visitor data). Each environment shows when the widget was last seen, and inviting a client warns when it hasn't been | Otherwise nothing tells the team the script is missing or blocked, and a client simply sees no Feedback button |
| D7 | 12a | **Inviting a client opens the review.** For each environment chosen in the invite form that has no `ACTIVE` round, a round named "Client review" is opened. Teams can still close rounds on purpose | Clients otherwise hit "reviews are paused" because nobody opened a round |
| D8 | 12a | **The invite email is sent immediately.** If sending fails, the team sees `FAILED` and can resend or share the link shown once. No email outbox in 12a | Keeps 12a small; the outbox arrives with part C if needed |
| D9 | 12a | **The widget records how long each report took to write** (`composeMs`), for the team and the pilot | The pilot measures time to report |
| D10 | 12a | **One-off review links stay** (`GuestAccessLink`, unchanged) as the fallback for people who shouldn't be added as reviewers | No existing flow breaks |
| D11 | 12a | **Websites only.** Native iOS and Android apps are out of scope | Confirmed by the product owner |
| D12 | 12b | **Each 12b part needs a pilot signal** (§5) and its own go-ahead | Build what clients and developers actually need, not what we assume |
| D13 | 11 | **Selected-area screenshots** capture the selected element's actual visible browser pixels after a deliberate pick and explicit capture click. Protected content blocks capture. The reviewer can disable screenshot offers, remove or retake the image, and still report with or without manual attachments. | Optional evidence keeps issue reporting quick |
| D14 | 12b-B | **Console errors and failed requests** (last 20, last 10 minutes): messages, file positions, method, origin and path, status. No bodies, no query strings, secrets redacted on both sides. Shown to the team and to coding agents (redacted), never to AI suggestions or the client | Fewer follow-up questions for developers |
| D15 | 12b-C | **Fix confirmation** is asked when an issue becomes `VERIFIED`. "Works now" or "Still broken" (with an optional note) **never changes the status automatically**; the team is notified and decides. "Fixes ready to check" and "the team replied" emails are batched, with one-click unsubscribe | Keeps the verification lifecycle and the QA-only rule intact |
| D16 | — | Sign-in from the widget for anyone visiting the site, a client portal, screen recording, a browser extension and native-app SDKs are **out of scope** (backup ideas in §7) | Keep to what removes the most friction |

---

## 3. Deferred Phase 12a design

### 3.1 Data model

All migrations are additive and guarded. Two columns and one link purpose are created now but only used by part C, so C needs no change to these tables.

**`ProjectReviewer`**

| Field | Rules |
|---|---|
| `id` | UUID |
| `projectId` | FK `Project`, cascade |
| `email` | Stored trimmed and lowercased, max 320. Unique per project |
| `name` | Optional, max 160 |
| `invitedById` | FK `User`, SET NULL |
| `invitedAt`, `lastSeenAt` | `lastSeenAt` set on a successful widget request, at most once an hour |
| `emailUpdatesOptOutAt` | Nullable. Unused until part C |
| `removedAt` | Soft removal keeps attribution. Adding the same email again reactivates the row |

**`ReviewerLink`**

| Field | Rules |
|---|---|
| `id`, `reviewerId` | FK `ProjectReviewer`, cascade |
| `tokenHash` | SHA-256 of `pf_rl_…` (24 random bytes, base64url). Unique |
| `purpose` | `INVITE` (no expiry; one live per reviewer). `EMAIL` (expires after 14 days) is only issued by part C |
| `issueId` | Optional FK `Issue`, SET NULL. Used by part C |
| `expiresAt`, `revokedAt`, `createdAt` | Resending the invite revokes the previous `INVITE` link. Removing the reviewer revokes all |

**`ReviewerHandoffCode`**: `reviewerId`, `environmentId` (FKs, cascade), `codeHash` (SHA-256 of `pf_rh_…`, unique; single use, 10 minutes, like guest handoff codes), `expiresAt`, `usedAt`.

**`ReviewerSession`**

| Field | Rules |
|---|---|
| `reviewerId`, `environmentId` | FKs, cascade |
| `tokenHash` | SHA-256 of `pf_rs_…`. Unique |
| `expiresAt` | 30 days from sign-in, extended to `min(now + 30 days, absoluteExpiresAt)` when `lastUsedAt` is over a day old |
| `absoluteExpiresAt` | 90 days from sign-in |
| `lastUsedAt`, `revokedAt`, `userAgent` (512), `ipAddress` (45), `createdAt` | |

**Changes to existing tables**
- `Issue.reviewerId`: FK `ProjectReviewer`, SET NULL, unique with `clientMutationId`. A reviewer's report also fills the existing `guestName`, `guestEmail` (snapshots), `source = WIDGET` and `reviewRoundId` (D4); `guestLinkId` stays null.
- `IssueComment.reviewerId`: FK, SET NULL, unique with `clientMutationId`. Reviewer replies use `authorKind = GUEST` with the same snapshots.
- `Attachment.reviewerSessionId`: FK, SET NULL, alongside `guestSessionId`.
- `Environment.widgetLastSeenAt` (nullable) and `widgetVersion` (max 20): updated by the install check, at most once every 5 minutes per environment.

### 3.2 Team API

Reads: any project member. Writes: owners and admins (same rule as review rounds). Team writes send `X-Pinforth-Expected-Actor`.

| Method and path | Request | Response |
|---|---|---|
| `GET P/reviewers` | | 200 `{ reviewers: ReviewerSummary[] }`, active first, then removed |
| `POST P/reviewers` | `{ email, name?, openEnvironmentIds? }` | 201 `ReviewerInviteResult`. 409 `REVIEWER_EXISTS` if already active. A removed email is reactivated with a new invite. Each listed environment (same project, max 10, else 400) without an `ACTIVE` round gets one named "Client review" in the same transaction (D7) |
| `POST P/reviewers/:id/invite` | `{}` | 200 `ReviewerInviteResult`. Replaces the invite link and emails it |
| `POST P/reviewers/:id/sign-out` | `{}` | 200 `{ reviewer }`. Revokes every device session |
| `DELETE P/reviewers/:id` | | 204. Revokes sessions and links; keeps attribution |

- `ReviewerSummary`: `id`, `email`, `name`, `status` (`INVITED` until the first device signs in, then `ACTIVE`; `REMOVED`), `invitedAt`, `lastSeenAt`, `activeDevices`, `emailUpdates` (always `true` until part C).
- `ReviewerInviteResult`: `{ reviewer, inviteUrl, emailStatus, openedRounds }`.
  - `inviteUrl` (`https://app.<domain>/review#invite=pf_rl_…`) is returned once, so the team can also share it another way.
  - `emailStatus` is `SENT`, `FAILED` or `RATE_LIMITED`.
  - `openedRounds` lists `{ id, environmentId, name }` for rounds this request opened.
- Invite emails: at most 5 per reviewer and 50 per organization per rolling hour. `RATE_LIMITED` still returns the link.
- Project and environment reads gain `widget: { lastSeenAt, version } | null` per environment (D6).

### 3.3 Client sign-in (public)

| Method and path | Request | Response |
|---|---|---|
| `POST /api/v1/guest/reviewers/open` | `{ token }` (a `pf_rl_` link) | 200 `ReviewerLanding`: reviewer name, project name, the environments with an `ACTIVE` round (`id`, `name`, `url`), and `target: null` (set only by part C links). 401 for an unknown, revoked or expired link |
| `POST /api/v1/guest/reviewers/handoff` | `{ token, environmentId, path? }` | 200 `{ siteUrl, expiresAt }`: the environment URL plus `path` (same origin only) and `#pf_handoff=pf_rh_…`. 409 `REVIEW_PAUSED` if the environment has no active round |
| `POST /api/v1/guest/reviewers/link-request` | `{ email }` | 202 `{ sent: true }` always. For each active reviewer row with that email, emails a new invite link (replacing the old one; device sessions are unaffected). At most 3 per email and 20 per IP per hour |

The review page (`/review`) reads `#invite=`, removes it from the address bar, calls `open`, and continues to the site straight away when there is one environment. With several, it lists them. An unusable link shows "Email me a new link".

### 3.4 Widget API

Reviewer sessions use `Authorization: Bearer pf_rs_…` and the same origin enforcement as guest sessions. Guest-link sessions (`pf_ws_…`) keep working unchanged.

| Method and path | Change |
|---|---|
| `POST /widget/sessions/exchange` | Also accepts `pf_rh_` codes. Response gains `kind` (`GUEST` or `REVIEWER`) and, for reviewers, `reviewRound: null` and `expiresAt` 30 days out |
| `POST /widget/issues` | Accepts reviewer sessions (D4 picks the round). **`title` becomes optional**: without it, `description` is required and the title is its first line, cut at a word boundary to 120 characters (or "Feedback on {page path}"). `type` and `priority` stay optional with their defaults, so the current widget keeps working |
| `context.composeMs` | Optional integer, 0 to 3,600,000: milliseconds from tapping Feedback to sending (D9). Team-only |
| `GET /widget/reports`, `GET /widget/reports/:number`, `POST /widget/reports/:number/comments`, uploads | Accept reviewer sessions. A reviewer sees **all of their own reports in the project**, across rounds and environments |
| `POST /widget/seen` | No auth. `{ version? }`. Always 204. The API matches the request `Origin` to environment URLs and updates `widgetLastSeenAt` (D6). Stores no IP, cookie or visitor data. Rate-limited per IP. A forged `Origin` can only mark an environment as seen, which is display-only |
| `DELETE /widget/sessions/current` | 204. Signs this device out |

Rate limits: the existing per-IP and per-session widget limits apply per reviewer session, plus 30 reports per reviewer per hour.

### 3.5 Backend tasks

**BE-1. Reviewers, links and sessions** (§3.1, §3.2, §3.3, §3.4 exchange, report scope and sign-out)
- **Tests:**
  - **Invite links:** an invite link works on two devices; resend breaks the old link but not existing sessions.
  - **Removal:** removing a reviewer ends their sessions on the next request.
  - **Session lifetime:** a session extends only after a day and never past 90 days, and requests from the wrong origin are refused.
  - **Reports:** `REVIEW_PAUSED` with no active round; reports land in the newest active round; a reviewer sees all of their own reports in the project and no one else's.
  - **Link requests:** a request for an unknown email still returns 202 and sends nothing.
  - **Opening rounds (D7):** inviting with an environment that has no active round opens one; an environment that already has one is left alone; another project's environment is a 400.
  - **Invite email failure:** returns `FAILED` with the link, and the reviewer is still created.

**BE-2. One-box reports and timing** (§3.4 issues, `composeMs`)
- **Tests:**
  - **Title:** derived from the first line, falling back to the page path when there's no text.
  - **Old widget:** the current widget payload is still accepted.
  - **`composeMs`:** stored in the context; out-of-range values are a 400.

**BE-3. Widget install check** (D6, §3.4 `POST /widget/seen`)
- Origin matching uses the stored environment URL's origin. An unknown origin returns 204 and writes nothing. Updates are skipped when `widgetLastSeenAt` is under 5 minutes old.
- **Tests:**
  - **Recording:** a known origin updates `widgetLastSeenAt` and `widgetVersion`; an unknown origin and a missing `Origin` change nothing.
  - **Throttling:** a second ping within 5 minutes writes nothing.
  - **Privacy:** no IP or user agent is stored.
  - **Reads:** the project read returns the widget status per environment.

**BE-4. Contracts and docs**
- [guest-feedback-v1](guest-feedback-v1.md): reviewer sessions, the optional title and `composeMs`.
- README: a short "Inviting clients" section.

### 3.6 Frontend tasks

**FE-1. Clients page** (web): project → Clients.
- **Adding:** add a client by email (and optional name), and choose the environments to open for review. Environments with an active round are pre-selected; with none, the first environment with a URL is.
- **Widget status:** each environment shows "Widget active, last seen …" or "Widget not detected yet". Inviting to an environment where it isn't detected asks for confirmation and links to the install card.
- **The list:** shows status, last seen and devices.
- **Actions:** "Resend invite" (shows the link once with a copy button), "Sign out devices" and "Remove", each with a confirmation. A failed invite email says so and shows the link.
- **Warning:** a notice when no environment has an active review round.
- **Install card:** the project's widget install card shows the same status per environment.

**FE-2. Review page** (web): `/review` handles `#invite=`.
- **Choosing a site:** straight through when there's one environment; a picker when there are several.
- **Lost links:** "Email me a new link" for an unusable link.

**FE-3. Widget session and launcher** (`packages/widget`)
- **Storage:** reviewer sessions in `localStorage` for that site; guest-link sessions stay in `sessionStorage`.
- **On load:** the Feedback button shows whenever a stored session exists; a 401 clears it and hides the button.
- **Install check:** sends `POST /widget/seen` with its version at most once every 6 hours per browser (timestamp in `localStorage`), for every visitor, signed in or not. Failures are ignored.
- **Menu:** "Sign out on this device".

**FE-4. One-box report** (widget)
- **The flow:** Feedback → "Tap the problem" (or "Whole page") → "What's wrong?" → optional "Add photo" (on phones this opens the camera or photo library; pasting still works on desktop) → Send.
- The title, type and priority fields are removed.
- **Drafts:** kept if sending fails or reviews are paused.
- **Timing:** `context.composeMs` is measured from tapping Feedback to Send.

**FE-5. Mobile layout** (widget): below 640px the panel is a bottom sheet, with 44px touch targets and safe-area insets. The launcher sits clear of the site's own bottom navigation, and nothing blocks page scrolling while the panel is closed.

**Tests:**
- **Sessions:** the widget keeps a reviewer session across reloads and drops it on 401; one-off guest links still work.
- **Install check:** the ping is sent at most once in 6 hours and never blocks the page.
- **Report:** one box sends a report; a paused review keeps the draft.
- **Team page:** the Clients page actions call the right endpoints.

### 3.7 Order and done when

| Step | Backend | Frontend |
|---|---|---|
| 1 | BE-1, BE-3 | FE-1, FE-2, FE-3 |
| 2 | BE-2 | FE-4, FE-5 |
| 3 | BE-4 | |

- `/widget/v1.js` is updated in place and handles both session kinds, so sites need no change.
- **Done when:** a client invited by email can, on a phone, open the invite, report a problem in one box, and come back the next day without a link. The team sees the widget as active on the environment. All tasks are merged with CI green and an independent review is clean. This describes completion of the deferred proposal. The Phase 11 pilot can start independently.

---

## 4. Selected-area screenshots in Phase 11 (D13)

- Load a separate integrity-checked capture script on the first eligible element selection, in browsers that support it (desktop Chromium). Elsewhere screenshots aren't offered. Keep the core within 30 KB gzipped and the capture script within 12 KB gzipped.
- Capture one browser-visible frame only after the reviewer picks an element and explicitly clicks **Capture selected area**. The browser initially grants a tab capture stream; Pinforth requests browser Region Capture (`CropTarget.fromElement` + `track.cropTo`) for the selected element, validates that source before cropping and extracting, rejects other tabs, monitors, windows, applications, audio and additional tracks, extracts only one successfully cropped frame, and stops every track immediately. Pinforth never reads, configures or resets host-page Capture Handle settings and does not rely on Capture Handle inspection; wrong-tab capture is rejected by native Region Capture crop failure. Keep the PNG local until Send.
- Fail closed when detectable private, form, editable or text-security content could intersect the selection. Protection covers whole `data-pinforth-private` subtrees through composed content: DOM children, open shadow roots, slotted nodes, `display: contents` wrappers, positioned/fixed descendants of off-crop ancestors, and generated pseudo-elements on protected elements that could paint inside the selection. Overlapping embedded documents (iframes, `object`, `embed`) block capture too. Revalidate before prompting, after permission resolves and the widget is hidden, before cropping, before each frame extraction attempt, and after extraction/stream stop before accepting the image. Discard the frame if the selection's layout or contents change, if private or embedded content changes anywhere, or if the frame doesn't match the selection's shape; changes elsewhere on the page are fine. Also refuse capture if the safety scan exceeds its node/time budget. Never fall back to DOM reconstruction or placeholders. Closed shadow roots cannot be inspected by page script; capture only their visible pixels and rely on the preview before Send. Notify the reviewer for denied permission, wrong sources, non-visible selections, changed pages and partial viewport crops.
- Form fields can be picked and reported, because reports carry no text or values, but they are never captured.
- A pick is recorded when it is made. Later page changes never discard it; at most they end the screenshot offer.
- Show a preview and support removal, retaking and disabling. Capture failure leaves issue submission and manual attachments available. Whole-page reporting never captures.
- Use the existing attachments API and issue attachment IDs. The selection outline is part of the captured image. The existing issue context and dashboard need no screenshot-specific fields.
- See [widget installation and privacy](../../packages/widget/README.md).

---

## 5. Phase 12b: decided by the pilot

After the pilot debrief, each part below is either approved, changed or dropped. The signals come from production-launch-v1 §9.

| Part | Build it if |
|---|---|
| **B. Console and network details** | 25% or more of reports needed a follow-up question, or developers say they lacked technical detail |
| **C. Fix confirmation and client emails** | Clients ask (in any channel) whether their bugs were fixed, the team has to chase confirmations, or clients say they didn't know what happened to their reports |

### 5.1 Part B: console and network details (D14)

- **API:** `context.logs`, up to 20 `WidgetLogEntry` (shared schema): `kind` (`error`, `rejection`, `console`, `request`), `message` (300), `source` (300), `at`, and for requests `{ method, url, status, durationMs }` with `url` limited to origin and path. The API redacts every string with the shared credential and email patterns before storing.
- **BE-6:** accept, redact and store `logs`; include them in MCP issue output through the agent redaction; keep them out of the AI input allowlist. **Tests:** more than 20 entries is a 400; a query string in a log URL is a 400; a token in a message is stored redacted; logs appear in MCP output and never in AI input.
- **FE-8. Log collector** (widget, from script load): `console.error`, uncaught errors, unhandled rejections, and failed `fetch` and XHR requests (status 400 or above, or a network error), excluding Pinforth's own calls. A ring buffer of 20, dropped after 10 minutes. Query strings stripped and tokens redacted before storing in memory. No request or response bodies.
- **FE-9:** issue detail gains a "Console & network" section.
- **Before it ships:** the privacy policy mentions console errors and request addresses.

### 5.2 Part C: fix confirmation and client emails (D15)

- **Data:**
  - `ClientFixResponse`: `id`, `issueId` (cascade), `reviewerId` (SET NULL), `result` (`WORKS` or `STILL_BROKEN`), `note` (max 2,000), `clientMutationId` (unique with `reviewerId`), `createdAt`. The newest row is the current answer.
  - New enum values in their own migration, applied first: `IssueActivityType` `CLIENT_CONFIRMED_FIX` and `CLIENT_REPORTED_STILL_BROKEN`; notification kind `CLIENT_FIX_RESPONSE` (to the team, same recipients and opt-out as `GUEST_REPLY`).
  - A reviewer email outbox, sent by `notifications:send` with the existing retry and quota rules. Invites move onto it, keeping their immediate send.
- **API:**
  - Report summary and detail gain `fixCheck: { asked, response }`. `asked` is true once the issue is `VERIFIED` or closed `RESOLVED`.
  - `POST /widget/reports/:number/fix-response` `{ result, note?, clientMutationId }`: 201 `{ fixCheck }`; 409 `FIX_NOT_READY` before `asked`; a replay returns the stored answer.
  - `clientProgressStateSchema` gains `STILL_BROKEN_REPORTED` ("You said it's still broken; the team has been told"), shown until the issue changes status again.
  - `PATCH /widget/me` `{ emailUpdates }` and `POST /api/v1/guest/reviewers/unsubscribe` `{ token }`.
  - Emails link to `/review#link=pf_rl_…` with a fresh `EMAIL` link; `open` returns `target` for them.
  - `GET P/issues` gains `clientResponse=STILL_BROKEN`; issue detail gains `clientFixResponse: { result, note, createdAt, reviewer: { name } } | null`.
- **BE-7. Fix confirmation.** **Tests:** 409 before `VERIFIED`; the status is unchanged after `STILL_BROKEN`; the activity event and notification are created; a replay returns the same answer; the progress override clears on the next status change; the filter returns the issue.
- **BE-8. Client emails:** "N fixes ready to check" (each linking to its page) and "The team replied" (public comments on their reports), batched per reviewer per run, with `List-Unsubscribe` and `List-Unsubscribe-Post` headers. Nothing goes to removed or opted-out reviewers; opting out never blocks an explicit invite. **Tests:** two fixes produce one email; unsubscribe stops both kinds; the email link opens the right page.
- **FE-10. Fix check** (widget): a "Please check" badge on ready, unanswered reports; "Works now" or "Still broken" with an optional note; the new progress label; an "Email me updates" menu toggle.
- **FE-11. Team signals** (web): the fix response banner on issue detail; a "Client says still broken" filter and badge in the issue list.
- **FE-12. Links and unsubscribe** (web): `/review` handles `#link=` and goes straight to the target; `/review/unsubscribe` confirms.

**BE-9. 12b docs:** for each part that ships, update [guest-feedback-v1](guest-feedback-v1.md) (logs), [client-progress-v1](client-progress-v1.md) (new state), [notifications-v1](notifications-v1.md) (reviewer emails, new kind) and [agent-access-v1](agent-access-v1.md) (logs in issue output).

Each 12b part ships as its own backend and frontend PRs, with CI green and an independent review.

---

## 6. Rollout

- 12a migrations are additive. Part C adds its enum values in a separate migration before the one that uses them.
- `/widget/v1.js` is updated in place and stays backward compatible; existing one-off links keep working throughout.

---

## 7. Backup ideas (not planned)

Kept for later, if clients need more than invite links and remembered devices:
- A client home page with email-code sign-in, listing projects and reviews.
- A "Leave feedback" button for anyone on a staging site, with email-code sign-in for allowed emails.
- A browser extension for sites where the script can't be added (mainly for the agency's own team, on desktop).
- Screen and voice recording.
