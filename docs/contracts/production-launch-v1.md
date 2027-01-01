# Pinforth: Production Launch (v1)

**Status:** Planned
**Date:** 2026-12-24
**Starts after:** the [pre-launch cleanup](pre-launch-cleanup-v1.md) is merged and its re-review (§6) is clean.
**Launch scope:** Phase 11 and its pilot use round-scoped guest review links and the existing widget sessions. [Client experience Phase 12a](client-experience-v1.md) is deferred. Pilot feedback informs future work.
**Extends:** the rollout sections of [attachments-v1](attachments-v1.md), [notifications-v1](notifications-v1.md#11-rollout), [release-signoff-v1](release-signoff-v1.md#10-rollout), [agent-access-v1](agent-access-v1.md#9-rollout), [ai-assist-v1](ai-assist-v1.md#12-rollout) and [team-and-integrations-v1](team-and-integrations-v1.md#9-rollout).

Puts Pinforth into production for real users. The application is feature-complete. This phase adds hosting, a deploy pipeline, the runtime pieces production needs (graceful shutdown, readiness, logs, error tracking, security headers) and a launch checklist.

---

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Launch with AI generation frozen.** The server release gate stays closed in production; lifting it is §6, after launch. Coding-agent access (`/mcp`) is enabled at launch. | The input-safety fix shipped (#75), but the [Phase 8 evaluation](../evaluations/phase-8-ai-evaluation.md#current-release-status) still requires a controlled live validation and explicit approval. The agent-access fixes (pre-launch BE-1, BE-2) have shipped. |
| D2 | **Fresh production database.** The first deploy applies every migration to an empty database, so the [Phase 9 maintenance window](release-signoff-v1.md#10-rollout) does not apply to it. | Nothing is in production yet. |
| D3 | **Every later migration must work with the API version already running** (additive, or expand-then-contract across two releases). A migration that can't gets a contract note and is deployed with a stop, migrate, start window, never a rolling deploy. | Deploys are rolling (§2): the old instance serves until the new one is ready. |
| D4 | **Domains:** `app.<domain>` serves the web app and the widget script (`/widget/v1.js`); `api.<domain>` serves the API and `/mcp`. `COOKIE_DOMAIN=.<domain>`. | Shared login cookie across both, as `.env.example` describes. `<domain>` is chosen at launch. |
| D5 | **Keep the approval-email outbox** with `APPROVAL_DELIVERY_DATABASE_MODE=direct`, and set `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY=true` from day one. | Already built and required by the API in production. There are no old clients that lack stable replacement keys. |
| D6 | **Hosting as in §2.** API, jobs and database on one provider share a private network and one dashboard. | Fewest moving parts; no cross-provider database latency or public database endpoint. |
| D7 | **Content security policy without nonces** (FE-2). | A nonce-based policy forces every page to render dynamically, which conflicts with `cacheComponents`. The policy still blocks framing, plugins, foreign network calls and `<base>` hijacking. |

---

## 2. Hosting

| Part | Service | Settings |
|---|---|---|
| Web app and widget script | **Vercel** (production deploys from `main`) | Build `pnpm build:shared && pnpm build:widget && pnpm build:web` with `NEXT_PUBLIC_API_URL=https://api.<domain>`. Production builds publish only widget bytes committed to the release archive, `packages/widget/releases/` (FE-1) |
| API | **Render** web service from the API Dockerfile (BE-1) | Health check `GET /api/v1/health/ready` (BE-3). Pre-deploy command `pnpm --filter @pinforth/api exec prisma migrate deploy`. Auto-deploy after CI passes on `main`. At least one instance always running |
| Scheduled jobs | **Render** cron jobs from the same image | `notifications:send` and `attachments:cleanup`, each every 5 minutes (`*/5 * * * *`) |
| Database | **Render PostgreSQL** in the same region | A plan with point-in-time recovery. `pg_trgm` available. The API uses the internal URL for both `DATABASE_URL` and `APPROVAL_DELIVERY_DATABASE_URL` (direct mode) |
| Files | **Cloudflare R2** | One private bucket; an API token scoped to Object Read & Write on that bucket only. No public access, no bucket CORS (uploads go through the API) |
| Email | **Postmark** over SMTP | `smtp.postmarkapp.com:587`, STARTTLS (`SMTP_SECURE=false`). SPF, DKIM and DMARC on `<domain>`. `MAIL_FROM="Pinforth <no-reply@<domain>>"` |
| Errors | **Sentry** | One project for the API and jobs, one for the web app |
| Uptime | **Better Stack** | Checks `https://api.<domain>/api/v1/health/ready` and `https://app.<domain>` every minute |

The whole Render setup (service, cron jobs, database, environment groups) is declared in `render.yaml` (BE-6), so it can be recreated from the repository.

---

## 3. Backend

**BE-1. API container**
- A `Dockerfile` at the repository root (or `apps/api/Dockerfile`) that installs with `pnpm install --frozen-lockfile`, builds `@pinforth/shared`, runs `prisma generate`, and starts with `node apps/api/src/server.js` as a non-root user.
- The same image runs both jobs (`pnpm --filter @pinforth/api notifications:send` and `… attachments:cleanup`).
- Only production dependencies and the generated Prisma client end up in the final image. No `.env` is copied in.
- **Tests:** CI builds the image.

**BE-2. Graceful shutdown**
- **Issue:** `server.js` has no signal handling. A deploy or restart cuts off in-flight requests, including approval decisions and email sends.
- **Fix:** on `SIGTERM` or `SIGINT`, stop accepting connections, let in-flight requests finish (25-second limit, then exit), then disconnect `prisma` and end `deliveryPool` (`approval-link-email.service.js:21`). Readiness (BE-3) returns 503 as soon as shutdown starts.
- The jobs finish their current batch before exiting on `SIGTERM`, and keep their existing non-zero exit code on failure.
- **Tests:** a request in flight when `SIGTERM` arrives completes; a new connection after it is refused; both connections are closed.

**BE-3. Readiness check**
- `GET /api/v1/health` stays as the liveness check (process is up, no dependencies).
- New `GET /api/v1/health/ready`: runs `SELECT 1` with a 2-second timeout.
  - Ready: 200 `{ success: true, data: { database: "ok" } }`.
  - Not ready, or shutting down: 503 `{ success: false, code: "NOT_READY" }`. No error details, hostnames or messages in the body.
- Not rate-limited, no auth, `Cache-Control: no-store`.
- **Tests:** 200 with the database up; 503 when the query fails; 503 after shutdown begins.

**BE-4. Logs and error tracking**
- One JSON line per request: method, route pattern (not the raw path), status, duration and a request id (also returned as `X-Request-Id`). Never log `Authorization`, cookies, query strings, request or response bodies, or anything after `#`.
- Sentry for the API and both jobs, enabled only when `SENTRY_DSN` is set. Before sending, drop headers, cookies, bodies and query strings, and strip tokens matching the `ai-secrets.js` patterns from messages. Unexpected 5xx errors and job failures are reported; 4xx are not.
- **Tests:** a request carrying `Authorization`, a cookie and a token in the body produces a log line containing none of them; the Sentry scrubber removes the same.

**BE-5. Stricter production checks at start-up**
- In production, refuse to start unless:
  - `APP_URL`, `API_PUBLIC_URL` and every `WEB_ORIGIN` entry use `https://`;
  - `COOKIE_DOMAIN` is set;
  - `SMTP_HOST` is set and isn't `localhost`, `127.0.0.1` or `mailpit`;
  - `MAIL_FROM` doesn't end in `.local`;
  - `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY` is `true`.
- Error messages name the variable, never its value.
- **Tests:** each rule rejects a bad value and accepts a good one; development and test are unaffected.

**BE-6. Deploy configuration**
- `render.yaml` declares the web service, both cron jobs, the database, the health check path, the pre-deploy migration and environment groups. Secret values are entered in Render, never committed.
- Render auto-deploys `main` only after the CI `Validate` check passes.
- Rule (D3): a pull request that adds a migration states in its description whether it is safe with the running API version.

**BE-7. Runbook and README**
- `docs/runbook.md`: every production variable from §5 and where it is set; the deploy order; rotating `JWT_ACCESS_SECRET`, `ATTACHMENT_SIGNING_SECRET` and `APPROVAL_LINK_EMAIL_KEY` (using `APPROVAL_LINK_EMAIL_PREVIOUS_KEYS`); revoking agent and deploy tokens; restoring the database to a point in time; what to do when a job keeps failing; the read-only queries that measure the pilot (§9).
- README: remove the stale "widget report screens are pending" and "AI is next" lines; add a short Production section linking the runbook.

---

## 4. Frontend

**FE-1. Production build and widget delivery**
- `NEXT_PUBLIC_API_URL` is required for production builds of the web app and the widget; the build fails without it instead of falling back to `http://localhost:4000` (`apps/web/src/lib/auth/api.ts:28`).
- `/widget/v1.js` uses a short cache lifetime. Immutable core and capture files use content-addressed filenames, SRI, and long-lived caching. The widget loads the capture file only after an eligible selection. Every published file is committed to `packages/widget/releases/`. A pull request that changes the widget's built output also runs `pnpm --filter @pinforth/widget release` with the production API URL and commits the result; otherwise CI and the next production build fail. CI also refuses to change or remove a published file. Preview builds skip these checks. See [widget release instructions](../../packages/widget/README.md#production-deploys-and-rollbacks).
- The embed snippet in project settings shows the production script and API addresses.
- **Tests:** the build config rejects a missing API URL in production; the header is present on `/widget/v1.js`.

**FE-2. Security headers** (all pages, via `next.config.ts` `headers()`)
- `Content-Security-Policy`: `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://api.<domain>; connect-src 'self' https://api.<domain> <Sentry ingest origin>; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`. The API and Sentry origins come from build-time configuration.
- `Strict-Transport-Security: max-age=63072000; includeSubDomains`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
- Keep the existing `no-referrer` and `no-store` on `/review`, `/approve` and `/invite`.
- **Tests:** the headers are present on a normal page and on `/review`; `/review` keeps `no-referrer`.

**FE-3. Error tracking and error pages**
- Sentry for the web app, enabled only when `NEXT_PUBLIC_SENTRY_DSN` is set. Before sending, remove the URL fragment and query string from every URL (review, approval and handoff secrets live in the fragment), and drop request bodies and breadcrumbs that contain URLs with fragments.
- Friendly `not-found` and global error pages that link back to the dashboard and show no stack traces.
- **Tests:** an event from `/approve#…` reaches the scrubber with no fragment; the error page renders without technical details.

**FE-4. Privacy policy and terms**
- `/privacy` and `/terms` as static pages, linked from sign-up, the footer and the review page.
- They state that client feedback, screenshots and attachments are stored by Pinforth and its storage provider, that emails are sent through an email provider, and that AI features are off. Include the widget’s technical context, optional selected-area screenshots of visible browser pixels, explicit tab-capture consent, that form fields can be pointed at but their contents are never sent or captured, whole-subtree protected-content exclusions (including open shadow roots, slots and `display: contents` wrappers), the closed-shadow limitation, and that Pinforth extracts one cropped frame and stops the capture stream immediately without modifying host Capture Handle settings. See the [widget privacy guidance](../../packages/widget/README.md#widget-security-and-privacy).
- If Phase 12b part B ships, update the policy first to cover console errors and request addresses.
- The wording is supplied or approved by the product owner before launch.

---

## 5. Production configuration

| Variable | Set on | Value |
|---|---|---|
| `NODE_ENV` | API, jobs | `production` |
| `DATABASE_URL`, `APPROVAL_DELIVERY_DATABASE_URL` | API, jobs | Render internal database URL |
| `APPROVAL_DELIVERY_DATABASE_MODE` | API, jobs | `direct` |
| `APPROVAL_LINK_EMAIL_KEY` | API, jobs | Same 32-byte hex key on both |
| `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY` | API | `true` |
| `JWT_ACCESS_SECRET`, `ATTACHMENT_SIGNING_SECRET` | API, jobs (both load the same validated settings) | Generated, 48 random bytes each |
| `WEB_ORIGIN`, `APP_URL` | API, jobs | `https://app.<domain>` |
| `API_PUBLIC_URL` | API, jobs | `https://api.<domain>` |
| `COOKIE_DOMAIN` | API | `.<domain>` |
| `TRUST_PROXY` | API | `1` (Render's proxy) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | API, jobs | Postmark (§2) |
| `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `STORAGE_FORCE_PATH_STYLE` | API, jobs | R2: `https://<account>.r2.cloudflarestorage.com`, `auto`, the bucket, the scoped token, `true` |
| `AI_GENERATION_ENABLED` | API | `false` (D1). No AI provider keys in production until §6 |
| `SENTRY_DSN` | API, jobs | API Sentry project |
| `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SENTRY_DSN` | Vercel build | `https://api.<domain>`, web Sentry project |
| `PINFORTH_WIDGET_RELEASE_BASELINE` | Production widget builds | Absolute path to the latest published manifest supplied independently of the application revision ([widget release instructions](../../packages/widget/README.md#production-deploys-and-rollbacks)) |
| `PINFORTH_WIDGET_ARCHIVE_DIR` | Optional widget archive override | Absolute path to the current archive when rebuilding older code |

---

## 6. After launch: lifting the AI freeze (BE-8)

Not part of the launch. Each step needs explicit approval before the next starts.

1. Update the evaluation's [current release status](../evaluations/phase-8-ai-evaluation.md#current-release-status): the input-ordering defect is fixed by pre-launch BE-3 (#75), with its regression test.
2. Run the controlled synthetic live validation and the held-out evaluation under the existing evaluation gate, using `GROQ_EVAL_API_KEY`.
3. Remove the production lock in `isAiGenerationEnabled` (`apps/api/src/config/env.js`), review the provider's data controls (Groq Zero Data Retention), set the provider key on the API, then let workspace owners opt in.

---

## 7. Launch steps

1. **Domain:** register `<domain>`, point `app.` at Vercel and `api.` at Render, and confirm TLS on both.
2. **Database:** create the Render PostgreSQL instance with point-in-time recovery, in the same region as the API.
3. **Storage:** create the private R2 bucket and the bucket-scoped token.
4. **Email:** verify `<domain>` in Postmark, with SPF, DKIM and DMARC records, and send a test email.
5. **Secrets:** generate `JWT_ACCESS_SECRET`, `ATTACHMENT_SIGNING_SECRET` and `APPROVAL_LINK_EMAIL_KEY`, and store them only in Render (and the password manager).
6. **API:** deploy from `render.yaml`. The pre-deploy step applies every migration to the empty database; the service starts once `/api/v1/health/ready` returns 200.
7. **Jobs:** confirm both cron jobs run and exit 0.
8. **Web:**
   - Set the GitHub Actions repository variable `PRODUCTION_API_URL=https://api.<domain>`, which CI uses to check the committed widget release.
   - In the Vercel project, expose system environment variables, so preview builds are recognised. On `main`, require the `Validate` check and up-to-date branches before merging.
   - Prepare the first widget release with `NEXT_PUBLIC_API_URL=https://api.<domain>` and `pnpm --filter @pinforth/widget release`, and commit `packages/widget/releases/`. A production build fails without it.
   - Deploy to Vercel with the §5 build variables, then confirm `/widget/releases.json` matches the committed manifest.
9. **Proxy check:** `Authorization` reaches `/mcp` and `/api/v1/deployments`, responses aren't cached, and no `Authorization` header appears in Render or Vercel logs.
10. **Smoke test** (§8).
11. **Restore drill:** restore the database to a point in time into a separate instance, and confirm it starts with the API's readiness check.
12. **Alerts:** Sentry alerts for new errors, Better Stack alerts for downtime, Render notifications for failed deploys and failed cron runs, all reaching the team.
13. Run the pilot (§9).
14. Once the pilot meets its targets, invite users broadly.

---

## 8. Smoke test

Run on production, with a test workspace that is deleted afterwards.

- Sign up, receive and use the verification email; sign out and back in; reset a password.
- Invite a member by email; accept; change their role and work labels.
- Create a project and an environment; record a deployment by hand and with a CI deploy token.
- Open a round-scoped review link on each pilot environment and confirm that the Feedback button appears.
- Open a guest review link in desktop Chrome or Edge. Select an element, capture it, check the preview shows only that element, and send. Pick a form field and confirm it can be reported but isn't offered a screenshot.
- Open a guest review link on a phone and confirm no screenshot is offered. Select an element, submit with a manually attached image, then open Your reports, read a team reply, and respond in the same tab. Confirm the report and image appear in the dashboard.
- Open a one-off review link as a second guest and confirm that Your reports is scoped to that guest link.
- Move the client's issue through fix, test and verify; the client sees the progress under Your reports. Guest sessions last four hours in one browser tab, so open the review link again if the first one has ended.
- Revoke a guest link and confirm that its existing widget session can no longer read reports or submit feedback.
- Send an approval request to two approvers; both receive links; one approves, one requests changes; record a decision on someone's behalf with evidence; download both sign-off PDFs.
- Create a coding-agent token and list issues through `/mcp`; revoke it and confirm 401.
- Confirm AI generation reports unavailable (D1).

---

## 9. Pilot

The pilot checks the Phase 11 launch workflow with real clients before users are invited broadly.

**Setup**
- Two or three real projects, each with one to three of the agency's clients, on production, for two weeks.
- Agencies share guest links for active review rounds. Clients receive a short invitation with their review link.
- Bugs found during the pilot are fixed with normal deploys.

**Targets**

| Measure | Target | How it's measured |
|---|---|---|
| Clients report without being chased | 80% of invited clients send at least one report in their first week, without a reminder | When the agency shared the guest link and when the first report arrived |
| Time to report | Median under 60 seconds | Time observed in short pilot sessions from opening the form to successful submission |
| Reports developers can act on | Under 25% need a follow-up question | Reports where the team posted a public comment before the issue first left `NEW` |
| Widget reliability | Active on every pilot environment; no report lost | Opening a review link on each environment by hand, at the start and weekly; drafts kept on failure; team incident reports |
| Guest link opens the review | Every invited client who opens the invite reaches the site with the Feedback button | Observed guest link walkthroughs and support questions |

**Signals for phase 12b** (no target; they decide which [12b parts](client-experience-v1.md#5-phase-12b-decided-by-the-pilot) get built)

| Part | Signal |
|---|---|
| B. Console and network details | The follow-up rate above; developers' debrief |
| C. Fix confirmation and emails | Clients asking whether bugs were fixed; the team chasing confirmations; survey answers about knowing what happened to their reports |

**Also**
- Survey clients about reporting friction, whether the selected-area screenshot was useful, whether adding a photo was easy, and whether they knew what happened to their reports.
- A short debrief with each agency, ending with a decision on each phase 12b part.

**Exit:** every target met and no open blocker means users can be invited broadly. A missed target is fixed, then that part of the pilot runs for one more week.

---

## 10. Order

| Step | Backend | Frontend | Notes |
|---|---|---|---|
| 1 | BE-1 to BE-5 | FE-1 to FE-3 | Independent; can run in parallel |
| 2 | BE-6 | | Needs BE-1 and BE-3 |
| 3 | BE-7 | FE-4 | FE-4 needs the approved wording |
| 4 | Launch steps (§7) and smoke test (§8) | | |
| 5 | Pilot (§9) | | Needs Phase 11 readiness and working guest review links |
| After launch | BE-8 (§6) | | Each step approved separately |

---

## 11. Done when

- Production passes the full smoke test (§8).
- The restore drill succeeded and every alert in §7 step 12 has been triggered once and received.
- An independent review of the launch changes (BE-1 to BE-7, FE-1 to FE-4) is clean.
- The pilot (§9) meets every target.
