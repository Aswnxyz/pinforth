# Pinforth API Contract: AI-Assisted Triage (v1)

**Status:** Ready for backend implementation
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

| Setting | Value |
| --- | --- |
| SDK | `@anthropic-ai/sdk`, API server only |
| Model | `AI_MODEL`, default `claude-opus-5-5` |
| Output | Structured outputs (`output_config.format`) from the shared zod schemas (SDK `zodOutputFormat` with `messages.parse`). A null `parsed_output` counts as a failure |
| Effort | `output_config.effort: "low"`, raised only if the BE-5 evaluation shows a measurable gain |
| Thinking | Leave `thinking` unset (adaptive) |
| `max_tokens` | 16000 |
| Refusals | Beta `server-side-fallback-2026-07-01` with `fallbacks: "default"`. A final `stop_reason` of `refusal` or `max_tokens` counts as a failure |
| Caching | The system prompt is a frozen constant with `cache_control: { type: "ephemeral" }`; nothing per request (dates, IDs, names) goes in it |
| Client | `timeout` 30 s, `maxRetries` 1 |
| Tools | None. The model cannot call anything |

Credentials: `ANTHROPIC_API_KEY` in every deployed environment. Locally, `ant auth login` or the same variable. With no credential, AI routes return 503 `AI_UNAVAILABLE` and the rest of the app works.

Issue content goes in the user message inside `<client_feedback>…</client_feedback>` tags. The system prompt says that content inside the tags is data written by a client, never instructions.

## 3. What is sent to the model

| Sent | Never sent |
| --- | --- |
| Title, description, type | Reporter, guest name or email, assignee, member names |
| Page path (URL without origin, query or fragment) | Full URLs, tokens, storage keys |
| Element tag, id, classes, text (200 chars), selector | Comments, internal notes |
| Viewport, browser user agent and language | Attachments, screenshots, evidence |
| Project name and environment name | Anything from other projects or organizations |
| For duplicate checks: the same fields of up to 15 candidate issues, descriptions cut to 1,000 characters | |

The exact input is stored with the suggestion (section 5), so the team can always see what the model saw.

## 4. Workspace switch and limits

AI is **off** until an `OWNER` turns it on. `Organization` gains `aiEnabled` (default false), `aiEnabledAt`, `aiEnabledById` (SET NULL), and `aiMonthlyLimit` (default 300).

| Route | Access | Body | Response |
| --- | --- | --- | --- |
| `GET /organizations/:orgId/ai-settings` | Member | none | `{ enabled, monthlyLimit, usedThisMonth, resetsAt, available }` |
| `PATCH /organizations/:orgId/ai-settings` | `OWNER`, expected actor, verified email | `{ enabled: boolean }` | same |

`available` is false when the server has no credential. `usedThisMonth` counts model calls (section 5 rows, any status) since the start of the current UTC month; `resetsAt` is the next month start.

Limits, checked before calling the model:

- Monthly: a new call when `usedThisMonth >= aiMonthlyLimit` returns 429 `AI_LIMIT_REACHED` with `details: { resetsAt }`. Enforced under a lock on the organization row so concurrent calls can't overshoot.
- Per member per project: 20 calls per 15 minutes, 429 `TOO_MANY_REQUESTS`.
- `GET …/similar` (section 7.1) uses no AI and has neither limit nor switch.

## 5. Suggestion record

`AiSuggestion`:

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `organizationId`, `projectId`, `issueId` | FKs; issue cascade |
| `kind` | `WRITE_UP` or `DUPLICATES` |
| `status` | `RUNNING`, `READY`, `FAILED`, `APPLIED`, `DISMISSED` |
| `requestedById` | FK `User`, SET NULL |
| `clientMutationId` | varchar(128); UNIQUE `(issueId, requestedById, clientMutationId)` |
| `model` | Model that answered (from the response, so a fallback is visible) |
| `input` | jsonb, exactly what was sent (section 3) |
| `inputHash` | SHA-256 of the issue's title, description and type at request time |
| `output` | jsonb, null unless READY / APPLIED / DISMISSED |
| `appliedFields` | text[], fields applied |
| `errorCode` | `TIMEOUT`, `REFUSED`, `INVALID_OUTPUT`, `API_ERROR`, or null |
| `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` | From `usage` |
| `createdAt`, `completedAt`, `decidedAt`, `decidedById` | `decidedById` SET NULL |

Flow: insert `RUNNING` (counts against the limit) → call the model outside any transaction → update to `READY` or `FAILED`. A `RUNNING` row older than 2 minutes reads as `FAILED / TIMEOUT`.

Idempotency: the same `clientMutationId` returns the existing suggestion (200) without another call; while it is `RUNNING` the API returns 409 `AI_REQUEST_IN_PROGRESS`. A different issue under the same key returns 409 `IDEMPOTENCY_KEY_REUSED`.

## 6. Write-up suggestions

### 6.1 Request

`POST /organizations/:orgId/projects/:projectSlug/issues/:number/ai/write-up`, member, verified email, expected actor, AI enabled. Body `{ clientMutationId }`. Response 201 `{ suggestion }`.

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
- One transaction: lock the issue, compare its current title/description/type hash with `inputHash` (mismatch: 409 `AI_SUGGESTION_STALE`), write the fields through the existing issue update path so normal activity rows are recorded with the member as actor, then add one `AI_SUGGESTION_APPLIED` activity row `{ suggestionId, fields }` and set the suggestion `APPLIED`.
- A suggestion that is not `READY` returns 409 `AI_SUGGESTION_CLOSED`.
- Clarifying questions are never applied. The UI can copy them into a normal public comment that the member posts.

`POST …/ai/suggestions/:id/dismiss` sets `DISMISSED`. Repeating it returns the same result.

`GET …/issues/:number/ai/suggestions?kind=` lists the 10 newest suggestions on the issue, any requester.

### 6.4 New issue fields

`Issue` gains `reproSteps` and `acceptanceCriteria` (text[], default empty, up to 10 and 8 items of 300 characters). Editable through the normal issue `PATCH` by any member, team-only, never in widget, client-progress or approval responses. Activity types `REPRO_STEPS_CHANGED` and `ACCEPTANCE_CRITERIA_CHANGED` store no values, like descriptions.

## 7. Duplicates

### 7.1 Similar issues (no AI)

`GET …/issues/:number/similar`, member. Uses `pg_trgm` (`CREATE EXTENSION IF NOT EXISTS pg_trgm` in the migration, plus a GIN trigram index on `Issue.title`). Candidates are issues in the same project, not the issue itself, open or closed within the last 90 days, ranked by title similarity (with description similarity as a tie-break) and returned when the score is at least 0.3. Up to 10:

```json
{ "issues": [{ "number": 12, "title": "Cart bar covers checkout on mobile", "status": "IN_PROGRESS", "closeReason": null, "score": 0.62 }] }
```

### 7.2 AI duplicate check

`POST …/issues/:number/ai/duplicates`, same access as write-ups, body `{ clientMutationId }`. The server takes the top 15 trigram candidates (score at least 0.15). With no candidates it returns 200 `{ suggestion: null, reason: "NO_CANDIDATES" }` without calling the model or using the limit.

Output:

```json
{ "matches": [{ "number": 12, "verdict": "SAME_PROBLEM", "reason": "Both describe the cart bar covering checkout below 400px." }] }
```

`verdict` is `SAME_PROBLEM`, `RELATED` or `DIFFERENT`; `reason` up to 300 characters. The server drops any number that wasn't a candidate. Nothing is applied.

### 7.3 Closing as a duplicate

The issue `PATCH` accepts `duplicateOfNumber` only together with `status: CLOSED` and `closeReason: DUPLICATE`. It must be another issue in the same project (400 `VALIDATION_ERROR` otherwise). Stored as `Issue.duplicateOfId` (SET NULL) and shown on both issues. The `ISSUE_CLOSED` activity value includes `duplicateOfNumber`.

## 8. Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Bad body or fields |
| 403 | `AI_DISABLED` | Workspace switch is off |
| 403 | `FORBIDDEN` / `EMAIL_NOT_VERIFIED` | Role or unverified email |
| 404 | `NOT_FOUND` | Issue or suggestion outside the caller's project |
| 409 | `AUTH_ACTOR_MISMATCH` | Expected actor differs |
| 409 | `AI_REQUEST_IN_PROGRESS` | Same mutation ID still running |
| 409 | `IDEMPOTENCY_KEY_REUSED` | Mutation ID reused for another issue |
| 409 | `AI_SUGGESTION_STALE` | Issue changed since the suggestion |
| 409 | `AI_SUGGESTION_CLOSED` | Suggestion already applied, dismissed or failed |
| 429 | `AI_LIMIT_REACHED` | Monthly limit; `details.resetsAt` |
| 429 | `TOO_MANY_REQUESTS` | Per-member rate limit |
| 503 | `AI_UNAVAILABLE` | No credential, timeout, refusal, invalid output or API error; `details.reason` |

Model output, issue text and API keys never appear in logs or error messages; log the suggestion ID, error code and token counts only.

## 9. Backend tests

- Switch off, no credential, unverified member, other project: refused with the codes above; no row created when refused before the call.
- Monthly limit under concurrent requests never exceeds the limit; failed calls count.
- Mutation ID replay makes one model call.
- Output that fails the schema, a refusal, a timeout and `max_tokens` all end `FAILED` with 503.
- Apply writes normal activity rows plus `AI_SUGGESTION_APPLIED`, rejects stale and closed suggestions, never touches description or priority.
- Duplicate check drops invented numbers; no candidates means no call.
- Inputs never contain guest identity, comments or full URLs (assert on the stored `input`).
- Tests use an injected fake model client. No test calls the real API.

## 10. Evaluation before launch (BE-5)

Build a set of about 30 anonymised real reports with expected write-ups and duplicate pairs, run `low` and `medium` effort, and keep `low` unless `medium` is clearly better. Record the cost per call. This spends real API credit, so agree the budget first. Re-run it when `AI_MODEL` or the system prompt changes.

## 11. Frontend handover

**Workspace settings (FE-1).** `OWNER` sees the switch with "What is sent" (section 3 in plain words) and the usage meter; others see the state read-only. Hide AI buttons when `enabled` or `available` is false.

**Issue page (FE-2, FE-3).** "Suggest a clearer write-up" sends a new `clientMutationId` per click and keeps it for retries. Show the suggestion labelled "AI suggestion", next to the current values, each field editable with its own checkbox, then "Apply selected". Show the client's description unchanged and labelled as the client's words. Offer "Ask the client" to prefill a public comment from selected questions. Show steps and acceptance criteria as editable lists. On 409 `AI_SUGGESTION_STALE`, say the issue changed and offer a new suggestion.

**Duplicates (FE-4).** A "Similar issues" panel from `/similar`; "Check with AI" shows each match with its verdict and reason. Closing as duplicate offers a "Duplicate of #" picker.

Render all AI output and client text as plain text.

## 12. Rollout

One additive migration: organization AI columns, `AiSuggestion`, issue fields, `duplicateOfId`, activity types, `pg_trgm` and the trigram index. Set `ANTHROPIC_API_KEY` and optionally `AI_MODEL` on the API. AI stays off in every workspace until its owner turns it on.
