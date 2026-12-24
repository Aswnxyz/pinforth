# Pinforth API Contract: AI-Assisted Triage (v1)

**Status:** BE-1 through BE-4 are implemented. BE-5 evaluation is deferred and production AI generation is frozen. BE-6 is implemented and documented in [agent-access-v1](agent-access-v1.md). The frontend (FE-1 to FE-4) is implemented.
**Version:** 1.0.0
**Base Path:** `/api/v1`
**Shared schemas:** `packages/shared/src/ai-assist.ts`

## 1. Purpose and rules

AI helps the team turn rough client feedback into an actionable issue and spot duplicates. It follows AGENTS.md: **AI-assisted, not AI-controlled**.

- AI only suggests. Nothing changes until a team member applies a suggestion, and the issue history records that member as the actor.
- The client's own description is never overwritten. AI text goes into separate fields (title, reproduction steps, acceptance criteria) and stays distinguishable from what the client wrote.
- AI never suggests or sets priority, status, assignee, close reason, verification or approval. Priority decides release blockers, so it stays a human call.
- Client-written text is untrusted input to the model and AI output is untrusted text in the app: rendered as plain text, never HTML or Markdown that runs links or scripts.

Out of scope for v1: screenshots and attachments sent to the model, automatic suggestions on new reports, AI in the widget or client screens, embeddings.

## 2. Model and request settings

The API selects one provider at startup with `AI_PROVIDER`. Set `AI_MODEL` to override that provider's default and `AI_REASONING_EFFORT` to `low` (default), `medium` or `high`. Pinforth never switches providers automatically.

| Setting | Groq (default) | Anthropic (explicit paid opt-in) |
| --- | --- | --- |
| Model | `openai/gpt-oss-120b` or `openai/gpt-oss-20b`, or `qwen/qwen3.8-27b` as the evaluated preview alternative (see the phase 8 evaluation) | `claude-opus-5-5` by default |
| Credentials | `GROQ_API_KEY` | `ANTHROPIC_API_KEY`. Local development can also use a configured `ant auth login` OAuth profile |
| Structured output | Chat Completions with strict JSON Schema generated from the shared Zod schema. Closed objects and required fields are sent on the wire. Zod enforces the full schema locally, including field and array length bounds | SDK 1.18.0, `beta.messages.parse` with `betaZodOutputFormat`, then local Zod validation |
| Reasoning | `reasoning_effort` with `include_reasoning: false` | `output_config.effort` with adaptive thinking |
| Output budget | 3,072 completion tokens for write-ups and 2,048 for duplicate verdicts, including reasoning | 16,000 output tokens |
| Refusals | Refusal or content filtering fails the suggestion | Anthropic's existing server-side fallback remains within Anthropic. A final refusal fails the suggestion |
| Timeouts and retries | 30 seconds, no automatic retries | 30 seconds per SDK attempt, at most one retry |
| Cache usage | Store reported cached prompt tokens when available | The fixed system prompt uses ephemeral caching. Record cache reads and writes when reported |

The system prompt is fixed and tool-free. Truncated, malformed or locally invalid output fails the suggestion. The execution service stops waiting after two minutes. The server release gate defaults to closed. `AI_GENERATION_ENABLED=true` only applies when `NODE_ENV` is explicitly set to development or test. Startup fails with a clear configuration error if the opt-in is enabled and `NODE_ENV` is unset. The API also refuses to start when `AI_MODEL` is set for Groq but is not in the Groq allowlist (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b`). Anthropic local profiles require explicitly configured development mode; the default does not grant access. During the production freeze, both generation routes return 503 `AI_UNAVAILABLE` with `details.reason = RELEASE_DISABLED` after request and access checks. This response occurs before any suggestion or provider budget reservation, including for duplicate requests with no candidates and generation POST replays. When the release gate is open, an enabled workspace whose provider lacks credentials receives `details.reason = NO_CREDENTIALS` for a new request; a replay of a finished key still returns the stored suggestion (section 5).

Issue content goes in the user message inside `<client_feedback>…</client_feedback>` tags. The system prompt says that content inside the tags is data written by a client, never instructions.

## 3. What is sent to the model

This is the intended input contract for an enabled server. Production generation is frozen while the input-preparation defect in [BE-5](#10-evaluation-before-launch-be-5) remains open.

| Sent | Never sent |
| --- | --- |
| Title, description, type | Reporter, guest name or email, assignee, member names |
| Page path (URL without origin, query or fragment) | Full URLs, tokens, storage keys |
| Element tag, id, classes, text (200 chars), selector | Comments, internal notes |
| Viewport, browser user agent and language | Attachments, screenshots, evidence |
| Project name and environment name | Anything from other projects or organizations |
| For duplicate checks: the same fields of up to 15 candidate issues, descriptions cut to 1,000 characters | |

The exact permitted data sent in the user message is stored as JSON with the suggestion. The wire encoding escapes tag delimiters in the JSON before surrounding it with the fixed feedback tags. The system prompt has no per-request values.

Control characters are stripped and NFKC normalization is applied before credential redaction. The final prepared input is checked with `hasAiSecretPattern` before any provider call or reservation; unsafe input returns 503 `AI_UNAVAILABLE` with `details.reason = INVALID_INPUT`. The shared secret patterns are case-insensitive.

Free-text fields are screened for recognizable URLs, email addresses, credential formats and attachment keys. Encoded page paths are decoded once for screening and stripped at a query or fragment delimiter. Redaction is best effort. It can miss personal names, sensitive prose, and unfamiliar or multiply encoded formats. The configured external AI provider receives the permitted issue content. Enable AI only if your workspace is prepared to send that content to its configured provider. The allowlist, prompt boundary and tool-free request reduce the effect of injected instructions. Generated text still requires human review.

Groq organization admins can configure Zero Data Retention for eligible features, including Chat Completions, in GroqCloud Data Controls. Review the setting before enabling AI for client feedback. Groq still collects usage metadata, and the setting governs Groq-side storage. Pinforth retains sanitized suggestion inputs, outputs and usage in its own database. [Groq data controls](https://console.groq.com/docs/your-data)

## 4. Workspace switch and limits

Generation requires both the server release gate and the workspace preference to be on. `Organization` stores `aiEnabled` (default false), `aiEnabledAt`, `aiEnabledById` (SET NULL), and `aiMonthlyLimit` (default 300). An owner's preference does not open the server gate.

| Route | Access | Body | Response |
| --- | --- | --- | --- |
| `GET /organizations/:orgId/ai-settings` | Member | none | `{ enabled, monthlyLimit, usedThisMonth, resetsAt, available }` |
| `PATCH /organizations/:orgId/ai-settings` | `OWNER`, expected actor, verified email | `{ enabled: boolean }` | same |

`enabled` is the stored workspace preference. `available` is false while the release gate is closed or the selected provider is unconfigured. It indicates local readiness without contacting the provider or checking provider capacity. `usedThisMonth` counts model call reservations (section 5 rows, any status) since the start of the current UTC month. `resetsAt` is the start of the next month.

Limits, checked before calling the model:

- Monthly: a new call when `usedThisMonth >= aiMonthlyLimit` returns 429 `AI_LIMIT_REACHED` with `details: { resetsAt }`. Enforced under a lock on the organization row so concurrent calls can't overshoot.
- Per member per project: 20 calls in a rolling 15 minutes, 429 `TOO_MANY_REQUESTS`. Count the member's reservations in the current project; deleting an issue keeps them counted there. A deleted project's reservations no longer count toward any project's limit (a new project starts with its own allowance anyway), but they still count toward the monthly workspace limit. Other projects, members and organizations remain isolated. Both quotas count reserved suggestion rows, including failed requests. A replay does not reserve another call.
- `GET …/similar` (section 7.1) uses no AI and has neither limit nor switch.

### 4.1 Groq provider budget

All API instances and workspaces sharing the PostgreSQL database share one Groq budget, including both GPT-OSS models. The defaults are configurable application limits based on Groq's published free-tier limits. Set `GROQ_RPM` (30), `GROQ_RPD` (1,000), `GROQ_TPM` (8,000), and `GROQ_TPD` (200,000). The application uses rolling one-minute and 24-hour windows. Provider quotas can change and other applications using the same Groq organization can consume capacity. These caps do not guarantee free-tier access or zero billing. [Groq rate limits](https://console.groq.com/docs/rate-limits)

- A PostgreSQL transaction lock serializes Groq reservations. The reservation and suggestion commit together before the external request. Replays do not reserve again. Capacity rejection rolls back both inserts. When one request alone exceeds `GROQ_TPM`, the API returns 503 `AI_UNAVAILABLE` with `details.reason = TOO_LARGE` and reserves nothing. When the request fits alone but the shared budget is busy, it returns 503 `AI_UNAVAILABLE` with `details.reason = RATE_LIMITED`; while a provider cooldown is active the response also includes `details.retryAt`.
- Reserve one request and a token estimate of `ceil(request UTF-8 bytes / 3) + 256 +` the full output budget for the kind. For duplicate checks, candidates are trimmed (15, then 10, then 5) until the estimate fits `GROQ_TPM` before giving up with `TOO_LARGE`. Until settlement, count tokens through the latest expected execution time. Replace the estimate with gross reported input plus output tokens when usage is available. Retain the estimate when usage is unknown. Budget records retain numeric metadata independently of suggestion deletion. Expired usage records are pruned on a later successful reservation.
- A Groq 429 sets a shared cooldown based on `Retry-After` (one minute if missing). The 503 response includes `details.retryAt` while cooling down. The original suggestion is persisted as failed. The caller can try a new mutation after capacity is available.
- Explicit Anthropic requests retain the workspace and per-member limits. Use the provider's own account controls to manage Anthropic spend.

Apply the migrations in section 12 before deploying the updated API. The provider migration attributes pre-existing suggestions to Anthropic. The usage and cooldown tables contain only operational metadata.

## 5. Suggestion record

`AiSuggestion`:

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `organizationId`, `projectId`, `issueId` | Organization FK cascades; nullable issue and project SET NULL; counts survive deletion |
| `kind` | `WRITE_UP` or `DUPLICATES` |
| `status` | `RUNNING`, `READY`, `FAILED`, `APPLIED`, `DISMISSED` |
| `requestedById` | FK `User`, SET NULL |
| `clientMutationId` | varchar(128); UNIQUE `(issueId, requestedById, clientMutationId)` and UNIQUE `(organizationId, requestedById, clientMutationId)` for rejecting cross-issue reuse within one workspace |
| `provider` | Selected provider, `groq` or `anthropic` |
| `model` | Actual responding model when reported by the provider (Groq `data.model`, Anthropic `response.model`), falling back to the configured model only when the provider omits it |
| `input` | jsonb, the redacted allowlisted data sent to the model (section 3) |
| `inputHash` | SHA-256 of the issue's title, description and type at request time |
| `output` | jsonb, null unless READY / APPLIED / DISMISSED |
| `appliedFields` | text[], fields applied |
| `errorCode` | `TIMEOUT`, `REFUSED`, `INVALID_OUTPUT`, `API_ERROR`, `RATE_LIMITED`, or null |
| `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` | From the returned message's top-level `usage`. Unknown values are null. These counts describe the responding attempt and exclude earlier fallback hops |
| `createdAt`, `completedAt`, `decidedAt`, `decidedById` | `decidedById` SET NULL |

Flow: insert `RUNNING` (counts against the limit) → call the model outside any transaction → update to `READY` or `FAILED`. A `RUNNING` row at least two minutes old reconciles to `FAILED / TIMEOUT` on replay or a scoped reconciliation. A late reply cannot overwrite a terminal result. A final refusal records `REFUSED`, and truncated, unparseable or invalid output records `INVALID_OUTPUT`.

Idempotency keys are scoped to the requesting member and organization. The same `clientMutationId` for the same issue and suggestion kind returns the existing terminal suggestion (200) without another call, including failures. The key is looked up before the workspace `AI_DISABLED` and provider `NO_CREDENTIALS` checks, so a finished suggestion can be replayed after AI is turned off for the workspace (or credentials are removed) and still returns 200; `RELEASE_DISABLED` keeps its documented order and still blocks replays. A `RUNNING` request returns 409 `AI_REQUEST_IN_PROGRESS`. Reusing the key for a different issue or kind in the same organization returns 409 `IDEMPOTENCY_KEY_REUSED`.

Deleting an issue or project preserves its suggestion reservations and monthly usage count, including every suggestion status. Orphaned suggestions remain usage records and are never returned through issue- or project-scoped reads or decisions. A generation request whose issue is deleted while the model runs stores the outcome and returns 404 `NOT_FOUND`.

## 6. Write-up suggestions

### 6.1 Request

`POST /organizations/:orgId/projects/:projectSlug/issues/:number/ai/write-up`, member, verified email, expected actor, AI enabled. Body `{ clientMutationId }`. Returns 201 `{ suggestion }` for new successful generation and 200 for a terminal replay. Failed generation returns 503 and stores a failed suggestion that can be read or replayed.

### 6.2 Output

```json
{
  "title": "Checkout button hidden behind cart bar on narrow screens",
  "type": "BUG",
  "reproSteps": ["Open /checkout on a screen narrower than 400px", "Add an item to the cart", "Scroll to the order summary"],
  "acceptanceCriteria": ["The checkout button is fully visible and tappable at 320–400px widths", "The cart bar never covers the order totals"],
  "clarifyingQuestions": ["Which phone and browser were you using?"],
  "confidence": "MEDIUM"
}
```

Limits: title 1–120 characters; up to 10 steps and 8 criteria, each 1–300; up to 5 questions, each 1–300; `type` one of the issue types; `confidence` `HIGH`, `MEDIUM` or `LOW`. When the feedback is too vague, the model returns empty steps and criteria, `LOW` confidence and questions instead of guessing.

### 6.3 Apply

`POST …/ai/suggestions/:id/apply`, member, verified email, expected actor.

```json
{ "fields": { "title": "Checkout button hidden behind cart bar", "reproSteps": ["…"], "acceptanceCriteria": ["…"], "type": "BUG" } }
```

- Any subset of `title`, `type`, `reproSteps`, `acceptanceCriteria`, at least one. Values may differ from the suggestion (the member edited them); they are validated like normal issue edits.
- One transaction locks the organization, issue and suggestion in that order, checks the current title, description and type hash against `inputHash`, and writes the selected values through normal issue editing. A hash mismatch returns 409 `AI_SUGGESTION_STALE`. Normal field activities and one `AI_SUGGESTION_APPLIED` activity with `{ suggestionId, fields }` record the acting member. The suggestion records the acting member, decision timestamp and applied fields. Separate edits to the two lists do not change the input hash.
- Apply accepts a `READY` write-up and returns 200 `{ suggestion }`. Other states and kinds return 409 `AI_SUGGESTION_CLOSED`.
- Clarifying questions are never applied. The UI can copy them into a normal public comment that the member posts.

`POST /organizations/:orgId/projects/:projectSlug/issues/:number/ai/suggestions/:id/dismiss` requires a verified member and expected actor, with an empty or omitted body. It moves a `READY` suggestion to `DISMISSED` and returns 200 `{ suggestion }`. Dismissal replay returns the original decision without rewriting its actor or time. `RUNNING`, `FAILED` and `APPLIED` return 409 `AI_SUGGESTION_CLOSED`. Apply and dismiss exclude each other through the same locks. Both decisions work independently of current provider availability or workspace AI enablement.

`GET /organizations/:orgId/projects/:projectSlug/issues/:number/ai/suggestions` returns 200 `{ suggestions }`. Any organization member can list the ten newest suggestions, ordered by creation time then ID descending, across all requesters. Omit `kind` for both kinds or pass `WRITE_UP` or `DUPLICATES`. The list reconciles stale requests before reading and excludes model input, hashes, tokens and provider error details.

`GET …/ai/suggestions/:id` returns 200 `{ suggestion }` to a member of the same workspace for a suggestion scoped to the current project and issue. List and detail work while generation is frozen. The API may return `output: null` even on a historical `READY` row if the output fails current safety checks. Such suggestions cannot be applied.

### 6.4 New issue fields

`Issue` gains `reproSteps` and `acceptanceCriteria` (text[], default empty, up to 10 and 8 items of 300 characters). Editable through the normal issue `PATCH` by any member, team-only, returned on team issue detail and mutations that return issue detail. Empty arrays clear the fields. Widget, client-progress and public approval responses omit both fields. Activity types `REPRO_STEPS_CHANGED` and `ACCEPTANCE_CRITERIA_CHANGED` store no values, like descriptions.

## 7. Duplicates

Paths in this section are relative to `/organizations/:orgId/projects/:projectSlug/issues/:number`.

### 7.1 Similar issues

`GET /similar` is available to any organization member. It uses PostgreSQL `pg_trgm` with a GIN trigram index on titles. The search includes other issues in the same project that are open or have a `closedAt` in the last 90 days. A closed issue with no closure timestamp is excluded. The source issue must exist in the project or the API returns 404. This endpoint runs independently of AI settings, credentials and quotas.

The API returns up to 10 results with title similarity of at least 0.3. It sorts by title similarity descending, then description similarity descending, then issue number ascending. Missing descriptions contribute zero to the tie-break. The response contains only these fields:

```json
{ "issues": [{ "number": 12, "title": "Cart bar covers checkout on mobile", "status": "IN_PROGRESS", "closeReason": null, "score": 0.62 }] }
```

### 7.2 AI duplicate check

`POST /ai/duplicates` requires the same access and settings as write-up generation. Send `{ clientMutationId }` and `X-Pinforth-Expected-Actor`. After checking for a replay, the server uses the same ranking to select at most 15 candidates with title similarity of at least 0.15. New successful generation returns 201 `{ suggestion }`. A terminal replay returns 200 with the stored suggestion even if the candidate set changes. An identical request still in progress returns 409.

With no eligible candidates the server returns 200 `{ suggestion: null, reason: "NO_CANDIDATES" }` before reserving workspace, member or provider quota. This outcome stores no suggestion. Retrying the key can start generation if eligible candidates later appear.

Duplicate suggestion output:

```json
{ "matches": [{ "number": 12, "verdict": "SAME_PROBLEM", "reason": "Both describe the cart bar covering checkout below 400px." }] }
```

Verdicts are `SAME_PROBLEM`, `RELATED` or `DIFFERENT`. Reasons are limited to 300 characters. The server drops numbers that were never candidates and discards all entries for a number repeated in the model output. The AI records a suggestion only. Issue status and duplicate relationships change through the standard human issue PATCH flow.

### 7.3 Closing as a duplicate

Issue `PATCH` accepts optional `duplicateOfNumber` with `status: CLOSED` and `closeReason: DUPLICATE`. The number is a positive integer scoped to the current project. An invalid target, a self-reference or a relationship that would create a cycle returns 400 `VALIDATION_ERROR`. Chains are allowed when acyclic. Existing lifecycle rules still apply, including the requirement that a verified issue must close as `RESOLVED`.

Relationship changes and issue deletion take the organization lock before the issue lock. A closure writes the relationship and historical target number in `ISSUE_CLOSED.newValue.duplicateOfNumber` in the same transaction. Closing without a target records null. An already closed issue cannot be assigned a different target. Repeating the same target preserves the original closure and history. Reopening clears the active relationship. Deleting the target clears incoming links with `ON DELETE SET NULL`. Both operations preserve historical closure entries of surviving issues.

Team issue detail and mutations returning issue detail include:

```json
{
  "duplicateOfNumber": 12,
  "duplicates": {
    "issues": [{ "number": 35, "title": "Checkout button covered on mobile" }],
    "hasMore": false
  }
}
```

`duplicateOfNumber` is null when there is no active target. The reverse list includes only the current project's direct incoming links, up to 20 in descending issue-number order. `hasMore` signals that additional links exist. Widget, client-progress and public approval responses omit these fields.

## 8. Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Bad body or fields |
| 403 | `AI_DISABLED` | Server gate is open and the workspace switch is off |
| 403 | `FORBIDDEN` / `EMAIL_NOT_VERIFIED` | Role or unverified email |
| 404 | `NOT_FOUND` | Issue or suggestion outside the caller's project |
| 409 | `AUTH_ACTOR_MISMATCH` | Expected actor differs |
| 409 | `AI_REQUEST_IN_PROGRESS` | Same mutation ID still running |
| 409 | `IDEMPOTENCY_KEY_REUSED` | Mutation ID reused for another issue or kind within the caller's workspace |
| 409 | `AI_SUGGESTION_STALE` | Issue changed since the suggestion |
| 409 | `AI_SUGGESTION_CLOSED` | Suggestion is ineligible for the requested decision |
| 429 | `AI_LIMIT_REACHED` | Monthly limit; `details.resetsAt` |
| 429 | `TOO_MANY_REQUESTS` | Per-member rate limit |
| 503 | `AI_UNAVAILABLE` | Release disabled, no credentials, unsafe input (`INVALID_INPUT`, before reservation), a single request larger than the Groq per-minute budget (`TOO_LARGE`, nothing reserved), timeout, refusal, invalid output, provider error or exhausted provider capacity (`RATE_LIMITED`). See `details.reason` and optional `details.retryAt` |

Model output, issue text, provider error details and API keys stay out of logs and error messages. The record retains the safe error code and available token counts.

## 9. Backend tests

- Global release disabled, workspace switch off, no credentials, unverified member and other-project access are refused before model invocation or reservation. A production opt-in cannot override the freeze.
- Monthly limit under concurrent requests never exceeds the limit; failed calls count.
- Mutation ID replay makes one model call.
- Output that fails the schema, a refusal, a timeout and `max_tokens` all end `FAILED` with 503.
- Apply writes normal activity rows plus `AI_SUGGESTION_APPLIED`, rejects stale and closed suggestions, never touches description or priority.
- Duplicate check drops invented numbers; no candidates means no call.
- Inputs never contain guest identity, comments or full URLs (assert on the stored `input`).
- Tests use an injected fake model client. No test calls the real API.

## 10. Evaluation before launch (BE-5)

BE-5 is deferred because an input transformation can produce a recognizable credential after the secret scan. The production freeze stays in place until input normalization and final-input checks are corrected, independently reviewed, and validated through controlled synthetic and held-out evaluation. The implemented output, authorization, retention, metadata and versioning protections remain in place. [Release status and historical evidence](../evaluations/phase-8-ai-evaluation.md#current-release-status)

## 11. Frontend handover

**Workspace settings (FE-1).** Load the state with `aiSettingsResponseSchema`. Owners can manage the workspace preference and everyone else sees it read-only. When `available` is false, show generation as unavailable even if `enabled` is true. Offer generation only when both are true. Keep the usage meter and historical suggestions separate from generation availability.

**Issue page (FE-2, FE-3).** "Suggest a clearer write-up" sends a new `clientMutationId` per click and keeps it for retries. Show the suggestion labelled "AI suggestion", next to the current values, each field editable with its own checkbox, then "Apply selected". Show the client's description unchanged and labelled as the client's words. Offer "Ask the client" to prefill a public comment from selected questions. Show steps and acceptance criteria as editable lists. On 409 `AI_SUGGESTION_STALE`, say the issue changed and offer a new suggestion.

**Duplicates (FE-4).** Always load the free `/similar` panel independently. Gate only "Check with AI", which shows each match with its verdict and reason. Closing as duplicate offers a "Duplicate of #" picker. For either generation action, treat `AI_UNAVAILABLE` with reason `RELEASE_DISABLED` as unavailable and refresh settings rather than automatically retrying.

**Coding agents.** Token management and agent timeline work can ship independently of AI generation. Follow the [MCP frontend handover](agent-access-v1.md#8-frontend-handover-fe-1).

Render all AI output and client text as plain text.

## 12. Rollout

Run `pnpm --filter @pinforth/api exec prisma migrate deploy` before starting the updated API and regenerate Prisma through the build. After the AI foundation and budget migrations, Prisma applies the write-up and duplicate migrations, the two MCP migrations in author-kind then agent-access order, and `20261212120000_ai_suggestion_safety_policy`. The duplicate migration requires permission to install `pg_trgm` if it is absent. The policy migration adds a nullable version column and preserves historical records. The server release gate adds no migration. Set `NODE_ENV=production` on production API instances.

Pre-launch BE-6 uses `20261224000000_ai_quota_retention`. Apply it with the normal migration deploy before starting the updated API and regenerate Prisma. Its up migration and `down.sql` are guarded for replay. Rollback restores NOT NULL and cascading issue/project foreign keys only when no orphaned rows exist; otherwise it fails atomically without deleting usage. Restore valid references before attempting rollback; never discard usage to make rollback succeed.

## 13. Follow-up fixes

Moved to the [pre-launch cleanup](pre-launch-cleanup-v1.md). BE-F1 to BE-F9 are now BE-1 to BE-10 there (BE-F2 and BE-F4 were widened, and BE-F5 was narrowed), and FE-F1 and FE-F2 are FE-1 and FE-4. Don't create coding-agent tokens or lift the production AI freeze until its steps 1 and 2 have shipped.
