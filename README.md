# Pinforth

**From feedback to sign-off.**

Pinforth is an AI-assisted website feedback, issue tracking, QA verification, and client approval platform designed for web development agencies, freelancers, developers, testers, and their clients.

It aims to simplify the complete website review and delivery process—from collecting visual feedback to verifying fixes and approving releases.

> **Project Status:** Active Development — the review-to-sign-off workflow works end to end: visual feedback, issue management, fix verification, release readiness, client approval, and private files and evidence. AI assistance is next on the roadmap.

## The Problem

Website feedback is often scattered across emails, messaging platforms, screenshots, and project management tools.

This makes it difficult to track reported problems, communicate with clients, verify fixes, and determine whether a website is ready for delivery.

## Our Solution

Pinforth brings the review and delivery workflow into one collaborative platform:

**Visual Feedback → Issue Management → AI Assistance → Developer Fix → QA Verification → Client Approval**

The key focus is not just reporting bugs, but ensuring that reported issues are resolved, independently retested on candidate deployments, and approved before delivery.

## Current Capabilities

### Workspace & Project Management
- Multi-project agency workspaces with tenant isolation.
- Role-based access control (`OWNER`, `ADMIN`, `MEMBER`).
- Organization team member management with last-owner protection.
- Email invitations with token validation and expiration.
- Project environments (e.g. staging, preview) with URL validation.
- Immutable deployment records per environment (`v1.5`, `release-candidate-2`) with optional commit SHA, URL and notes.
- Cursor-paginated deployment history and the latest recorded deployment shown on project detail.

### Review Rounds & Scoped Guest Access
- Review rounds linked to candidate website environments.
- Guest review links with secret token conveyance via URL fragments (`#token=...`) to prevent server-side secret leakage.
- Single-use handoff codes (`#pf_handoff=...`) exchanged via Pinforth web for short-lived (4-hour) widget session tokens.
- Safe for modern browser privacy defaults (no third-party cookies required).

### Inviting Clients
- Owners and admins invite a client once per project by email; Pinforth emails a link that works on every device.
- Each device stays signed in for 30 days (extended on use, at most 90). Removing a client or signing out their devices ends access at once.
- Inviting to a website with no open review opens a "Client review" round. Clients never see rounds; when none is open, sending is paused and reading still works.
- A report needs only "What's wrong?": the title comes from its first line. The widget reports when it is installed on each website.
- One-off guest links stay available for people who shouldn't be added as clients. See [client-experience-v1](docs/contracts/client-experience-v1.md).

### Embeddable Feedback Widget (`@pinforth/widget`)
- Lightweight, zero-dependency browser script bundled as an IIFE (under 30 KB budget).
- Interactive element selection with automated CSS selector capture (`@medv/finder`).
- Captures viewport dimensions, scroll positions, and browser metadata.
- Guests can attach or paste up to three screenshots (JPEG, PNG or WebP), previewed locally before sending.
- Submits feedback directly to the Pinforth API using bearer session tokens and client idempotency keys.

### Issue Tracking & Guest Attribution
- Concurrency-safe sequential issue numbering per project (`#1`, `#2`, `#3`).
- Issue classification by type (`BUG`, `DESIGN`, `CONTENT`, `SUGGESTION`) and priority (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`).
- Lifecycle status tracking (`NEW`, `IN_PROGRESS`, `READY_FOR_VERIFICATION`, `VERIFIED`, `CLOSED`), with a required close reason (`WONT_FIX`, `DUPLICATE`, `NOT_A_BUG`, `OTHER`) when an unverified issue is closed.
- Attribution to registered agency members or guest reviewers (`guestName`, `guestEmail`, `guestLinkId`, `reviewRoundId`).
- Filtered search, assignee filters (`me`, `unassigned`, specific UUID), and real-time status counts.
- Comments with internal notes and public comments, plus an activity timeline of every change.

### Fix Submission & QA Verification
- Developers submit a fix against the exact deployment that contains it; the issue becomes ready for verification, never verified by itself.
- An independent teammate retests on that deployment or a newer one and records a pass or fail. A fix submitter can't verify their own fix, except in a one-member workspace, where it is recorded as self-verified.
- Failed attempts and withdrawn fixes stay in the attempt history; a failed test returns the issue to in progress.
- Retry-safe writes: fixes and verifications carry client mutation IDs and are bound to the signed-in account.

### Release Readiness & Client Approval
- A readiness view per environment and deployment: what is verified on that version, what needs retesting, what is waiting for a test, what is unresolved, and which high or critical issues block it.
- Owners and admins ask a client to approve one exact deployment through a private, expiring approval link. Sending with blockers open needs an acknowledgement and an internal note.
- The client sees a frozen, plain-language copy of that version (internal issues can be hidden) and approves it or requests changes. The decision, approver, time and version are recorded and never change.
- Approving deployment A never approves deployment B. Requests show what changed since they were sent, and a newer request replaces an open one only explicitly.

### Files & Evidence
- Team members add images, PDFs and short videos to issues by picker, drag-and-drop or paste; QA can attach evidence to a test result, which then can't be removed.
- Files live in a private S3-compatible bucket (MinIO locally, R2 in production). Images are re-encoded without metadata and get thumbnails; downloads use five-minute signed links.
- Files are visible to the team only and never appear in client approval screens.

### Client Progress & Notifications
- The widget API lets a reviewer list their own reports, see public comments and post a reply during an active review. The widget report screens are pending.
- The team timeline API returns guest replies with a reviewer identity snapshot. Every team role is barred from editing or deleting them. The frontend Client badge and action visibility are pending.
- Team emails cover approval decisions, feedback batches and guest replies. Account notification settings and optional approval-link delivery are available through the API. Their frontend controls are pending.

## Planned Roadmap

### AI-Assisted Workflows
- Clarify unstructured client feedback into reproducible issues and acceptance criteria.
- Duplicate and related report detection.
- Scoped MCP server integration for developer coding agents.

## Technology Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 16, React 19, TypeScript |
| Styling | Tailwind CSS 4 |
| Backend | Node.js, Express.js 5, JavaScript (ES modules) |
| Database | PostgreSQL 17, Prisma ORM 7 |
| Validation | Zod |
| Feedback Widget | Vanilla TypeScript, esbuild (IIFE bundle) |
| Package Management | pnpm Workspaces |
| Continuous Integration | GitHub Actions |
| File Storage | S3-compatible object storage (MinIO locally, Cloudflare R2 in production), sharp for image processing |
| Background Processing (planned) | Redis, BullMQ |
| AI foundation | Groq Chat Completions by default, with optional Anthropic Messages |
| Testing | Vitest, Supertest (API), Happy DOM (Widget) |

The project is a pnpm workspaces monorepo. The frontend (`apps/web`), feedback widget (`packages/widget`), and shared package (`packages/shared`) use TypeScript; the backend (`apps/api`) is plain JavaScript (ES modules) and runs directly on Node.js with no build step.

## Project Structure

```text
pinforth/
├── .github/
│   └── workflows/
│       └── ci.yml             # GitHub Actions CI validation workflow
├── apps/
│   ├── web/                   # Next.js frontend
│   └── api/                   # Express.js backend
│       ├── prisma/
│       │   ├── schema.prisma  # Database models
│       │   └── migrations/    # Versioned SQL migrations
│       ├── src/
│       │   ├── config/
│       │   │   └── env.js     # Validated environment variables
│       │   ├── lib/
│       │   │   ├── errors.js  # AppError and HTTP error helpers
│       │   │   └── prisma.js  # Prisma Client instance
│       │   ├── middleware/    # Auth, org roles, error handlers
│       │   ├── modules/
│       │   │   ├── approvals/     # Release readiness & client approval
│       │   │   ├── attachments/   # Private files, evidence & signed delivery
│       │   │   ├── auth/          # Authentication & sessions
│       │   │   ├── deployments/   # Immutable environment deployment records
│       │   │   ├── guest/         # Guest review link exchange & handoffs
│       │   │   ├── invitations/   # Organization invites
│       │   │   ├── issues/        # Issues, comments, fixes & verification
│       │   │   ├── organizations/ # Workspace & team management
│       │   │   ├── projects/      # Projects & environments
│       │   │   ├── review-rounds/ # Review rounds & guest links
│       │   │   └── widget/        # Widget session & feedback endpoints
│       │   └── scripts/
│       │       ├── check-db.js
│       │       └── cleanup-attachments.js
│       ├── test/              # Vitest & Supertest API integration tests
│       ├── prisma.config.js
│       └── vitest.config.js
│
├── packages/
│   ├── shared/                # Shared types and Zod schemas
│   └── widget/                # Embeddable website feedback widget
│
├── docs/                      # Architectural contracts and design briefs
├── infra/minio/               # MinIO built from pinned upstream source
├── docker-compose.yml         # Local PostgreSQL, Mailpit and MinIO
├── .env.example
├── package.json
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
└── README.md
```

## Getting Started

### Prerequisites

- Node.js 24
- pnpm 12.14.0
- Git
- Docker Desktop (or Docker Engine with Compose v2.17+)

### Clone the repository

```bash
git clone https://github.com/Aswnxyz/pinforth.git
cd pinforth
```

### Install dependencies

```bash
pnpm install
```

If pnpm requests build-script approval, review the dependencies before running `pnpm approve-builds`.

### Local database

PostgreSQL 17 runs in Docker. Data is kept in the `pgdata` volume, so it survives restarts and `pnpm db:down`.

Create your local env file once (`.env` is git-ignored):

```bash
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
```

Then:

| Command | Description |
|---|---|
| `pnpm db:up` | Start PostgreSQL and wait until it is healthy |
| `pnpm db:status` | Show container status and health |
| `pnpm db:logs` | Follow database logs |
| `pnpm db:psql` | Open a `psql` shell in the database |
| `pnpm db:down` | Stop the database (data is kept) |
| `pnpm db:reset` | **Delete all local data** and start fresh |

The database listens on `localhost:5432`; connect using `DATABASE_URL` from `.env`. If port 5432 is already in use, change `POSTGRES_PORT` and the port in `DATABASE_URL`.

Credentials are read only when the volume is first created. After changing `POSTGRES_USER`, `POSTGRES_PASSWORD` or `POSTGRES_DB`, run `pnpm db:reset`.

### Local attachment storage

MinIO and its bucket initializer are built from checksum-verified, pinned
upstream source because the upstream container images have been withdrawn.
The first build requires internet access and several minutes; no host Go
installation is needed.

```bash
docker compose up -d --build minio
docker compose run --rm minio-init
```

The initializer waits for MinIO health, creates the configured bucket and
disables anonymous access. Ports 9000 (API) and 9001 (console) bind to localhost;
objects persist in `miniodata`. Use the storage settings in `.env.example`.
If port 9000 is already taken, set `MINIO_PORT` (and `MINIO_CONSOLE_PORT`) before
both commands and point `STORAGE_ENDPOINT` at the same port.

Unused uploads expire after 24 hours. Remove them, and finish interrupted
deletions, with `pnpm --filter @pinforth/api attachments:cleanup`; production runs
it every five minutes from a scheduler.
See [MinIO setup and source pins](infra/minio/README.md) for prerequisites,
credentials, rebuilding and the mandatory live CI smoke test.

### Prisma Database Setup

Pinforth uses Prisma ORM with PostgreSQL for type-safe database access.

Prisma is configured inside `apps/api`, while PostgreSQL runs through Docker Compose.

After starting PostgreSQL with `pnpm db:up`, apply the existing database migrations. For the Phase 9 multiple-approver migration, stop all running API instances, apply migrations, then start the new API. Rolling deployments are prohibited across this migration. Follow the [Phase 9 maintenance window](docs/contracts/release-signoff-v1.md#10-rollout).

```bash
pnpm --filter @pinforth/api exec prisma migrate deploy
```

Generate Prisma Client:

```bash
pnpm --filter @pinforth/api exec prisma generate
```

Verify the database connection:

```bash
pnpm --filter @pinforth/api db:check
```

Check migration status:

```bash
pnpm --filter @pinforth/api exec prisma migrate status
```

#### Database Development Commands

| Command | Description |
|---|---|
| `prisma migrate dev --name <name>` | Create and apply a development migration |
| `prisma migrate deploy` | Apply existing committed migrations. Follow the [Phase 9 maintenance window](docs/contracts/release-signoff-v1.md#10-rollout) when upgrading across the multiple-approver migration. |
| `prisma generate` | Generate the type-safe Prisma Client |
| `prisma migrate status` | Check the database migration status |
| `prisma validate` | Validate the Prisma schema |
| `prisma studio` | Open Prisma's database browser |

Run Prisma commands from the API workspace, for example:

```bash
pnpm --filter @pinforth/api exec prisma studio
```

The database schema is maintained in `apps/api/prisma/schema.prisma`.

Commit Prisma schema and migration files to Git. Generated Prisma Client files are excluded from version control.

### Start development servers

```bash
pnpm dev
```

This builds the shared package and starts the frontend and backend concurrently.

| Service | Local URL |
|---|---|
| Frontend | http://localhost:3000 |
| Backend | http://localhost:4000 |
| Feedback Widget Demo | http://localhost:5500 (`pnpm dev:widget`) |
| API Health Check | http://localhost:4000/api/v1/health |

### Available Commands

| Command | Description |
|---|---|
| `pnpm dev` | Start frontend and backend concurrently |
| `pnpm dev:web` | Build shared/widget and start Next.js frontend |
| `pnpm dev:api` | Build shared and start Express backend |
| `pnpm dev:widget` | Build widget in watch mode and serve the local demo site |
| `pnpm build` | Build all workspace packages (`shared`, `api`, `widget`, `web`) |
| `pnpm build:shared` | Build shared TypeScript package |
| `pnpm build:widget` | Bundle feedback widget (`dist/` and `apps/web/public/widget/v1.js`) |
| `pnpm build:api` | Generate Prisma Client |
| `pnpm build:web` | Build Next.js production bundle |
| `pnpm lint:web` | Run Next.js ESLint on the frontend |
| `pnpm typecheck:shared` | Type-check shared TypeScript package |
| `pnpm --filter @pinforth/widget typecheck` | Type-check feedback widget package |
| `pnpm test:web` | Run Next.js frontend unit tests with Vitest |
| `pnpm test:widget` | Run feedback widget tests with Vitest and Happy DOM |
| `pnpm test:api` | Run API integration tests against the isolated test database |
| `pnpm db:up` / `pnpm db:down` | Start / stop local PostgreSQL in Docker |
| `pnpm db:status` / `pnpm db:logs` | Check container health / follow logs |
| `pnpm db:psql` | Open a `psql` shell in the database container |
| `pnpm db:reset` | Reset PostgreSQL container volume and start fresh |
| `pnpm mail:up` / `pnpm mail:down` | Start / stop local Mailpit SMTP server |
| `pnpm --filter @pinforth/api notifications:send` | Send due team notifications, remove old terminal notification rows, and recover pending approval-link emails |

When running individual applications, build the shared package first. Changes to shared package source may require rebuilding it during development.

### Running tests

Pinforth includes dedicated test suites for the web frontend, feedback widget, and backend API:

```bash
# Run web unit tests
pnpm test:web

# Run feedback widget tests
pnpm test:widget

# Run API integration tests (requires PostgreSQL running via pnpm db:up)
pnpm test:api
```

#### API Test Database Isolation

API tests use Vitest and Supertest against a separate `<database>_test` database (for example `pinforth_test`), so development data is never touched.

- The global setup connects to the PostgreSQL administrative database (`postgres`), checks if the test database exists, and creates it if not.
- All committed migrations are deployed automatically using `prisma migrate deploy`.
- Application tables are truncated between tests while migration history is preserved.
- Safety check: API tests refuse to run against any database whose name does not end in `_test`.
- Set `TEST_DATABASE_URL` in `.env` or the environment to override the test database URL.

#### Static Verification

```bash
# Lint web application
pnpm lint:web

# Typecheck packages
pnpm typecheck:shared
pnpm --filter @pinforth/widget typecheck
```

## Continuous Integration

Every pull request targeting `main` and pushes to `main` are automatically validated by GitHub Actions (`.github/workflows/ci.yml`).

### Workflow Pipeline

The CI workflow executes the following pipeline:

1. **Dependency Installation:** `pnpm install --frozen-lockfile` with cached pnpm store.
2. **Web Linting:** `pnpm lint:web` via ESLint.
3. **Type Checking:** `pnpm typecheck:shared` and `pnpm --filter @pinforth/widget typecheck`.
4. **Web Tests:** `pnpm test:web` with Vitest.
5. **Widget Tests:** `pnpm test:widget` with Vitest and Happy DOM.
6. **Prisma Schema Validation:** `pnpm --filter @pinforth/api exec prisma validate`.
7. **API Tests & Database Migrations:** `pnpm test:api` against a disposable PostgreSQL 17 service container. The global test setup automatically provisions an isolated `_test` database and verifies that all committed migrations deploy successfully.
8. **Monorepo Build:** `pnpm build` across shared, API, widget, and web workspaces.

### Database Isolation in CI

The CI job runs an ephemeral PostgreSQL 17 service container with health checks (`pg_isready`). The workflow provides:
- `DATABASE_URL`: points to a disposable base database (`pinforth_ci_base`).
- `TEST_DATABASE_URL`: points to an isolated test database ending in `_test` (`pinforth_ci_test`).

The test runner provisions `pinforth_ci_test`, deploys migrations to it, and runs tests against it, keeping the base database untouched.

### Branch Protection Check Name

When configuring GitHub branch protection rules for `main`, require the status check named:
- **`Validate`**

## API Environment

The API validates its environment on startup and exits with a clear message if anything is missing or invalid.

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | (required) | PostgreSQL connection string |
| `PORT` | `4000` | API port |
| `WEB_ORIGIN` | `http://localhost:3000` | Comma-separated origins allowed to call the API with cookies |
| `JWT_ACCESS_SECRET` | (required) | Access-token signing key, at least 32 characters. Generate one per environment (see `.env.example`) |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | Access token lifetime (15 minutes) |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | Refresh session lifetime, renewed on each refresh |
| `COOKIE_DOMAIN` | (unset) | Production only, e.g. `.pinforth.com` so `app.` and `api.` share auth cookies |
| `TRUST_PROXY` | `0` | Number of reverse proxies in front of the API, for correct client IPs in rate limiting |
| `AUTH_RATE_LIMIT` | `true` | Set `false` to disable auth rate limits (tests only) |
| `APP_URL` | `http://localhost:3000` | Public web app URL, used for links in emails |
| `MAIL_FROM` | `Pinforth <no-reply@pinforth.local>` | Sender address |
| `SMTP_HOST` / `SMTP_PORT` | `localhost` / `1025` | SMTP server. The defaults point at Mailpit |
| `SMTP_SECURE` | `false` | `true` for implicit TLS (port 465) |
| `SMTP_USER` / `SMTP_PASS` | (unset) | SMTP credentials, if your provider needs them |
| `PASSWORD_RESET_TTL_MINUTES` | `30` | Reset link lifetime |
| `EMAIL_VERIFY_TTL_HOURS` | `24` | Email verification link lifetime |
| `INVITATION_TTL_DAYS` | `7` | Organization invite link lifetime |
| `API_PUBLIC_URL` | `http://localhost:4000` | Public API origin, used in signed file links |
| `STORAGE_ENDPOINT` | (unset) | S3-compatible endpoint, e.g. `http://localhost:9000` for MinIO. Storage settings are all-or-none; without them uploads answer `STORAGE_UNAVAILABLE` |
| `STORAGE_REGION` | (unset) | `us-east-1` for MinIO, `auto` for R2 |
| `STORAGE_BUCKET` | (unset) | Private bucket, e.g. `pinforth-attachments` |
| `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` | (unset) | Credentials with object read, write and delete on that bucket only |
| `STORAGE_FORCE_PATH_STYLE` | (unset) | `true` for MinIO, `false` for R2 |
| `ATTACHMENT_SIGNING_SECRET` | (unset) | Random secret of 32+ characters for signed file links; rotating it invalidates outstanding links |

### Local email

In development, the API sends email to [Mailpit](https://mailpit.axllent.org/), which catches every message instead of delivering it:

```bash
pnpm mail:up      # then open http://localhost:8025
pnpm mail:down
```

Tests don't use SMTP; they capture messages in memory.

In production, set `APP_URL` to the public dashboard HTTPS origin, configure `MAIL_FROM` and a real SMTP server using `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, and credentials when needed. Give the scheduled worker the same production environment as the API, including `APPROVAL_LINK_EMAIL_KEY` and an explicit `APPROVAL_DELIVERY_DATABASE_URL`. Use the same PostgreSQL database through a direct or verified session-pooled endpoint. For PgBouncer, use a distinct backend login role and reserve capacity for both pools. The pooler must discard advisory locks on disconnect. Run `pnpm --filter @pinforth/api notifications:send` every five minutes alongside `attachments:cleanup`. A non-zero worker exit indicates a send or sweep failure.

- A first approval decision notifies the request creator if still a member, plus owners and admins. A widget report notifies the round creator, falling back to owners and admins. A guest reply notifies the assignee, then the round creator, then owners and admins.
- Feedback batches per recipient and round wait for two minutes of quiet or 15 minutes from the oldest fresh report. Individual sends run after commit and are recovered by the sweep if needed. The queue retries after 1, 5, 15 and 60 minutes and marks a fifth failure terminal. SMTP delivery is at least once because a message can be accepted before the send acknowledgement reaches the database.
- Before deploying Phase 7, run `pnpm --filter @pinforth/api exec prisma migrate deploy` against the intended production database and regenerate Prisma through the build. Apply `20261209000000_guest_comment_authorship`, `20261209010000_notification_queue`, and `20261209020000_approval_link_email_attempts` in order. Start the scheduler with the deployment. If Phase 9 migrations are pending, follow the [Phase 9 maintenance window](docs/contracts/release-signoff-v1.md#10-rollout) before applying them.

### Workspace AI foundation

The workspace AI settings, write-up, and duplicate suggestion APIs are implemented. Production generation is frozen while BE-5 validation is deferred. The server defaults `AI_GENERATION_ENABLED` to `false`, and setting it to `true` only permits development and test usage. A workspace owner can save an AI preference, but the settings API reports `available: false` while the release gate is closed.

- Groq is the default provider. Set server-side `GROQ_API_KEY`. The default model is `openai/gpt-oss-120b`. Set `AI_MODEL=openai/gpt-oss-20b` for the smaller model, or `qwen/qwen3.8-27b` for the evaluated preview alternative. Any other Groq `AI_MODEL` stops the API at startup. `AI_REASONING_EFFORT` defaults to `low`.

GPT-OSS 120B at low effort is still the provisional default. The remaining input-safety defect, deferred live validation, and release conditions are documented in the [Phase 8 evaluation](docs/evaluations/phase-8-ai-evaluation.md#current-release-status).
- Set `AI_PROVIDER=anthropic` and `ANTHROPIC_API_KEY` to opt in to paid Anthropic usage. Leave `AI_MODEL` unset for `claude-opus-5-5`. Local Anthropic development can use the configured `ant auth login` profile.
- Configure the shared Groq budget with `GROQ_RPM`, `GROQ_RPD`, `GROQ_TPM` and `GROQ_TPD`. Defaults are 30 requests and 8,000 tokens per rolling minute, and 1,000 requests and 200,000 tokens per rolling 24 hours. All API instances sharing the database must use the same limits. These caps do not guarantee zero billing. [Groq rate limits](https://console.groq.com/docs/rate-limits)
- The configured external provider receives the allowlisted issue content. Review its data controls and retention policy before enabling AI. Groq organization admins can enable Zero Data Retention in GroqCloud Data Controls. [Groq data controls](https://console.groq.com/docs/your-data)

Apply the existing Phase 8 migrations with `pnpm --filter @pinforth/api exec prisma migrate deploy` before starting this API. If Phase 9 migrations are pending, follow the [Phase 9 maintenance window](docs/contracts/release-signoff-v1.md#10-rollout) before applying them. The release gate requires no database migration. Normal issue management, free similar-issue search, and coding-agent access are available independently. See the [AI assist contract and frontend handover](docs/contracts/ai-assist-v1.md).

### Coding-agent access

Owners and admins can create and revoke project-scoped agent tokens at `/api/v1/organizations/:orgId/projects/:projectSlug/agent-tokens`. Creation and revocation require verified email and `X-Pinforth-Expected-Actor`. Any project member can list token metadata. Copy the secret from the creation response. Tokens expire after 90 days by default, and note access can be disabled at creation.

Use the configured API origin and the one-time secret with Claude Code:

```bash
claude mcp add --transport http pinforth https://api.example.com/mcp --header "Authorization: Bearer <ONE_TIME_AGENT_SECRET>"
```

The stateless MCP endpoint supports `list_issues`, `get_issue`, `get_issue_timeline`, `get_fix_attempts`, and `add_internal_note`. Tools are scoped to the token's project. Agent notes are internal and require a note-enabled token. The MCP server runs independently of external AI providers.

Deploy the two agent-access migrations with `pnpm --filter @pinforth/api exec prisma migrate deploy`. If Phase 9 migrations are pending, follow the [Phase 9 maintenance window](docs/contracts/release-signoff-v1.md#10-rollout) before applying them. Configure your reverse proxy to forward `Authorization` to `/mcp`, disable caching and omit credentials from logs. PostgreSQL enforces the shared request and note limits. Tool audit events go to application stdout, with retention set by the deployment. Free-text issue data can still contain sensitive information. See [the coding-agent access contract](docs/contracts/agent-access-v1.md) for rate limits, tool responses and privacy details.

## API Reference

### Authentication API

Base path: `/api/v1/auth`. Auth uses two `httpOnly`, `SameSite=Lax` cookies:

- `pf_access`: a 15-minute signed JWT, sent to `/api`.
- `pf_refresh`: an opaque 30-day token, sent only to `/api/v1/auth`. It is rotated on every refresh and stored only as a SHA-256 hash.

| Endpoint | Auth | Description |
|---|---|---|
| `POST /signup` | none | `{ email, password, name? }`. Creates the account and signs in. `409` if the email exists |
| `POST /login` | none | `{ email, password }`. Same `401 INVALID_CREDENTIALS` for an unknown email or a wrong password |
| `POST /refresh` | refresh cookie | Issues new tokens. Replaying an already-used refresh token signs out that whole login |
| `POST /logout` | refresh cookie | Ends the current login. Always succeeds |
| `POST /logout-all` | access | Ends every login for the user |
| `GET /me` | access | Current user and organization memberships |
| `POST /forgot-password` | none | `{ email }`. Emails a single-use reset link (30 min). The response is identical whether or not the account exists |
| `POST /reset-password` | none | `{ token, password }`. Sets the new password, verifies the email, signs out every device and sends a confirmation email. Does not sign the user in |
| `POST /verify-email` | none | `{ token }`. Confirms the email from the link sent at signup. Works on any device without signing in |
| `POST /resend-verification` | access | Sends a new link and invalidates the old one. Returns `{ alreadyVerified: true }` (200) if there is nothing to do. Limited to 3 per hour |

### Organizations API

Base path: `/api/v1/organizations`. Every route requires authentication.

| Endpoint | Role | Description |
|---|---|---|
| `POST /` | any user | `{ name, slug? }`. Creates the organization with the caller as `OWNER`. The slug is derived from the name if omitted; a derived slug that's taken gets a short suffix |
| `GET /` | any user | The caller's organizations, with their role in each |
| `GET /:orgId` | member | Organization details and the caller's role |
| `PATCH /:orgId` | `OWNER`, `ADMIN` | `{ name }`. Renames the organization. The slug can't be changed |
| `GET /:orgId/members` | member | Members, with their roles and join dates |

### Members API

Base path: `/api/v1/organizations/:orgId/members`. Every route requires authentication and organization membership.

| Endpoint | Who | Description |
|---|---|---|
| `GET /` | member | Members, oldest first. Each is `{ id, role, joinedAt, user { id, name, email }, isYou }` |
| `PATCH /:memberId` | `OWNER` | `{ role }` (`OWNER`, `ADMIN` or `MEMBER`). Returns `{ member }` |
| `DELETE /:memberId` | see below | Removes a member. Use your own member `id` to leave |

- Anyone can remove **themselves** (leave).
- An `OWNER` can remove anyone.
- An `ADMIN` can remove `MEMBER`s only.
- Demoting, removing, or leaving as the organization's last `OWNER` returns `409 LAST_OWNER`.

### Projects and Environments API

Base path: `/api/v1/organizations/:orgId/projects`. Every route requires authentication and organization membership.

| Endpoint | Role | Returns |
|---|---|---|
| `POST /` | `OWNER`, `ADMIN` | `{ project: ProjectSummary }` (201). Body: `{ name, description? }` |
| `GET /` | member | `{ projects: ProjectSummary[] }`, newest first |
| `GET /:projectSlug` | member | `{ project: ProjectDetail }`: the summary plus `environments`, oldest first |
| `PATCH /:projectSlug` | `OWNER`, `ADMIN` | `{ project: ProjectSummary }`. Body: `{ name?, description? }` |
| `POST /:projectSlug/environments` | `OWNER`, `ADMIN` | `{ environment: Environment }` (201). Body: `{ name, url }` |
| `PATCH /:projectSlug/environments/:environmentId` | `OWNER`, `ADMIN` | `{ environment: Environment }`. Body: `{ name?, url? }` |

Project detail environments include `latestDeployment` (`{ id, label, createdAt }` or `null`): the newest **recorded** deployment, not a live check.

### Deployments API

Base path: `/api/v1/organizations/:orgId/projects/:projectSlug/environments/:environmentId/deployments`. Every route requires authentication and organization membership.

| Endpoint | Role | Returns | Description |
|---|---|---|---|
| `POST /` | member (verified email) | `{ deployment }` (201) | Record an immutable deployment. Body: `{ label, commitSha?, url?, notes? }` |
| `GET /` | member | `{ deployments, nextCursor }` (200) | Cursor-paginated list, newest first (`?limit=20&cursor=`) |
| `GET /:deploymentId` | member | `{ deployment }` (200) | Single deployment inside that environment |

- **Immutability:** no update or delete endpoints. Correct a record by adding a new deployment.
- **Labels:** required, trimmed, 1–100 characters, unique per environment and case-sensitive. Duplicates return `409 DEPLOYMENT_LABEL_TAKEN`.
- **Optional fields:** `commitSha` (7–40 hex), `url` (HTTP/HTTPS, max 2,048), `notes` (max 2,000). Blank values are stored as `null`.
- **Pagination:** `limit` defaults to 20 (max 100). `nextCursor` is opaque; `null` means no more pages.
- **Contract:** `docs/contracts/deployments-v1.md`.

### Review Rounds API

Base path: `/api/v1/organizations/:orgId/projects/:projectSlug/review-rounds`. Every route requires authentication and organization membership.

| Endpoint | Role | Description |
|---|---|---|
| `POST /` | `OWNER`, `ADMIN` | Create review round. Body: `{ environmentId, title, instructions?, checklist? }` |
| `GET /` | member | List review rounds for project. Filterable with `?status=OPEN` or `CLOSED` |
| `POST /:roundId/guest-links` | `OWNER`, `ADMIN` | Generate a guest review link. Body: `{ label?, expiresAt? }`. Returns the secret link token (only returned once) |
| `DELETE /:roundId/guest-links/:linkId` | `OWNER`, `ADMIN` | Revoke a guest access link |

### Guest Reviews API

Base path: `/api/v1/guest`. Public endpoints for invited reviewers.

| Endpoint | Auth | Description |
|---|---|---|
| `POST /reviews/exchange` | none (rate-limited) | `{ token }`. Validates the guest invitation secret, checks review round status and origin match, and returns a single-use handoff code and staging target URL |

### Feedback Widget API

Base path: `/api/v1/widget`. CORS-enabled endpoints called by the embedded feedback widget on review websites.

| Endpoint | Auth | Description |
|---|---|---|
| `POST /sessions/exchange` | none (rate-limited) | `{ handoffCode }`. Consumes the single-use handoff code and returns a 4-hour Bearer session token (`sessionToken`) |
| `POST /uploads` | Bearer session token | Multipart `file` and `clientUploadId`. Holds one guest image for the next report; at most three per session |
| `DELETE /uploads/:clientUploadId` | Bearer session token | Releases a held image the guest removed, by the widget's own upload ID |
| `POST /issues` | Bearer session token | Submit contextual feedback issue from staging website. Body: `{ title, description?, type?, priority?, pageUrl, context, clientMutationId, attachmentIds? }` |
| `GET /reports?limit&cursor` | Bearer session token | The reviewer's reports newest first, with progress counts and pagination |
| `GET /reports/:number?limit&cursor` | Bearer session token | A report and its visible public comments, oldest first |
| `POST /reports/:number/comments` | Bearer session token | Post `{ body, clientMutationId }` (201), replay the original reply (200), or reject conflicting reuse (409) |

Report access is restricted to the guest link and active review round. Report responses exclude internal descriptions, notes, files and verification evidence. See the [client progress contract](docs/contracts/client-progress-v1.md).

### Notification Settings API

Base path `/api/v1/account/notification-settings`. Both routes use the cookie session. `GET` returns `{ settings }` with all three kinds enabled by default. `PATCH` updates selected kinds for the signed-in user and requires `X-Pinforth-Expected-Actor`. A verified email is unnecessary to change preferences. Changes also apply to queue rows awaiting delivery. See the [notifications contract](docs/contracts/notifications-v1.md).

### Issues API

Base path: `/api/v1/organizations/:orgId/projects/:projectSlug/issues`. Every route requires authentication and organization membership.

| Endpoint | Role | Returns | Description |
|---|---|---|---|
| `POST /` | member (verified email) | `{ issue: IssueDetail }` (201) | Create issue from dashboard. Body: `{ title, description?, type?, priority?, assigneeId?, environmentId?, attachmentIds? }` |
| `GET /` | member | `{ issues: IssueSummary[], pagination, counts }` (200) | Paginated list, filtered search, and status counts |
| `GET /:number` | member | `{ issue: IssueDetail }` (200) | Single issue detail by sequential number |
| `PATCH /:number` | member | `{ issue: IssueDetail }` (200) | Update issue. Body: `{ title?, description?, type?, priority?, status?, assigneeId?, environmentId? }` |
| `DELETE /:number` | `OWNER`, `ADMIN` | `{ deleted: true, number }` (200) | Delete issue. Numbers are never reused. Issues with fix or file history can't be deleted |
| `GET /:number/timeline` | member | comments and activity (200) | Comments, internal notes and change history, cursor-paginated |
| `POST /:number/comments` | member | comment (201) | Add a public comment or internal note. Member comment edit and delete rules still apply. Guest replies are immutable for every role |
| `POST /:number/fixes` | member (verified email) | fix and issue (201) | Submit a fix against a deployment. See [verification contract](docs/contracts/verification-v1.md) |
| `POST /:number/verifications` | member (verified email) | verification and issue (201) | Record a pass or fail, with optional `evidenceIds` |
| `GET /:number/attempts` | member | attempts (200) | Every fix and its test, newest first |

- **Issue Types:** `BUG` (default), `DESIGN`, `CONTENT`, `SUGGESTION`.
- **Issue Priorities:** `LOW`, `MEDIUM` (default), `HIGH`, `CRITICAL`.
- **Issue Statuses:** `NEW` (default on create), `IN_PROGRESS`, `READY_FOR_VERIFICATION` (set by a fix submission), `VERIFIED` (set by a passing test), `CLOSED`.
- **Issue Sources:** `DASHBOARD` (dashboard submission), `WIDGET` (embedded widget submission).
- **Guest Attribution:** Issues created via the widget have `source: WIDGET`, `reporterId: null`, and record `guestName`, `guestEmail`, `guestLinkId`, `reviewRoundId`, `pageUrl`, and `context` (element selector, viewport, and scroll information).
- **Sequential Issue Numbering:** Atomic increment starting at 1 per project. Permanent and never reused after deletion.
- **Listing & Status Counts:** Number-descending pagination (`page`, `limit`), filtered by `status` and `priority` (each a single value or a comma-separated list without duplicates), `type`, `assigneeId` (`me`, `unassigned`, or UUID), `environmentId`, and substring `search`.

### Release Readiness & Approvals API

Team routes live under `/api/v1/organizations/:orgId/projects/:projectSlug`; changes need `OWNER` or `ADMIN` and the `X-Pinforth-Expected-Actor` header. See the [approvals contract](docs/contracts/approvals-v1.md).

| Endpoint | Auth | Description |
|---|---|---|
| `GET /environments/:environmentId/readiness?deploymentId=` | member | What is verified, waiting, unresolved and blocking on one deployment |
| `POST /approval-requests` | `OWNER`, `ADMIN` | Ask a client to approve one deployment; returns the one-time approval link |
| `GET /approval-requests`, `GET /approval-requests/:id` | member | Requests on the project, and one request with what changed since it was sent |
| `POST /approval-requests/:id/withdraw`, `POST /approval-requests/:id/link` | `OWNER`, `ADMIN` | Withdraw a request, or replace its link |
| `GET /api/v1/organizations/:orgId/approval-count` | member | Open requests across the workspace |
| `GET /api/v1/approvals/current` | approval Bearer token | The client's frozen copy and decision |
| `POST /api/v1/approvals/current/decision` | approval Bearer token | Approve or request changes, confirmed by name and email |

Create and link replacement accept `emailLink: true`. Each newly issued personal link is returned with its own delivery result (`SENT`, `FAILED`, `RATE_LIMITED`, or `null`). A new link can be copied if delivery fails or is rate-limited. Delivery is capped at three reservations per request per approver and twenty reservations and SMTP starts per organization per rolling hour.

Send the same `clientMutationId` on a retry of either replacement route. A keyed replay returns `replayed: true`, `link: null`, and `linkEmail: null`. Create replays return an empty `links` array and null top-level link fields. Replay responses contain no raw token. A pending encrypted email can be recovered by the notification worker. During the compatibility window each keyless replacement is a new rotation. Deploy and verify stable-key frontend callers before setting `APPROVAL_REPLACEMENT_REQUIRE_MUTATION_KEY=true` on all API instances. See the [approval-link recovery policy](docs/contracts/notifications-v1.md#72-behavior).

### Attachments API

Under `/api/v1/organizations/:orgId/projects/:projectSlug`; uploads and removal need the `X-Pinforth-Expected-Actor` header. See the [attachments contract](docs/contracts/attachments-v1.md).

| Endpoint | Auth | Description |
|---|---|---|
| `POST /issues/:number/attachments` | member (verified email) | Multipart `file` and `clientUploadId`: add a file to an existing issue |
| `POST /uploads` | member (verified email) | Hold a file for a new issue or a test's evidence (`purpose`, `issueNumber` for evidence) |
| `GET /attachments/:id` | member | Details with five-minute signed `fileUrl` and `thumbnailUrl` |
| `DELETE /issues/:number/attachments/:id` | uploader, `OWNER`, `ADMIN` | Remove an issue file; verification evidence can't be removed |
| `GET /api/v1/attachment-files/:token` | signed link | Streams the file privately, with no-store, nosniff and sandbox headers |

### Invitations API

**Organization side:** `/api/v1/organizations/:orgId/invitations`, for `OWNER` and `ADMIN` only.

| Endpoint | Description |
|---|---|
| `POST /` | `{ email, role? }`. `role` is `ADMIN` or `MEMBER` (default `MEMBER`). Emails an invite link valid for 7 days. Inviter needs a verified email |
| `GET /` | Open invites (`pending` or `expired`), newest first |
| `POST /:invitationId/resend` | New link and new 7-day expiry. The old link stops working. Limited to 3 per invite per hour |
| `DELETE /:invitationId` | Revokes the invite. Row kept as history |

**Invite link side:** `/api/v1/invitations`

| Endpoint | Auth | Description |
|---|---|---|
| `GET /:token` | none | Preview for the invite page: `{ organization { name, slug }, email, role, invitedBy { name } | null, expiresAt }` |
| `POST /accept` | access | `{ token }`. Joins the organization and returns `{ organization { id, name, slug, role } }`. Safe to repeat |

## Development Status

**Completed**
- pnpm monorepo architecture and workspaces configuration.
- Next.js frontend with Tailwind CSS 4, authenticated dashboard, and review UI.
- Express.js backend with ES modules, validated environment config, security headers, and credentialed CORS.
- Shared TypeScript and Zod package (`@pinforth/shared`).
- Embeddable feedback widget (`@pinforth/widget`) with element selector, viewport, and scroll capture.
- PostgreSQL 17 local development environment using Docker Compose.
- Prisma ORM 7 integration with PostgreSQL adapter and versioned migrations.
- Authentication: signup, login, rotating refresh sessions with reuse detection, logout, logout-all, password reset by email, email verification, and rate limiting.
- Organizations & team management: create, rename, list members, role promotion, member removal, and last-owner protection.
- Projects & website environments: create, list, view, update, with generated slugs and environment URL configuration.
- Deployment tracking: immutable environment-scoped records with optional commit SHA, URL and notes, database-enforced label uniqueness, cursor pagination, and latest recorded deployment on project detail.
- Review rounds: creation linked to website environments, open/closed status tracking.
- Scoped guest review access: secret token generation, URL fragment transmission, single-use handoffs, and short-lived widget sessions.
- Issue management: concurrency-safe sequential issue numbering, role-based access, filtering, assigned-to-me support, status tab counts, guest attribution, comments, internal notes and an activity timeline.
- Fix submission and QA verification: deployment-bound fixes, independent pass or fail testing, self-verification for one-member workspaces, permanent attempt history, and close reasons.
- Release readiness and client approval: per-deployment readiness and blockers, private expiring approval links, a frozen client copy, and recorded, final decisions.
- Files and evidence: private object storage, sanitized images with thumbnails, signed delivery, issue files, immutable verification evidence, and guest screenshots in the widget.
- Full test suite: Next.js unit tests (`pnpm test:web`), feedback widget tests (`pnpm test:widget`), and API integration tests against an isolated PostgreSQL database (`pnpm test:api`).
- Automated CI pipeline: GitHub Actions workflow (`.github/workflows/ci.yml`) validating linting, types, unit/DOM tests, Prisma schema, migration deployment, API tests, and monorepo build on every PR to `main`.

**Upcoming**
- Client progress view and notifications.
- AI-assisted feedback clarification, reproduction steps, and duplicate detection.
- Developer coding agent integration via Model Context Protocol (MCP).

## Collaboration Workflow

Pinforth is being developed collaboratively using GitHub.

Our workflow follows a feature-branch approach:

1. Create a branch from the latest `main`.
2. Implement a focused feature or improvement.
3. Validate locally (`lint`, `typecheck`, `test`, `build`).
4. Commit and push changes.
5. Open a Pull Request referencing the relevant issue.
6. Verify automated GitHub Actions CI passes.
7. Merge after successful review and verification.

Branch naming examples:

- `feat/review-rounds`
- `feat/feedback-widget`
- `fix/issue-validation`
- `chore/github-actions-ci`

Direct development commits to `main` are discouraged.

## Security

Do not commit environment secrets, credentials, API keys, or sensitive client data.

Use environment example files for documenting required configuration. Secret tokens (such as guest invitation tokens, handoff codes, and widget session tokens) are stored exclusively as SHA-256 hashes and transferred over URL fragments or Authorization headers to prevent logging.

## Project Goal

Pinforth is a collaborative full-stack engineering project intended to explore real-world SaaS architecture, modern frontend development, API design, secure collaboration, visual website tooling, and useful AI integrations.

Our objective is to build a practical and reliable product with a strong focus on usability and engineering quality.

---

**Pinforth — From feedback to sign-off.**
