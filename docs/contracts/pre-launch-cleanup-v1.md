# Pinforth: Pre-launch Cleanup (v1)

**Status:** Planned
**Date:** 2026-12-24
**Source:** independent reviews of `main` at `33ed7c2` (after #73), covering phases 7 to 10. Every item below was confirmed in the code.
**Replaces:** [ai-assist-v1 §13](ai-assist-v1.md#13-follow-up-fixes) and [agent-access-v1 §10](agent-access-v1.md#10-follow-up-fixes). None of those fixes had shipped; they are all carried here.

This is the last work before the production launch. When it is merged and the re-review in §6 comes back clean, there are no known open issues.

Each fix updates the contract section it changes and adds the tests listed with it. Line numbers refer to `33ed7c2`.

---

## 1. Backend

### A. Security: before agent tokens or AI generation are enabled in production

**BE-1. JSON-RPC batches bypass the `/mcp` rate limits** (medium; was BE-F1)
- **Issue:** the per-token and per-IP limits count HTTP requests, but the MCP SDK accepts batches of up to 100 calls (`agent-mcp.routes.js:34-42`). A token can make about 30,000 calls in 15 minutes. A batch of 100 `add_internal_note` calls runs 100 transactions that all lock the same token row, which can drain the shared database pool.
- **Fix:** reject an array body with 400 and a JSON-RPC error before `transport.handleRequest`.
- **Tests:** a batch gets 400 and runs no tool. Single calls and the limits behave as before.
- **Contract:** agent-access-v1 §3 states that batches are rejected.

**BE-2. Coding agents receive credentials and emails** (medium; was BE-F2, widened)
- **Issue:** `agentText` (`agent-serialization.js:21-28`) only redacts `pf_`, `gsk_` and `sk-ant-` tokens. GitHub tokens, `github_pat_`, AWS keys, JWTs, `Bearer …` values and `password=` in descriptions, comments and repro steps reach the agent and its model provider unchanged. Separately, `safeAgentUrl` (`:3-15`) keeps the URL path as is, so `pageUrl` and `environment.url` can carry an email (also `%40`-encoded) or a token in the path.
- **Fix:** `agentText` uses the same patterns as `ai-secrets.js` (`redactAiSecrets`). `safeAgentUrl` decodes the path, applies the same email and token redaction, then rebuilds the URL.
- **Tests:** each pattern in `ai-secrets.js` is redacted in `get_issue` text fields and comments. An email (plain and `%40`), a `pf_…` and a `ghp_…` token in a `pageUrl` path are redacted.
- **Contract:** agent-access-v1 §4.2 lists the redacted patterns by reference to `ai-secrets.js`.

**BE-3. A secret split by a control character reaches the AI provider** (low; was BE-F5)
- **Issue:** `ai-input.js:25-26` redacts before it strips control characters, so `ghp_ABC\u0001DEF…` becomes a whole token after stripping. The later pass (`:31-35`) catches `AKIA`, `sk-ant-` and `password=` but not the patterns that only live in `ai-secrets.js` (GitHub, Slack, Google keys, `sk-proj-`, PEM keys, auth headers, card numbers).
- **Fix:** normalise first (strip control characters, NFKC), then redact. Before sending, check the final request with `hasAiSecretPattern` and refuse with `INVALID_INPUT` on a hit.
- **Tests:** split, encoded and mixed-case tokens of every `ai-secrets.js` pattern never reach the provider.
- The explicit `AI_GENERATION_ENABLED` opt-in from the original BE-F5 already exists (`env.js:57,132`); no change there.

**BE-4. A missing `NODE_ENV` in production opens the AI gate** (low; new)
- **Issue:** `NODE_ENV` defaults to `development` (`env.js:17-19`). A production host with `AI_GENERATION_ENABLED=true` and no `NODE_ENV` passes the gate (`env.js:132`), and Anthropic's local profile is allowed (`ai-client.js:12`).
- **Fix:** the AI gate and `allowLocalProfile` read whether `NODE_ENV` was set explicitly, not its default. When `AI_GENERATION_ENABLED=true` and `NODE_ENV` is unset, the API refuses to start with a clear message.
- **Tests:** with `NODE_ENV` unset and the opt-in on, startup fails; with `NODE_ENV=development` set explicitly, behaviour is unchanged.

### B. AI correctness: before lifting the production AI freeze

**BE-5. The Groq token estimate rejects most duplicate checks** (medium; was BE-F3)
- **Issue:** `estimateTokens` (`groq-ai-client.js:76`) counts bytes as tokens, about four times too high. With `GROQ_TPM=8000`, a duplicate check with five ordinary candidates (estimate 8,503) or a write-up with a description over about 1,700 characters always returns `RATE_LIMITED` with no `retryAt` (`ai-provider-budget.js:37-39`), even on an idle budget.
- **Fix:** estimate `ceil(bytes / 3) + 256 +` the output budget. When one request alone exceeds `GROQ_TPM`, return 503 `AI_UNAVAILABLE` with `details.reason = TOO_LARGE` and reserve nothing. For duplicate checks, trim candidates (15, 10, 5) until the request fits before giving up.
- **Tests:** 15 ordinary candidates fit the default budget. An oversized request returns `TOO_LARGE` with no reservation. A busy budget still returns `RATE_LIMITED` with `retryAt`.
- **Contract:** ai-assist-v1 §4.1 describes the estimate and `TOO_LARGE`.

**BE-6. Deleting issues or projects gives AI quota back** (medium; was BE-F4, widened)
- **Issue:** usage is counted from `AiSuggestion` rows (`ai-workspace.js:21`, by `organizationId`), and those rows cascade with their issue and their project (`schema.prisma:556-557`). Deleting an issue or a project resets the monthly and per-member counts. For the paid provider this is the only in-app spend cap.
- **Fix:** one migration makes `issueId` and `projectId` nullable and changes both foreign keys to `ON DELETE SET NULL`. Every statement is guarded so a re-run is a no-op, and `down` is guarded the same way. Counting by `organizationId` keeps working. Issue- and project-scoped reads already filter by id, so orphaned rows never appear.
- **Tests:** deleting an issue, and deleting a project, leaves `usedThisMonth` and the per-member count unchanged. Orphaned suggestions are never returned. Running the migration twice is a no-op.
- **Contract:** ai-assist-v1 §5: "issue and project SET NULL; counts survive deletion".

**BE-7. A finished suggestion can't be replayed after AI is turned off** (low; was BE-F6)
- **Issue:** `AI_DISABLED` and `NO_CREDENTIALS` are checked before the idempotency lookup (`ai-suggestions.service.js:208-215`), against ai-assist-v1 §5.
- **Fix:** look up the key first and return the stored terminal suggestion. `RELEASE_DISABLED` keeps its documented order.
- **Test:** a finished key replayed with the workspace switch off returns 200 and the stored suggestion.

**BE-8. `model` records the configured model, not the one that answered** (low; was BE-F7)
- **Issue:** `ai-provider-result.js:58` stores `configuredModel`. Groq's `data.model` and Anthropic's `response.model` are never read, and Anthropic fallbacks are on (`anthropic-ai-client.js:74-75`).
- **Fix:** store the provider's response model, falling back to the configured one only when the provider omits it.
- **Test:** a faked fallback response stores the responding model.

**BE-9. The evaluation script spends the production Groq budget unrecorded** (low; was BE-F8)
- **Issue:** `evaluation/run.js:518` uses `GROQ_API_KEY` and writes no `AiProviderUsage`.
- **Fix:** require a separate `GROQ_EVAL_API_KEY` and refuse to run when it equals `GROQ_API_KEY`.

**BE-10. Allowed models don't match the contract** (low; was BE-F9)
- **Issue:** the Groq client accepts `qwen/qwen3.8-27b` (`groq-ai-client.js:8-9`), which ai-assist-v1 §2 doesn't list. An unknown `AI_MODEL` is reported as `NO_CREDENTIALS` (`:54`).
- **Fix:** list Qwen in §2 as the evaluated preview alternative (see the phase 8 evaluation). The API refuses to start when `AI_MODEL` isn't in the Groq allowlist.
- **Test:** an unknown Groq model fails at startup with a clear message.

### C. Phases 9 and 10

**BE-11. A retried test result can get 403 after it was saved** (medium)
- **Issue:** in recording a test result, the `QA_ROLE_REQUIRED` check (`issues.service.js:914-916`) runs before the replay lookup (`~:936`). If a QA member's response is lost and an admin then removes their QA label or turns the setting on, the retry gets 403 and the form shows "only QA members" for a result that was stored.
- **Fix:** move the QA check after the replay block, before the own-fix rule. This still matches team-and-integrations-v1 §2.3.
- **Test:** a stored result replayed after the QA label is removed returns 200 and the stored result; a new result is still refused.

**BE-12. The issue list filters by one status and one priority only** (medium)
- **Issue:** `listIssuesQuerySchema` (`issues.schemas.js:25-27`) accepts a single `status` and `priority`. The workspace overview's "Open", "High priority" and "Assigned to me" numbers can't link to a list that matches them.
- **Fix:** accept comma-separated `status` and `priority` (each value validated against the enum, no duplicates) and filter with `in`. A single value behaves as before. `totalFiltered` counts the combined filter.
- **Tests:** `status=NEW,IN_PROGRESS,READY_FOR_VERIFICATION` and `priority=HIGH,CRITICAL` return exactly the overview's issues; an unknown value is 400; single values are unchanged.
- **Docs:** the "Listing & Status Counts" line in the README API reference.

**BE-13. Evidence can be uploaded to a closed approval request** (low)
- **Issue:** `attachments.service.js:60-62` checks only that the request exists. A manager can upload evidence to a withdrawn or approved request. It can never be used, but it holds storage and one of the 30 pending-upload slots for 24 hours.
- **Fix:** add `status: "OPEN"` to that lookup and return 409 `APPROVAL_NOT_OPEN` for a closed request.
- **Test:** upload to a withdrawn request returns 409 and stores nothing.

**BE-14. Copied checklist ticks keep the original person's note** (low)
- **Issue:** copying ticks (`checklists.service.js:195-206`) writes the source note with `checkedById` set to the copier, so the screen shows Alice's note as Bob's.
- **Fix:** copy ticks without the note (`note: null`). The "copied from {label}" tag stays; the copier can add their own note.
- **Test:** a copied tick has no note and keeps `copiedFromDeploymentId`.

**BE-15. The sign-off PDF fingerprint depends on a live name** (low; can't happen today)
- **Issue:** the fingerprint input uses `decision.recordedBy?.name` (`signoff-pdf.js:52-53, 85-86`). There is no rename route yet, but adding one would change the fingerprint of every PDF already issued.
- **Fix:** put `recordedById` and the method in the fingerprint input instead of the name. The printed text still shows the name.
- **Test:** changing the recorder's name in the database leaves the fingerprint unchanged.

**BE-16. The old link route reports the wrong error on a closed request** (low)
- **Issue:** on `POST …/approval-requests/:id/link`, a closed request with several approvers gets 409 `APPROVER_REQUIRED` (`approvals.service.js:372-373`) instead of `APPROVAL_NOT_OPEN`.
- **Fix:** in that branch, throw `APPROVAL_NOT_OPEN` when the request isn't open, otherwise `APPROVER_REQUIRED`.
- **Contract:** release-signoff-v1 §7 table row for the old route.

**BE-17. Dead per-approver limit on on-behalf notices** (cleanup)
- **Issue:** `approval-on-behalf-email.service.js:16-22` limits notices to 3 per approver, but each approver can have only one decision, so it can never trigger.
- **Fix:** remove `perApprover`; keep the 20-per-organization hourly limit.
- **Contract:** release-signoff-v1 §5: "one notice per decision, at most 20 per organization per rolling hour".

### D. Phase 7

**BE-18. Re-sent widget feedback shows the guest the team's status and assignee** (low)
- **Issue:** both replay paths (`widget.service.js:296-307` and `:383-394`) return `toWidgetIssueResponse(existing)`, which includes the current raw `status` and `assignee` (`:66, 89-94`). A guest re-sending the same report after the team has worked on it sees, for example, `READY_FOR_VERIFICATION` and the assignee's name, against client-progress-v1 §2.
- **Fix:** on replay, return the same shape as a first submission: `status: "NEW"`, `assignee: null`, and the original `updatedAt`.
- **Test:** replay after assignment and a status change returns `NEW` and no assignee.
- **Contract:** a note under the widget issue response in guest-feedback-v1 §5.

**BE-19. Re-sending a reply the team deleted returns it as sent** (low)
- **Issue:** the reply replay lookup (`widget-reports.service.js:145-152`) ignores `deletedAt`. If an admin deletes a guest's reply before the guest's retry, the widget shows "Reply sent." and adds it to the thread until the next reload.
- **Fix:** when the replayed row is deleted, return 404 `NOT_FOUND` (the widget already handles it).
- **Test:** replaying a deleted reply returns 404 and enqueues nothing.
- **Contract:** client-progress-v1 §9 states what a replay of a deleted reply returns.

---

## 2. Frontend

**FE-1. Say "too large" only when it is** (after BE-5; was FE-F1)
- `describeAiFailure` (`apps/web/src/lib/ai/api.ts:164-167`) maps `TOO_LARGE` to "This issue has too much text for the AI service right now", and stops treating a `RATE_LIMITED` without `retryAt` as "too large". Today a busy budget is reported as "too large".

**FE-2. Overview numbers link to matching lists** (after BE-12)
- `overviewHref` (`apps/web/src/lib/organizations/overview-api.ts:29-40`):
  - Open → `issues?status=NEW,IN_PROGRESS,READY_FOR_VERIFICATION`
  - High priority → the same, plus `&priority=HIGH,CRITICAL`
  - Assigned to me → `issues?assignee=me&status=NEW,IN_PROGRESS,READY_FOR_VERIFICATION` (today it also lists verified and closed issues, so the list is longer than the number)
- The issue list page reads and keeps the comma-separated values; the filter controls show them.

**FE-3. "Reported on" opens the deployment history**
- `EnvironmentDeployments` (`apps/web/src/components/deployments/environment-deployments.tsx:37`) starts closed and ignores the URL hash. On mount, and once the project has loaded, if `location.hash` is `#deployments-{id}`, open the history and scroll to it (as `email-notifications.tsx:41` already does).

**FE-4. Stale comments**
- `canDeleteComment` (`apps/web/src/lib/issues/timeline.ts:169`): the comment says client replies can't be deleted; owners and admins can.
- `overview-api.ts` cites §5 for the overview (it is §4); `qa-policy-card.tsx` cites §3 for work roles (it is §2).

---

## 3. Contract-only updates

- **release-signoff-v1:** §5 notice limit (BE-17); the line saying the PDF shows the evidence count becomes "the team PDF"; §7 old-route error (BE-16).
- **team-and-integrations-v1:** status line becomes "Implemented"; §3 adds: "Deploy tokens belong to the environment. They stay active when their creator is demoted or leaves; managers revoke them."
- **ai-assist-v1:** §13 is replaced by a pointer to this document; §2, §4.1, §5 as above.
- **agent-access-v1:** §10 is replaced by a pointer to this document; §3, §4.2 as above.

---

## 4. Order

| Step | Backend | Frontend | Why first |
| --- | --- | --- | --- |
| 1 | BE-1 to BE-4 | — | Security; blocks agent tokens and AI in production |
| 2 | BE-5 to BE-10 | FE-1 | AI correctness; BE-6 has a migration |
| 3 | BE-11 to BE-17 | FE-2, FE-3 | Phases 9 and 10; FE-2 needs BE-12 |
| 4 | BE-18, BE-19 | FE-4 | Phase 7 and comments |

Steps can ship as separate PRs. BE-6 ships in its own PR because of the migration.

---

## 5. Checked, no change

These came up in review and were confirmed not to need a change:

- **Version-1 approval requests report the checklist as changed.** Accurate: items were added after the request was sent.
- **The client approval page's status check.** It uses the server's status for single-approver requests; the looser check can't be reached.
- **Emails in the client sign-off PDF.** The client PDF shows no emails; only the team PDF does.
- **The deploy-token migration has no re-run guards.** It is already applied and recorded by Prisma, runs in one transaction, and is never re-run by `migrate deploy`. Editing an applied migration would change its checksum, which is riskier than the gap.
- **Guest feedback email batches have no row cap.** Each run is bounded by the per-recipient rate limits; acceptable for launch.
- **The evaluation script without a separate key** is contained today by the AI gate and hard caps; BE-9 closes it before the freeze lifts.

---

## 6. Done when

1. All PRs above are merged into `main` with CI passing, including the API tests.
2. An independent review of `main` across phases 7 to 10 reports no open findings.
3. Then the production launch (phase 11) starts.
