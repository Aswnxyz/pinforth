/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...props }, children),
}));
vi.mock("@/lib/auth/context", () => ({ useAuth: () => ({ user: { id: "a8db7d04-35bf-4ff0-aa24-f111d5749a45" } }) }));

import { DeployTokens } from "@/components/deployments/deploy-tokens";
import { recorderLabel } from "@/components/deployments/deployment-history";
import { IssueFieldsPanel } from "@/components/issues/issue-fields-panel";
import { MemberWorkRoles } from "@/components/members/member-work-roles";
import { QaPolicyCard } from "@/components/members/qa-policy-card";
import { WorkspaceOverview } from "@/components/workspace/workspace-overview";
import { isDeployment, type Deployment } from "@/lib/deployments/api";
import { createDeployToken, deployTokenState, githubActionsSnippet, listDeployTokens } from "@/lib/deployments/deploy-tokens-api";
import { filtersFromSearch, isActor, isIssue, type Issue } from "@/lib/issues/api";
import { assigneeOptions } from "@/lib/issues/issue-loading";
import type { OrganizationSummary } from "@/lib/organizations/api";
import { listMembers, type OrganizationMember } from "@/lib/organizations/members-api";
import { loadWorkspaceOverview, overviewHref } from "@/lib/organizations/overview-api";
import { updateMemberWorkRoles, updateQaRequiredForTests } from "@/lib/organizations/work-roles-api";

/** Pins docs/contracts/team-and-integrations-v1.md §8 for the team screens. */

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ME = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const MEMBER = "3b0f4c52-8d0e-4a8c-9a37-0f7c7f2d6b11";
const ENV = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";
const TOKEN_ID = "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f";
const DEP = "d4e5f6a7-b8c9-4dab-9cde-f0123456789a";
const SECRET = `pf_dep_${"a".repeat(43)}`;
const AT = "2026-12-18T09:00:00.000Z";

type Route = [method: string, path: RegExp, answer: (body: unknown) => [number, unknown]];
let calls: Array<{ method: string; url: string; body: unknown; headers: Headers }> = [];
function serve(...routes: Route[]) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: String(url), body, headers: new Headers(init.headers) });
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
const checkbox = (label: string) => {
  const found = [...container.querySelectorAll("label")].find((item) => item.textContent?.includes(label))?.querySelector("input");
  if (!found) throw new Error(`Missing checkbox: ${label}`);
  return found;
};
async function render(element: React.ReactElement) {
  await act(() => root?.render(element));
  await flush();
}

const member = (over: Partial<OrganizationMember> = {}): OrganizationMember => ({
  id: MEMBER, role: "MEMBER", joinedAt: AT, user: { id: ME, name: "Priya", email: "priya@example.com" }, isYou: false,
  workRoles: ["DEVELOPER"], ...over,
});
const token = (over: Record<string, unknown> = {}) => ({
  id: TOKEN_ID, environmentId: ENV, name: "GitHub Actions", createdBy: { id: ME, name: "Sam" }, createdAt: AT,
  expiresAt: "2099-01-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, ...over,
});
const counts = { open: 4, highPriorityOpen: 1, waitingForTest: 2, awaitingApproval: 1, assignedToMe: 3 };
const overview = {
  totals: counts,
  projects: [{ ...counts, id: ENV, name: "Client site", slug: "client-site", latestDeployment: { label: "v1.4", environmentName: "Staging", createdAt: AT } }],
};

describe("work roles API", () => {
  it("sends the roles with the expected actor and returns the saved ones", async () => {
    serve(["PATCH", /\/members\/.+\/work-roles$/, () => [200, { member: { ...member(), workRoles: ["DEVELOPER", "QA"] } }]]);
    const outcome = await updateMemberWorkRoles(ORG, MEMBER, ["DEVELOPER", "QA"], ME);
    expect(outcome).toEqual({ status: "success", data: { workRoles: ["DEVELOPER", "QA"] } });
    expect(calls[0].body).toEqual({ workRoles: ["DEVELOPER", "QA"] });
    expect(calls[0].headers.get("X-Pinforth-Expected-Actor")).toBe(ME);
  });

  it("explains QA_MEMBER_REQUIRED in the contract's words", async () => {
    serve(["PATCH", /work-roles$/, () => [409, { success: false, code: "QA_MEMBER_REQUIRED", message: "server words" }]]);
    const outcome = await updateMemberWorkRoles(ORG, MEMBER, [], ME);
    expect(outcome).toMatchObject({ status: "rejected", code: "QA_MEMBER_REQUIRED", message: "Keep at least one QA member while this setting is on." });
  });

  it("never reads a malformed QA setting response as saved", async () => {
    serve(["PATCH", new RegExp(`/organizations/${ORG}$`), () => [200, { organization: { id: ORG } }]]);
    expect((await updateQaRequiredForTests(ORG, true, ME)).status).toBe("unavailable");
    expect(calls[0].body).toEqual({ qaRequiredForTests: true });
  });

  it("accepts members with work roles and rejects unknown roles", async () => {
    serve(["GET", /\/members$/, () => [200, { members: [member()] }]]);
    expect((await listMembers(ORG)).status).toBe("success");
    serve(["GET", /\/members$/, () => [200, { members: [member({ workRoles: ["TESTER" as never] })] }]]);
    expect((await listMembers(ORG)).status).toBe("unavailable");
  });

  it("adds the labels to assignee options", () => {
    expect(assigneeOptions([member({ workRoles: ["QA", "DEVELOPER"], isYou: true })])[0].label).toBe("Priya (you) · Developer, QA");
    expect(assigneeOptions([member({ workRoles: undefined })])[0].label).toBe("Priya");
  });

  it("keeps actors with valid work roles only", () => {
    expect(isActor({ id: ME, name: "Priya", workRoles: ["QA"] })).toBe(true);
    expect(isActor({ id: ME, name: "Priya", workRoles: ["BOSS"] })).toBe(false);
  });
});

describe("deploy tokens", () => {
  it("creates on the environment path with the expected actor", async () => {
    serve(["POST", new RegExp(`/environments/${ENV}/deploy-tokens$`), () => [201, { token: token(), secret: SECRET }]]);
    const outcome = await createDeployToken(ORG, "site", ENV, { name: "GitHub Actions", expiresInDays: 365 }, ME);
    expect(outcome.status).toBe("success");
    expect(calls[0].headers.get("X-Pinforth-Expected-Actor")).toBe(ME);
  });

  it("treats a malformed list as unavailable, never as empty", async () => {
    serve(["GET", /deploy-tokens$/, () => [200, { tokens: [{ id: "x" }] }]]);
    expect((await listDeployTokens(ORG, "site", ENV)).status).toBe("unavailable");
  });

  it("works out each token's state", () => {
    expect(deployTokenState(token())).toBe("active");
    expect(deployTokenState(token({ expiresAt: "2020-01-01T00:00:00.000Z" }))).toBe("expired");
    expect(deployTokenState(token({ revokedAt: AT }))).toBe("revoked");
  });

  it("gives a GitHub Actions step that keeps the secret out and labels each run uniquely", () => {
    const snippet = githubActionsSnippet("https://api.example.com/");
    expect(snippet).toContain("https://api.example.com/api/v1/deployments");
    expect(snippet).toContain("secrets.PINFORTH_DEPLOY_TOKEN");
    expect(snippet).toContain("github.run_number");
    expect(snippet).not.toContain("pf_dep_");
  });

  it("shows the secret once with the snippets, then lists the token", async () => {
    let created = false;
    serve(
      ["GET", /deploy-tokens$/, () => [200, { tokens: created ? [token()] : [] }]],
      ["POST", /deploy-tokens$/, () => { created = true; return [201, { token: token(), secret: SECRET }]; }],
    );
    await render(createElement(DeployTokens, { orgId: ORG, projectSlug: "site", environment: { id: ENV, name: "Staging" }, canManage: true }));
    expect(container.textContent).toContain("No deploy tokens yet.");
    await click("Create deploy token for Staging");
    const name = container.querySelector<HTMLInputElement>(`#deploy-token-${ENV}-name`)!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "GitHub Actions");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => container.querySelector("form")!.requestSubmit());
    await flush();
    const fields = [...container.querySelectorAll("textarea")].map((item) => item.value);
    expect(fields[0]).toBe(SECRET);
    expect(fields[1]).toContain("/api/v1/deployments");
    expect(container.textContent).toContain("It won’t be shown again.");
    expect(container.textContent).toContain("GitHub Actions");
    await click("Done");
    expect(container.querySelectorAll("textarea")).toHaveLength(0);
    expect(container.textContent).not.toContain(SECRET);
  });

  it("hides create and revoke from members who can't manage", async () => {
    serve(["GET", /deploy-tokens$/, () => [200, { tokens: [token()] }]]);
    await render(createElement(DeployTokens, { orgId: ORG, projectSlug: "site", environment: { id: ENV, name: "Staging" }, canManage: false }));
    expect(container.textContent).toContain("GitHub Actions");
    expect(container.textContent).not.toContain("Create deploy token");
    expect(container.textContent).not.toContain("Revoke");
  });
});

describe("deployment recorder", () => {
  const deployment = (over: Record<string, unknown> = {}) => ({
    id: DEP, environmentId: ENV, label: "v1.4", commitSha: null, url: null, notes: null, createdBy: null, createdAt: AT, ...over,
  });

  it("labels CI deployments and keeps member names", () => {
    expect(recorderLabel(deployment({ recordedBy: { kind: "TOKEN", id: TOKEN_ID, name: "GitHub Actions" } }) as Deployment))
      .toBe("Recorded by CI (GitHub Actions)");
    expect(recorderLabel(deployment({ createdBy: { id: ME, name: "Sam" }, recordedBy: { kind: "MEMBER", id: ME, name: "Sam" } }) as Deployment))
      .toBe("Sam");
  });

  it("accepts deployments without recordedBy and rejects a malformed one", () => {
    expect(isDeployment(deployment())).toBe(true);
    expect(isDeployment(deployment({ recordedBy: { kind: "TOKEN", id: TOKEN_ID } }))).toBe(false);
  });
});

describe("workspace overview", () => {
  it("links each number to the matching list or the Release page", () => {
    expect(overviewHref("acme", "site", "waitingForTest")).toBe("/w/acme/projects/site/issues?status=READY_FOR_VERIFICATION");
    expect(overviewHref("acme", "site", "assignedToMe"))
      .toBe("/w/acme/projects/site/issues?assignee=me&status=NEW,IN_PROGRESS,READY_FOR_VERIFICATION");
    expect(overviewHref("acme", "site", "awaitingApproval")).toBe("/w/acme/projects/site/release");
    expect(overviewHref("acme", "site", "open")).toBe("/w/acme/projects/site/issues?status=NEW,IN_PROGRESS,READY_FOR_VERIFICATION");
    expect(overviewHref("acme", "site", "highPriorityOpen"))
      .toBe("/w/acme/projects/site/issues?status=NEW,IN_PROGRESS,READY_FOR_VERIFICATION&priority=HIGH,CRITICAL");
  });

  it("starts the issue list from link filters and ignores unknown values", () => {
    expect(filtersFromSearch(new URLSearchParams("status=READY_FOR_VERIFICATION&assignee=me")))
      .toEqual({ status: ["READY_FOR_VERIFICATION"], priority: null, type: null, assignee: "me" });
    expect(filtersFromSearch(new URLSearchParams("status=DONE&priority=urgent&assignee=../x")))
      .toEqual({ status: null, priority: null, type: null, assignee: null });
  });

  it("reads the overview's status and priority lists in list order, and drops a bad list whole", () => {
    const href = overviewHref("acme", "site", "highPriorityOpen");
    expect(filtersFromSearch(new URL(href, "https://pinforth.test").searchParams)).toEqual({
      status: ["NEW", "IN_PROGRESS", "READY_FOR_VERIFICATION"], priority: ["HIGH", "CRITICAL"], type: null, assignee: null,
    });
    expect(filtersFromSearch(new URLSearchParams("status=CLOSED,NEW&priority=CRITICAL,HIGH")))
      .toMatchObject({ status: ["NEW", "CLOSED"], priority: ["HIGH", "CRITICAL"] });
    expect(filtersFromSearch(new URLSearchParams("status=NEW,DONE&priority=HIGH,HIGH")))
      .toMatchObject({ status: null, priority: null });
    expect(filtersFromSearch(new URLSearchParams("status=NEW,"))).toMatchObject({ status: null });
  });

  it("treats a malformed overview as unavailable", async () => {
    serve(["GET", /\/overview$/, () => [200, { totals: counts }]]);
    expect((await loadWorkspaceOverview(ORG)).kind).toBe("unavailable");
  });

  it("renders the totals and per-project links", async () => {
    serve(["GET", /\/overview$/, () => [200, overview]]);
    await render(createElement(WorkspaceOverview, { orgId: ORG, orgSlug: "acme" }));
    expect(container.textContent).toContain("Waiting for test");
    expect(container.textContent).toContain("v1.4");
    const links = [...container.querySelectorAll("a")].map((item) => item.getAttribute("href"));
    expect(links).toContain("/w/acme/projects/client-site/issues?status=READY_FOR_VERIFICATION");
    expect(links).toContain("/w/acme/projects/client-site/release");
  });
});

describe("members page controls", () => {
  it("saves a QA tick for managers and shows the refusal", async () => {
    serve(["PATCH", /work-roles$/, () => [409, { success: false, code: "QA_MEMBER_REQUIRED", message: "x" }]]);
    const onSaved = vi.fn();
    await render(createElement(MemberWorkRoles, { orgId: ORG, member: member({ workRoles: ["QA"] }), canEdit: true, onSaved, onLogin: vi.fn() }));
    await act(() => checkbox("QA").click());
    await flush();
    expect(calls[0].body).toEqual({ workRoles: [] });
    expect(onSaved).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Keep at least one QA member while this setting is on.");
  });

  it("shows labels only to other members", async () => {
    await render(createElement(MemberWorkRoles, { orgId: ORG, member: member(), canEdit: false, onSaved: vi.fn(), onLogin: vi.fn() }));
    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).toBe("Developer");
  });

  const org = (over: Partial<OrganizationSummary> = {}): OrganizationSummary => ({
    id: ORG, name: "Acme", slug: "acme", role: "OWNER", createdAt: AT, updatedAt: AT, qaRequiredForTests: false, ...over,
  });

  it("turns the QA setting on and re-reads the workspace", async () => {
    serve(["PATCH", new RegExp(`/organizations/${ORG}$`), () => [200, { organization: { ...org(), qaRequiredForTests: true } }]]);
    const onSaved = vi.fn();
    await render(createElement(QaPolicyCard, { organization: org(), onSaved, onLogin: vi.fn() }));
    await act(() => checkbox("Only QA can record test results").click());
    await flush();
    expect(calls[0].body).toEqual({ qaRequiredForTests: true });
    expect(onSaved).toHaveBeenCalledOnce();
    expect(checkbox("Only QA can record test results").checked).toBe(true);
  });

  it("hides the QA setting when the API doesn't send it", async () => {
    await render(createElement(QaPolicyCard, { organization: org({ qaRequiredForTests: undefined }), onSaved: vi.fn(), onLogin: vi.fn() }));
    expect(container.textContent).toBe("");
  });
});

describe("reported on", () => {
  const issue = {
    id: DEP, number: 7, title: "Broken", status: "NEW", priority: "HIGH", type: "BUG", source: "WIDGET",
    assignee: null, environment: { id: "11111111-2222-4333-8444-555555555555", name: "Staging" }, reporter: null, guest: { name: "Dana", email: null },
    reviewRound: null, createdAt: AT, updatedAt: AT, attemptCount: 0,
    reportedOn: { id: DEP, environmentId: ENV, label: "v1.4", createdAt: AT },
  } as unknown as Issue;

  it("links the version to the environment's deployments", async () => {
    await render(createElement(IssueFieldsPanel, {
      issue, assignees: [], environments: [{ id: ENV, name: "Staging" }], environmentLocked: false, disabled: false,
      fieldErrors: null, onSave: vi.fn(), projectHref: "/w/acme/projects/site",
    }));
    const link = [...container.querySelectorAll("a")].find((item) => item.textContent === "v1.4");
    expect(link?.getAttribute("href")).toBe(`/w/acme/projects/site#deployments-${ENV}`);
  });

  it("rejects a malformed reportedOn", () => {
    const base = { ...issue, description: null, pageUrl: null, context: null, pendingFix: null, verifiedOn: null, closeNote: null, closedAt: null, closedBy: null };
    expect(isIssue({ ...base, reportedOn: { label: "v1.4" } })).toBe(false);
  });
});
