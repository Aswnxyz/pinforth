// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import IssueDetailPage from "@/app/w/[orgSlug]/projects/[projectSlug]/issues/[number]/page";
import type { Issue } from "@/lib/issues/api";
import type { Attempt, FixSubmission, Verification } from "@/lib/issues/verification-api";

const deployment = {
  id: "4c424a52-c380-4cf8-a968-380d3211516e", label: "v1.5", environmentId: "env",
  createdAt: "2026-11-26T10:15:30.000Z",
};
const environment = { id: "env", name: "Staging" };
const actor = { id: "e7edfe3a-dfaf-4e70-a878-a7ca0dd54bfc", name: "Tester" };
const otherActor = { id: "49f9ca77-e4ea-4d42-9800-ddbed85d3871", name: "Other tester" };
const fixId = "b4a5a0a1-6f13-4f4e-9a88-6f1a6f8b7c01";
const router = { push: vi.fn(), replace: vi.fn() };
const mocks = vi.hoisted(() => ({ deploymentFailure: false, retryDeployments: vi.fn() }));
let currentActor = actor;
const checkSignedInUser = vi.fn(async () => currentActor);

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/auth/context", () => ({ useAuth: () => ({ user: currentActor, checkSignedInUser }) }));
vi.mock("@/components/issues/issue-page-shell", () => ({
  IssuePageShell: ({ children }: {
    children: (org: { id: string; slug: string; role: string }, params: { projectSlug: string; number: string }) => ReactNode;
  }) => children({ id: "org", slug: "org", role: "OWNER" }, { projectSlug: "site", number: "12" }),
  BackLink: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
  LoadStateView: () => null,
}));
vi.mock("@/components/issues/timeline/issue-timeline", () => ({ IssueTimeline: () => null }));
vi.mock("@/lib/issues/issue-loading", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/issues/issue-loading")>(),
  loadIssueWorkspace: async () => ({
    kind: "ready",
    data: {
      project: { name: "Site", environments: [environment] },
      members: [{ id: "member", user: actor, isYou: true }],
    },
  }),
}));
vi.mock("@/components/issues/verification/use-environment-deployments", () => ({
  useEnvironmentDeployments: () => ({
    state: mocks.deploymentFailure
      ? { kind: "unavailable", message: "Offline" }
      : { kind: "ready", data: [deployment] },
    retry: mocks.retryDeployments,
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const success = (data: unknown) => Response.json({ success: true, data });
const unavailable = () => new Response(null, { status: 503 });
let container: HTMLDivElement;
let root: Root | null;
let issue: Issue;
let attempts: Attempt[];
let writes: { method: string; path: string; body: string; expectedActorId: string | null }[];
let responses: Promise<Response>[];
let issueReads: Promise<Response>[];

function pendingFix() {
  const fix: FixSubmission = {
    id: fixId, issueId: issue.id, attemptNumber: 1, deployment, submittedBy: actor,
    note: null, clientMutationId: "mutation", createdAt: deployment.createdAt, withdrawnAt: null, withdrawnBy: null,
  };
  issue = { ...issue, status: "READY_FOR_VERIFICATION", attemptCount: 1, pendingFix: fix };
  attempts = [{ attempt: 1, fix, verification: null }];
  return fix;
}

function button(label: string) {
  const match = [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

function select(name: string) {
  return container.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
}

function changeSelect(name: string, value: string) {
  const element = select(name);
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function submit(form: HTMLFormElement) {
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

const click = async (label: string) => act(() => button(label).click());

async function showPage() {
  root = createRoot(container);
  await act(() => root?.render(<IssueDetailPage />));
}

async function leavePage() {
  await act(() => root?.unmount());
  root = null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  issue = {
    id: crypto.randomUUID(), number: 12, title: "Checkout fails", type: "BUG", priority: "HIGH",
    status: "NEW", source: "DASHBOARD", reporter: null, assignee: null, environment, commentsCount: 0,
    createdAt: deployment.createdAt, updatedAt: deployment.createdAt, description: null, pageUrl: null, context: null,
    closeReason: null, closeNote: null, closedAt: null, closedBy: null, reportedOn: null, attemptCount: 0, pendingFix: null, verifiedOn: null,
  };
  attempts = [];
  writes = [];
  responses = [];
  issueReads = [];
  currentActor = actor;
  checkSignedInUser.mockClear();
  mocks.deploymentFailure = false;
  mocks.retryDeployments.mockClear();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (init.method === "GET") {
      return path.endsWith("/attempts") ? success({ attempts }) : issueReads.shift() ?? success({ issue });
    }
    const expectedActorId = new Headers(init.headers).get("X-Pinforth-Expected-Actor");
    writes.push({ method: init.method ?? "", path, body: String(init.body), expectedActorId });
    const response = responses.shift();
    if (!response) throw new Error(`Unexpected write: ${path}`);
    return response;
  }));
});

afterEach(async () => {
  await leavePage();
  container.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("issue verification mutations", () => {
  it("locks an open fix form during a parent save and ignores a superseded issue read", async () => {
    await showPage();
    await click("Submit a fix");
    const patch = deferred<Response>();
    const oldRead = deferred<Response>();
    responses.push(patch.promise);
    issueReads.push(oldRead.promise);

    await act(() => {
      changeSelect("priority", "LOW");
      submit(button("Submit fix").form!);
      changeSelect("type", "TASK");
    });
    expect(writes.map(({ method }) => method)).toEqual(["PATCH"]);
    expect(button("Submit fix").disabled).toBe(true);
    expect(container.querySelector<HTMLTextAreaElement>('textarea[name="note"]')?.disabled).toBe(true);
    await act(() => patch.resolve(Response.json({ code: "INVALID_TRANSITION", message: "Issue changed." }, { status: 409 })));
    expect(button("Submit fix").disabled).toBe(false);

    const fix = pendingFix();
    responses.push(Promise.resolve(success({ fix, issue })));
    await click("Submit fix");
    await act(() => oldRead.resolve(success({ issue: { ...issue, title: "Stale issue", status: "NEW", pendingFix: null } })));
    expect(select("status").value).toBe("READY_FOR_VERIFICATION");
    expect(container.textContent).not.toContain("Stale issue");
  });

  it("blocks duplicate and competing writes and recovers an exact fix after navigation", async () => {
    await showPage();
    await click("Submit a fix");
    const response = deferred<Response>();
    responses.push(response.promise);
    const form = button("Submit fix").form!;
    const cancel = button("Cancel");
    await act(() => {
      submit(form);
      submit(form);
      cancel.click();
      changeSelect("status", "CLOSED");
      changeSelect("priority", "LOW");
    });
    expect(writes).toHaveLength(1);
    expect(cancel.disabled).toBe(true);
    for (const label of ["Edit", "Delete issue"]) expect(button(label).disabled).toBe(true);
    expect(select("status").disabled).toBe(true);
    expect(container.querySelector('a[href$="/issues"]')).not.toBeNull();

    await leavePage();
    const fix = { ...pendingFix(), withdrawnAt: deployment.createdAt, withdrawnBy: actor };
    issue = { ...issue, status: "IN_PROGRESS", pendingFix: null };
    attempts = [{ attempt: 1, fix, verification: null }];
    await showPage();
    expect(button("Confirming…").disabled).toBe(true);
    await act(() => response.resolve(unavailable()));
    expect(container.textContent).toContain("couldn’t confirm the fix was submitted");
    expect(container.textContent).not.toContain("Cancel");
    expect(button("Edit").disabled).toBe(true);
    expect(button("Send again").disabled).toBe(false);

    responses.push(Promise.resolve(success({ fix, issue })));
    await click("Send again");
    expect(writes).toEqual([writes[0], writes[0]]);
    expect(writes[0].expectedActorId).toBe(actor.id);
    expect(JSON.parse(writes[0].body)).toEqual({
      deploymentId: deployment.id, note: null, clientMutationId: expect.any(String),
    });
    expect(container.textContent).toContain("Fix submission in v1.5 confirmed. Current issue status is In progress.");
    expect(container.textContent).toContain("Withdrawn");
    expect(container.textContent).not.toContain("waiting to be tested");
    expect(button("Edit").disabled).toBe(false);

    await click("Submit a fix");
    responses.push(Promise.resolve(Response.json({ message: "Check the deployment." }, { status: 400 })));
    await click("Submit fix");
    expect(JSON.parse(writes[2].body).clientMutationId).not.toBe(JSON.parse(writes[0].body).clientMutationId);
    expect(button("Cancel").disabled).toBe(false);
  });

  it.each([
    { result: "PASS", status: "IN_PROGRESS", label: "In progress", outcome: "Passed" },
    { result: "FAIL", status: "CLOSED", label: "Closed", outcome: "Failed" },
  ] as const)("reports historical $result with the current $label status", async ({ result, status, label, outcome }) => {
    pendingFix();
    mocks.deploymentFailure = true;
    await showPage();
    await click("Test this fix");
    expect(container.textContent).toContain("We couldn’t load the deployments on Staging.");
    expect(select("deploymentId").value).toBe(deployment.id);
    await click("Try again");
    expect(mocks.retryDeployments).toHaveBeenCalledOnce();
    await act(() => container.querySelector<HTMLInputElement>(`input[value="${result}"]`)!.click());
    if (result === "FAIL") {
      const note = container.querySelector<HTMLTextAreaElement>('textarea[name="note"]')!;
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "  Still fails.  ");
        note.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    const response = deferred<Response>();
    responses.push(response.promise);
    await click("Record result");
    expect(select("status").disabled).toBe(true);
    expect(button("Edit").disabled).toBe(true);
    await act(() => response.resolve(unavailable()));
    expect(button("Send again").disabled).toBe(false);
    expect(container.textContent).not.toContain("Cancel");

    const verification: Verification = {
      id: "verification", issueId: issue.id, result, deployment, fixSubmissionId: fixId,
      note: result === "FAIL" ? "Still fails." : null, selfVerified: true, verifiedBy: actor, createdAt: deployment.createdAt,
    };
    issue = {
      ...issue, status, pendingFix: null, closeReason: status === "CLOSED" ? "WONT_FIX" : null,
      updatedAt: "2026-11-26T12:00:00.000Z",
    };
    attempts = [{ ...attempts[0], verification }];
    responses.push(Promise.resolve(success({ verification, issue })));
    await click("Send again");
    expect(writes).toEqual([writes[0], writes[0]]);
    expect(writes[0].expectedActorId).toBe(actor.id);
    expect(JSON.parse(writes[0].body)).toEqual({
      result, fixSubmissionId: fixId, deploymentId: deployment.id,
      note: verification.note, clientMutationId: expect.any(String),
    });
    expect(container.textContent).toContain(`${outcome} on v1.5. Current issue status is ${label}.`);
    expect(select("status").value).toBe(status);
    expect(select("status").disabled).toBe(false);
  });

  it("shows a failed attempt on an in-progress issue without a Reopened badge", async () => {
    pendingFix();
    issue = { ...issue, status: "IN_PROGRESS", pendingFix: null };
    attempts[0].verification = {
      id: "failed", issueId: issue.id, result: "FAIL", deployment, fixSubmissionId: fixId,
      note: "Still broken", selfVerified: true, verifiedBy: actor, createdAt: deployment.createdAt,
    };
    await showPage();
    expect(container.querySelector('[aria-labelledby="attempts-heading"]')?.textContent).toContain("Failed");
    expect(container.textContent).not.toContain("Reopened");
  });

  it("locks an already open test form until a parent mutation is reconciled", async () => {
    pendingFix();
    await showPage();
    await click("Test this fix");
    await act(() => container.querySelector<HTMLInputElement>('input[value="PASS"]')!.click());
    responses.push(Promise.resolve(unavailable()));
    await act(() => changeSelect("priority", "LOW"));
    expect(button("Record result").disabled).toBe(true);
    await act(() => submit(button("Record result").form!));
    expect(writes.map(({ method }) => method)).toEqual(["PATCH"]);
    await click("Refresh issue");
    expect(button("Record result").disabled).toBe(false);
  });

  it("restores a tab's saved request when the current lifecycle no longer offers the form", async () => {
    issue = { ...issue, status: "CLOSED", closeReason: "WONT_FIX" };
    const key = `pinforth:verification-request:v1:${actor.id}|org|${issue.id}`;
    const input = { deploymentId: deployment.id, note: "Original note", clientMutationId: "original-id" };
    sessionStorage.setItem(key, JSON.stringify({ kind: "fix", input }));
    await showPage();
    expect(select("status").disabled).toBe(true);
    expect(container.textContent).toContain("couldn’t confirm the fix was submitted");
    responses.push(Promise.resolve(Response.json({ message: "The issue is already closed." }, { status: 409 })));
    await click("Send again");
    expect(writes[0].body).toBe(JSON.stringify(input));
    expect(writes[0].expectedActorId).toBe(actor.id);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(select("status").disabled).toBe(false);
  });

  it("holds a mismatched request for the original account and requires session reconciliation", async () => {
    await showPage();
    await click("Submit a fix");
    const note = container.querySelector<HTMLTextAreaElement>('textarea[name="note"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Original account's note");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    responses.push(Promise.resolve(unavailable()));
    await click("Submit fix");
    const key = `pinforth:verification-request:v1:${actor.id}|org|${issue.id}`;
    const saved = sessionStorage.getItem(key)!;
    expect(JSON.parse(saved)).toMatchObject({ expectedActorId: actor.id, input: JSON.parse(writes[0].body) });

    responses.push(Promise.resolve(Response.json({ code: "AUTH_ACTOR_MISMATCH" }, { status: 409 })));
    await click("Send again");
    expect(writes).toEqual([writes[0], writes[0]]);
    expect(container.textContent).not.toContain("Send again");
    expect(container.textContent).not.toContain("Original account's note");
    expect(sessionStorage.getItem(key)).toBe(saved);
    // The stale view is still mounted while the session check discovers the other account.
    currentActor = otherActor;
    await click("Check signed-in account");
    expect(checkSignedInUser).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(2);

    await leavePage();
    // Even a copied entry under the wrong key must not be restored.
    sessionStorage.setItem(`pinforth:verification-request:v1:${otherActor.id}|org|${issue.id}`, saved);
    await showPage();
    expect(container.textContent).not.toContain("Check signed-in account");
    expect(container.textContent).not.toContain("Send again");
    expect(container.textContent).not.toContain("Original account's note");

    await leavePage();
    currentActor = actor;
    await showPage();
    await click("Check signed-in account");
    const fix = pendingFix();
    responses.push(Promise.resolve(success({ fix, issue })));
    await click("Send again");
    expect(writes).toEqual([writes[0], writes[0], writes[0]]);
    expect(sessionStorage.getItem(key)).toBeNull();
  });
});
