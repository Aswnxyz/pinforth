import { afterEach, describe, expect, it, vi } from "vitest";
import { questionsComment } from "@/components/ai/ask-client";
import { initialChoice, prepareApply } from "@/components/ai/write-up-review";
import { checkItems, linesToItems, preparePlanUpdate } from "@/components/issues/issue-plan";
import {
  applyWriteUp,
  canGenerate,
  describeAiFailure,
  getAiSettings,
  getSimilarIssues,
  requestDuplicateCheck,
  requestWriteUp,
} from "@/lib/ai/api";
import { createAgentToken, revokeAgentToken, tokenState } from "@/lib/agents/api";
import { isIssue, type Issue } from "@/lib/issues/api";
import { issueReflects } from "@/lib/issues/issue-values";
import { prepareClose } from "@/lib/issues/lifecycle";
import { commentAuthorName, describeActivity } from "@/lib/issues/timeline";

/** Pins docs/contracts/ai-assist-v1.md and agent-access-v1.md for the team screens. */

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ACTOR = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const ISSUE_PATH = `/api/v1/organizations/${ORG}/projects/site/issues/7`;
const SUGGESTION_ID = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";

function stubFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settings = { enabled: true, available: false, monthlyLimit: 300, usedThisMonth: 12, resetsAt: "2027-01-01T00:00:00.000Z" };
const output = {
  title: "Checkout button hidden on narrow screens", type: "BUG" as const,
  reproSteps: ["Open /checkout", "Narrow the window"], acceptanceCriteria: ["Button visible at 320px"],
  clarifyingQuestions: ["Which phone?"], confidence: "MEDIUM" as const,
};
const suggestion = (over: Record<string, unknown> = {}) => ({
  id: SUGGESTION_ID, issueId: ORG, status: "READY", requestedBy: { id: ACTOR, name: "Priya" }, provider: "groq",
  model: "openai/gpt-oss-120b", errorCode: null, appliedFields: [], createdAt: "2026-12-13T09:00:00.000Z",
  completedAt: "2026-12-13T09:00:05.000Z", decidedAt: null, kind: "WRITE_UP", output, ...over,
});
const issue = { title: "Checkout broken", type: "BUG", reproSteps: [], acceptanceCriteria: ["Button visible at 320px"] } as unknown as Issue;

describe("AI client", () => {
  it("reads the settings and offers generation only when the workspace wants it and the server can run it", async () => {
    stubFetch({ success: true, data: settings });
    const outcome = await getAiSettings(ORG);
    expect(outcome).toMatchObject({ status: "success", data: settings });
    expect(canGenerate(settings)).toBe(false);
    expect(canGenerate({ ...settings, available: true })).toBe(true);
    expect(canGenerate({ ...settings, available: true, enabled: false })).toBe(false);
    expect(canGenerate(null)).toBe(false);
  });

  it("asks for a write-up bound to the signed-in member and keeps the server's reason when it can't", async () => {
    const calls = stubFetch({ success: false, code: "AI_UNAVAILABLE", message: "Unavailable", details: { reason: "RELEASE_DISABLED" } }, 503);
    const outcome = await requestWriteUp(ORG, "site", 7, "m-1", ACTOR);
    expect(calls[0].url).toContain(`${ISSUE_PATH}/ai/write-up`);
    expect(calls[0].init.body).toBe(JSON.stringify({ clientMutationId: "m-1" }));
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(ACTOR);
    expect(outcome).toMatchObject({ status: "unavailable", reason: "RELEASE_DISABLED" });
    if (outcome.status !== "success") expect(describeAiFailure(outcome)).toContain("aren’t available on this server");
  });

  it("explains the monthly limit, a stale suggestion and a busy provider", () => {
    expect(describeAiFailure({ status: "limited", message: "x", resetsAt: "2027-01-01T00:00:00.000Z" })).toContain("used its AI requests");
    expect(describeAiFailure({ status: "conflict", message: "x", code: "AI_SUGGESTION_STALE" })).toContain("changed since");
    expect(describeAiFailure({ status: "unavailable", message: "x", reason: "RATE_LIMITED", retryAt: null })).toContain("busy");
    expect(describeAiFailure({ status: "unavailable", message: "x", reason: "TOO_LARGE", retryAt: null })).toContain("too much text");
    expect(describeAiFailure({ status: "unavailable", message: "x", reason: "INVALID_INPUT", retryAt: null })).toContain("password or key");
    expect(describeAiFailure({ status: "unavailable", message: "x", reason: "TIMEOUT", retryAt: null })).toContain("ask again");
    expect(describeAiFailure({ status: "forbidden", message: "x", code: "AI_DISABLED" })).toContain("turned off");
  });

  it("applies only the chosen fields and refuses an answer that isn't a suggestion", async () => {
    const calls = stubFetch({ success: true, data: { suggestion: suggestion({ status: "APPLIED", appliedFields: ["title"] }) } });
    expect((await applyWriteUp(ORG, "site", 7, SUGGESTION_ID, { title: "New" }, ACTOR)).status).toBe("success");
    expect(calls[0].url).toContain(`${ISSUE_PATH}/ai/suggestions/${SUGGESTION_ID}/apply`);
    expect(calls[0].init.body).toBe(JSON.stringify({ fields: { title: "New" } }));

    stubFetch({ success: true, data: { suggestion: { ...suggestion(), output: { ...output, priority: "HIGH" } } } });
    expect((await applyWriteUp(ORG, "site", 7, SUGGESTION_ID, { title: "New" }, ACTOR)).status).toBe("unavailable");
  });

  it("reads similar issues and an empty duplicate check", async () => {
    stubFetch({ success: true, data: { issues: [{ number: 3, title: "Cart", status: "NEW", closeReason: null, score: 0.5 }] } });
    expect(await getSimilarIssues(ORG, "site", 7)).toMatchObject({ status: "success", data: { issues: [{ number: 3 }] } });
    stubFetch({ success: true, data: { suggestion: null, reason: "NO_CANDIDATES" } });
    expect(await requestDuplicateCheck(ORG, "site", 7, "m-2", ACTOR)).toMatchObject({ status: "success", data: { suggestion: null } });
  });
});

describe("write-up review", () => {
  it("ticks only the parts that would change the issue", () => {
    expect(initialChoice(issue, output)).toEqual({ title: true, type: false, reproSteps: true, acceptanceCriteria: false });
  });

  it("sends the ticked, edited values and refuses an empty or oversized choice", () => {
    const values = { title: " Edited ", type: "DESIGN" as const, steps: "One\n\n Two ", criteria: "C" };
    expect(prepareApply({ title: true, type: false, reproSteps: true, acceptanceCriteria: false }, values))
      .toEqual({ fields: { title: "Edited", reproSteps: ["One", "Two"] } });
    expect(prepareApply({ title: false, type: false, reproSteps: false, acceptanceCriteria: false }, values)).toEqual({ error: expect.any(String) });
    expect(prepareApply({ title: false, type: false, reproSteps: true, acceptanceCriteria: false }, { ...values, steps: Array(11).fill("x").join("\n") }))
      .toEqual({ error: expect.stringContaining("10 lines") });
  });

  it("starts the client comment from the questions", () => {
    expect(questionsComment(["Which phone?", "Which page?"])).toBe("Could you help us with a few details?\n- Which phone?\n- Which page?");
    expect(questionsComment([])).toBe("");
  });
});

describe("steps, criteria and duplicates on the issue", () => {
  it("turns lines into items and sends only changed lists", () => {
    expect(linesToItems(" a \n\n b\r\nc ")).toEqual(["a", "b", "c"]);
    expect(checkItems(["x".repeat(301)], 10)).toContain("300");
    expect(preparePlanUpdate(issue, ["a"], ["Button visible at 320px"])).toEqual({ reproSteps: ["a"] });
    expect(issueReflects({ ...issue, reproSteps: ["a"] } as Issue, { reproSteps: ["a"] })).toBe(true);
    expect(issueReflects(issue, { duplicateOfNumber: 4 })).toBe(false);
  });

  it("closes as a duplicate of another issue, never of itself", () => {
    expect(prepareClose("NEW", { reason: "DUPLICATE", note: "", duplicateOf: "#12" }, 7))
      .toEqual({ input: { status: "CLOSED", closeReason: "DUPLICATE", duplicateOfNumber: 12 } });
    expect(prepareClose("NEW", { reason: "DUPLICATE", note: "", duplicateOf: "7" }, 7)).toEqual({ errors: { duplicateOfNumber: expect.any(String) } });
    expect(prepareClose("NEW", { reason: "DUPLICATE", note: "", duplicateOf: "twelve" }, 7)).toEqual({ errors: { duplicateOfNumber: expect.any(String) } });
    expect(prepareClose("NEW", { reason: "WONT_FIX", note: "", duplicateOf: "12" }, 7)).toEqual({ input: { status: "CLOSED", closeReason: "WONT_FIX" } });
  });

  it("reads issues with and without the new fields", () => {
    const base = {
      id: "i", number: 7, title: "t", type: "BUG", priority: "LOW", status: "NEW", source: "WIDGET", reporter: null,
      assignee: null, environment: null, commentsCount: 0, closeReason: null, createdAt: "x", updatedAt: "x",
      description: null, pageUrl: null, context: null, reportedOn: null, attemptCount: 0, pendingFix: null, verifiedOn: null,
      closeNote: null, closedAt: null, closedBy: null,
    };
    expect(isIssue(base)).toBe(true);
    expect(isIssue({ ...base, reproSteps: ["a"], acceptanceCriteria: [], duplicateOfNumber: 3, duplicates: { issues: [{ number: 9, title: "d" }], hasMore: false } })).toBe(true);
    expect(isIssue({ ...base, reproSteps: "a" })).toBe(false);
  });

  it("names agent notes after their token and describes the new history entries", () => {
    expect(commentAuthorName({ author: null, guest: null, agent: { tokenId: "t", name: "Priya’s Claude Code" } })).toBe("Priya’s Claude Code");
    const entry = { id: "a", type: "ACTIVITY" as const, actor: null, oldValue: null, newValue: null, createdAt: "x" };
    expect(describeActivity({ ...entry, activityType: "REPRO_STEPS_CHANGED" })).toBe("updated the steps to reproduce");
    expect(describeActivity({ ...entry, activityType: "AI_SUGGESTION_APPLIED" })).toBe("applied parts of an AI suggestion");
  });
});

describe("agent tokens client", () => {
  const token = {
    id: SUGGESTION_ID, name: "Bot", canAddNotes: true, createdBy: { id: ACTOR, name: "Priya" },
    createdAt: "2026-12-13T09:00:00.000Z", expiresAt: "2027-03-13T09:00:00.000Z", lastUsedAt: null, revokedAt: null,
  };

  it("creates a token bound to the signed-in member and refuses a malformed secret", async () => {
    const calls = stubFetch({ success: true, data: { token, secret: `pf_mcp_${"a".repeat(43)}` } }, 201);
    expect((await createAgentToken(ORG, "site", { name: "Bot" }, ACTOR)).status).toBe("success");
    expect(calls[0].url).toContain(`/api/v1/organizations/${ORG}/projects/site/agent-tokens`);
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(ACTOR);

    stubFetch({ success: true, data: { token, secret: "nope" } }, 201);
    expect((await createAgentToken(ORG, "site", { name: "Bot" }, ACTOR)).status).toBe("unavailable");
  });

  it("revokes and tells active, expired and revoked tokens apart", async () => {
    const calls = stubFetch({ success: true, data: { token: { ...token, revokedAt: "2026-12-13T10:00:00.000Z" } } });
    expect((await revokeAgentToken(ORG, "site", token.id, ACTOR)).status).toBe("success");
    expect(calls[0].init.method).toBe("DELETE");
    const now = Date.parse("2026-12-13T12:00:00.000Z");
    expect(tokenState(token, now)).toBe("active");
    expect(tokenState({ ...token, expiresAt: "2026-12-01T00:00:00.000Z" }, now)).toBe("expired");
    expect(tokenState({ ...token, revokedAt: "2026-12-13T10:00:00.000Z" }, now)).toBe("revoked");
  });
});
