/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@/lib/issues/api";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...props }, children),
}));
vi.mock("@/lib/auth/context", () => ({ useAuth: () => ({ user: { id: "a8db7d04-35bf-4ff0-aa24-f111d5749a45" } }) }));

import { AgentTokensSection } from "@/components/agents/agent-tokens-section";
import { AiSettingsCard } from "@/components/ai/ai-settings-card";
import { SimilarIssues } from "@/components/ai/similar-issues";
import { WriteUpPanel } from "@/components/ai/write-up-panel";

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ID = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";
const issue = {
  id: ID, number: 7, title: "Checkout broken", type: "BUG", status: "NEW", reproSteps: [], acceptanceCriteria: [],
  updatedAt: "2026-12-13T09:00:00.000Z",
} as unknown as Issue;
const output = {
  title: "Checkout button hidden on narrow screens", type: "BUG", reproSteps: ["Open /checkout"],
  acceptanceCriteria: ["Visible at 320px"], clarifyingQuestions: ["Which phone?"], confidence: "MEDIUM",
};
const suggestion = (over: Record<string, unknown> = {}) => ({
  id: ID, issueId: ID, status: "READY", requestedBy: null, provider: "groq", model: null, errorCode: null, appliedFields: [],
  createdAt: "2026-12-13T09:00:00.000Z", completedAt: null, decidedAt: null, kind: "WRITE_UP", output, ...over,
});

type Route = [method: string, path: RegExp, answer: (body: unknown) => [number, unknown]];
let calls: Array<{ method: string; url: string; body: unknown }> = [];
function serve(...routes: Route[]) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: String(url), body });
    const route = routes.find(([m, path]) => m === method && path.test(String(url)));
    if (!route) throw new Error(`Unexpected ${method} ${url}`);
    const [status, data] = route[2](body);
    return new Response(JSON.stringify(status < 300 ? { success: true, data } : data), { status, headers: { "Content-Type": "application/json" } });
  }));
}

let root: Root | null = null;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (label: string) => {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
};
const click = async (label: string) => { await act(() => button(label).click()); await flush(); };
async function render(element: React.ReactElement) {
  await act(() => root?.render(element));
  await flush();
}

describe("write-up panel", () => {
  const props = {
    orgId: ORG, projectSlug: "site", issue, aiReady: true, meId: "a8db7d04-35bf-4ff0-aa24-f111d5749a45", locked: false,
    onApplied: vi.fn(), onCommentPosted: vi.fn(), onLogin: vi.fn(),
  };

  it("asks for a suggestion, then applies only the ticked parts and re-reads the issue", async () => {
    serve(
      ["GET", /\/ai\/suggestions\?kind=WRITE_UP$/, () => [200, { suggestions: [] }]],
      ["POST", /\/ai\/write-up$/, () => [201, { suggestion: suggestion() }]],
      ["POST", /\/apply$/, () => [200, { suggestion: suggestion({ status: "APPLIED", appliedFields: ["title"] }) }]],
    );
    const onApplied = vi.fn();
    await render(createElement(WriteUpPanel, { ...props, onApplied }));
    expect(container.textContent).toContain("AI suggestion");

    await click("Suggest a clearer write-up");
    expect(container.textContent).toContain("The client’s own description stays as it is");
    // Steps and criteria start ticked because the issue has none; untick them.
    for (const label of ["Steps to reproduce (one per line)", "Acceptance criteria (one per line)"]) {
      const box = [...container.querySelectorAll("label")].find((item) => item.textContent === label)!.querySelector("input")!;
      await act(() => box.click());
    }
    await click("Apply selected");
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { fields: { title: "Checkout button hidden on narrow screens" } } });
    expect(onApplied).toHaveBeenCalled();
    expect(container.textContent).toContain("The last suggestion was applied");
  });

  it("explains a server that can't run AI and keeps an open suggestion usable", async () => {
    serve(
      ["GET", /\/ai\/suggestions/, () => [200, { suggestions: [] }]],
      ["POST", /\/ai\/write-up$/, () => [503, { success: false, code: "AI_UNAVAILABLE", message: "x", details: { reason: "RELEASE_DISABLED" } }]],
    );
    await render(createElement(WriteUpPanel, props));
    await click("Suggest a clearer write-up");
    expect(container.textContent).toContain("aren’t available on this server");

    serve(["GET", /\/ai\/suggestions/, () => [200, { suggestions: [suggestion()] }]]);
    await act(() => root?.render(createElement("div")));
    await render(createElement(WriteUpPanel, { ...props, aiReady: false }));
    expect(container.textContent).toContain("Apply selected");
    expect(container.textContent).not.toContain("Suggest a clearer write-up");
  });

  it("shows nothing when AI can't run and nothing is waiting", async () => {
    serve(["GET", /\/ai\/suggestions/, () => [200, { suggestions: [suggestion({ status: "DISMISSED" })] }]]);
    await render(createElement(WriteUpPanel, { ...props, aiReady: false }));
    expect(container.textContent).toBe("");
  });
});

describe("similar issues", () => {
  it("lists similar titles without AI and offers closing as a duplicate", async () => {
    serve(
      ["GET", /\/similar$/, () => [200, { issues: [{ number: 3, title: "Cart covers checkout", status: "IN_PROGRESS", closeReason: null, score: 0.6 }] }]],
      ["GET", /\/ai\/suggestions\?kind=DUPLICATES$/, () => [200, { suggestions: [] }]],
      ["POST", /\/ai\/duplicates$/, () => [201, { suggestion: suggestion({ kind: "DUPLICATES", output: { matches: [{ number: 3, verdict: "SAME_PROBLEM", reason: "Same cart bar." }] } }) }]],
    );
    const onCloseAsDuplicate = vi.fn();
    await render(createElement(SimilarIssues, {
      orgId: ORG, projectSlug: "site", issue, issueHref: (n: number) => `/issues/${n}`, aiReady: true,
      meId: "a8db7d04-35bf-4ff0-aa24-f111d5749a45", onCloseAsDuplicate,
    }));
    expect(container.querySelector('a[href="/issues/3"]')?.textContent).toBe("#3");

    await click("Check for duplicates with AI");
    expect(container.textContent).toContain("AI: Likely the same problem.");
    await click("Close this issue as a duplicate of #3");
    expect(onCloseAsDuplicate).toHaveBeenCalledWith(3);
  });
});

describe("workspace AI settings", () => {
  it("shows a member the switch read-only and says when the server keeps AI off", async () => {
    serve(["GET", /\/ai-settings$/, () => [200, { enabled: true, available: false, monthlyLimit: 300, usedThisMonth: 4, resetsAt: "2027-01-01T00:00:00.000Z" }]]);
    await render(createElement(AiSettingsCard, { orgId: ORG, isOwner: false }));
    expect(container.textContent).toContain("aren’t available on this server right now");
    expect(container.textContent).toContain("4 of 300 AI requests used");
    expect(container.querySelector<HTMLInputElement>('input[role="switch"]')?.disabled).toBe(true);
  });
});

describe("coding-agent tokens", () => {
  const token = {
    id: ID, name: "Bot", canAddNotes: true, createdBy: { id: "a8db7d04-35bf-4ff0-aa24-f111d5749a45", name: "Priya" },
    createdAt: "2026-12-13T09:00:00.000Z", expiresAt: "2099-03-13T09:00:00.000Z", lastUsedAt: null, revokedAt: null,
  };

  it("creates a token and shows its setup command once", async () => {
    serve(
      ["GET", /\/agent-tokens$/, () => [200, { tokens: [] }]],
      ["POST", /\/agent-tokens$/, () => [201, { token, secret: `pf_mcp_${"a".repeat(43)}` }]],
    );
    await render(createElement(AgentTokensSection, { orgId: ORG, projectSlug: "site", canManage: true }));
    expect(container.textContent).toContain("No tokens yet.");

    await click("Create token");
    const name = container.querySelector<HTMLInputElement>("#agent-token-name")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Bot");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ name: "Bot", expiresInDays: 90, canAddNotes: true });
    expect(container.querySelector<HTMLTextAreaElement>("#agent-setup-command")?.value)
      .toContain(`--header "Authorization: Bearer pf_mcp_${"a".repeat(43)}"`);
    expect(container.textContent).toContain("It won’t be shown again.");

    await click("Done");
    expect(container.querySelector("#agent-setup-command")).toBeNull();
  });

  it("lets members see tokens but not create or revoke them", async () => {
    serve(["GET", /\/agent-tokens$/, () => [200, { tokens: [token] }]]);
    await render(createElement(AgentTokensSection, { orgId: ORG, projectSlug: "site", canManage: false }));
    expect(container.textContent).toContain("Bot");
    expect(container.textContent).toContain("never used");
    expect([...container.querySelectorAll("button")].map((item) => item.textContent)).not.toContain("Revoke");
    expect([...container.querySelectorAll("button")].map((item) => item.textContent)).not.toContain("Create token");
  });
});
