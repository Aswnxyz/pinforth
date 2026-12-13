/** @vitest-environment happy-dom */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrozenApprovalSnapshot } from "@pinforth/shared";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";

const mocks = vi.hoisted(() => ({ replace: vi.fn(), withdraw: vi.fn(), record: vi.fn() }));
vi.mock("@/lib/approvals/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/approvals/api")>("@/lib/approvals/api");
  return { ...actual, replaceApprovalLink: mocks.replace, withdrawApprovalRequest: mocks.withdraw };
});
vi.mock("@/lib/approvals/public-api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/approvals/public-api")>("@/lib/approvals/public-api");
  return { ...actual, recordDecision: mocks.record };
});
vi.mock("next/link", () => ({ default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...props }, children) }));

import { ApprovalLinkOnce } from "@/components/approvals/approval-link-once";
import { RequestActions } from "@/components/approvals/request-actions";
import { DecisionForm } from "@/components/approvals/client/decision-form";
import type { CurrentApproval } from "@/lib/approvals/public-api";

const finalSnapshot: FrozenApprovalSnapshot = {
  version: 1, projectName: "Client Website", environmentName: "Staging",
  deployment: { label: "v2", url: "https://example.com/", recordedAt: "2026-11-29T10:30:00.000Z" },
  message: "Review checkout.", issues: [{ number: 1, title: "Checkout issue", state: "OPEN" }],
  hasBlockers: true, createdAt: "2026-11-30T07:00:00.000Z",
};
const provisional = { ...finalSnapshot, issues: [], hasBlockers: false };
const request = {
  id: "request-1", projectId: "project-1", status: "OPEN", environment: { id: "env-1", name: "Staging", slug: "staging", url: "https://example.com" },
  deployment: { id: "deployment-2", environmentId: "env-1", label: "v2", url: null, createdAt: "2026-11-29T10:30:00.000Z" },
  approverName: "Test Client", approverEmail: "client@example.com", expiresAt: "2026-12-07T07:00:00.000Z",
  createdAt: "2026-11-30T07:00:00.000Z", decision: null, message: "Review checkout.", blockersAcknowledged: true,
  blockerNote: "Internal", hiddenIssueIds: [], snapshot: finalSnapshot, createdById: "actor-a", withdrawnAt: null,
  withdrawnById: null, supersededAt: null, supersededByRequestId: null, supersededById: null, linkRotations: [],
} as unknown as ApprovalRequestDetail;

let root: Root | null = null;
let container: HTMLDivElement;

function button(label: string) {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
function click(label: string) { return act(() => button(label).click()); }
function fill(name: string, value: string) {
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!;
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
function submit() { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mocks.replace.mockReset();
  mocks.withdraw.mockReset();
  mocks.record.mockReset();
});
afterEach(async () => {
  if (root) await act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("frozen snapshot link review", () => {
  it("shows the changed final issue and blocker warning, and gates link access on review", async () => {
    await act(() => root?.render(createElement(ApprovalLinkOnce, {
      request, link: "https://app/approve#token=secret", provisionalSnapshot: provisional,
      requestHref: "/request/1",
    })));
    expect(container.textContent).toContain("visible issue list");
    expect(container.textContent).toContain("blocker warning");
    expect(container.textContent).toContain("Checkout issue");
    expect(container.textContent).toContain("Some important issues are still open");
    expect(container.querySelector('input[id^="approval-link-"]')).toBeNull();
    expect(container.textContent).not.toContain("secret");

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(() => { checkbox.click(); });
    expect(container.querySelector<HTMLInputElement>('input[id^="approval-link-"]')?.value).toBe("https://app/approve#token=secret");
  });

  it("says the link was emailed, while still gating the copy on review", async () => {
    await act(() => root?.render(createElement(ApprovalLinkOnce, {
      request, link: "https://app/approve#token=secret", linkEmail: "SENT", provisionalSnapshot: provisional,
      requestHref: "/request/1",
    })));
    expect(container.textContent).toContain("Emailed to client@example.com");
    expect(container.querySelector('input[id^="approval-link-"]')).toBeNull();
  });

  it("shows terminal creation replay state without exposing management link controls", async () => {
    await act(() => root?.render(createElement(ApprovalLinkOnce, {
      request: { ...request, status: "WITHDRAWN" } as ApprovalRequestDetail,
      link: null,
      provisionalSnapshot: provisional,
      requestHref: "/request/1",
    })));
    expect(container.textContent).toContain("This request is withdrawn");
    expect(container.textContent).toContain("No approval link can be shared");
    expect(container.querySelector('input[id^="approval-link-"]')).toBeNull();
    expect([...container.querySelectorAll("button")].map((item) => item.textContent?.trim())).not.toContain("Make a new link");
  });
});

describe("safe link rotation", () => {
  it("hides the obsolete link after a committed rotation loses its response and requires confirmation to recover", async () => {
    let committedRotations = 0;
    mocks.replace.mockImplementation(async () => {
      committedRotations += 1;
      if (committedRotations === 2) return { status: "unavailable", message: "response lost after commit" };
      return { status: "success", created: true, data: { request, link: `https://app/approve#token=rotation-${committedRotations}` } };
    });
    mocks.withdraw.mockResolvedValue({ status: "success", created: false, data: { request } });
    await act(() => root?.render(createElement(RequestActions, {
      orgId: "org", projectSlug: "site", request, meId: "actor-a", onCheckActor: async () => "actor-a",
      onChanged: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    })));
    await click("Make a new link");
    await click("Make a new link");
    expect(container.querySelector<HTMLInputElement>('input[id^="approval-link-"]')?.value).toContain("rotation-1");

    await click("Make a new link");
    await click("Make a new link");
    expect(mocks.replace).toHaveBeenCalledTimes(2);
    expect(container.querySelector('input[id^="approval-link-"]')).toBeNull();
    expect(container.textContent).toContain("rotation may have succeeded");

    await click("Make another link");
    await click("Make a new link");
    expect(mocks.replace).toHaveBeenCalledTimes(3);
    expect(container.querySelector<HTMLInputElement>('input[id^="approval-link-"]')?.value).toContain("rotation-3");
  });

  it("emails a new link only when asked, and says whether the email went out", async () => {
    mocks.replace.mockResolvedValueOnce({ status: "success", created: true, data: { request, link: "https://app/approve#token=one", linkEmail: null } });
    mocks.replace.mockResolvedValueOnce({ status: "success", created: true, data: { request, link: "https://app/approve#token=two", linkEmail: "FAILED" } });
    await act(() => root?.render(createElement(RequestActions, {
      orgId: "org", projectSlug: "site", request, meId: "actor-a", onCheckActor: async () => "actor-a",
      onChanged: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    })));

    await click("Make a new link");
    expect(container.textContent).toContain("Also email the new link to client@example.com");
    await click("Make a new link");
    expect(mocks.replace).toHaveBeenLastCalledWith("org", "site", "request-1", "actor-a", false);
    expect(container.textContent).not.toContain("couldn’t send the email");

    await click("Make a new link");
    await act(() => { container.querySelector<HTMLInputElement>('[role="alertdialog"] input[type="checkbox"]')!.click(); });
    await click("Make a new link");
    expect(mocks.replace).toHaveBeenLastCalledWith("org", "site", "request-1", "actor-a", true);
    expect(container.textContent).toContain("We couldn’t send the email. Copy the link below");
  });

  it("locks synchronous duplicate rotation attempts", async () => {
    const response = deferred<unknown>();
    mocks.replace.mockReturnValue(response.promise);
    mocks.withdraw.mockResolvedValue({ status: "success", created: false, data: { request } });
    await act(() => root?.render(createElement(RequestActions, {
      orgId: "org", projectSlug: "site", request, meId: "actor-a", onCheckActor: async () => "actor-a",
      onChanged: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    })));
    await click("Make a new link");
    await act(() => { button("Make a new link").click(); button("Make a new link").click(); });
    expect(mocks.replace).toHaveBeenCalledTimes(1);
    expect(button("Withdraw request").disabled).toBe(true);
    await act(async () => { response.resolve({ status: "unavailable", message: "lost" }); await response.promise; });
  });

  it("ignores a late rotation response after the authenticated account changes", async () => {
    const response = deferred<unknown>();
    const onChanged = vi.fn();
    mocks.replace.mockReturnValue(response.promise);
    mocks.withdraw.mockResolvedValue({ status: "success", created: false, data: { request } });
    const props = (meId: string) => ({
      orgId: "org", projectSlug: "site", request, meId, onCheckActor: async () => meId,
      onChanged, onStale: vi.fn(), onLogin: vi.fn(),
    });
    await act(() => root?.render(createElement(RequestActions, props("actor-a"))));
    await click("Make a new link");
    await click("Make a new link");
    await act(() => root?.render(createElement(RequestActions, props("actor-b"))));
    await act(async () => {
      response.resolve({ status: "success", created: true, data: { request, link: "https://app/approve#token=old-account" } });
      await response.promise;
    });
    expect(onChanged).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("old-account");
  });
});

describe("public decision recovery", () => {
  it("retries the exact committed-but-unconfirmed decision and returns the authoritative receipt", async () => {
    const receipt = { decision: "APPROVED", note: null, confirmedName: "Test Client", createdAt: "2026-11-30T07:15:00.000Z" };
    const sent: unknown[] = [];
    let committed: unknown = null;
    mocks.record.mockImplementation(async (_token, input) => {
      sent.push(input);
      if (!committed) {
        committed = input;
        return { status: "unavailable", message: "response lost after commit" };
      }
      return { status: "success", outcome: "APPROVED", decision: receipt };
    });
    const done = vi.fn();
    await act(() => root?.render(createElement(DecisionForm, {
      token: "memory-only-token", label: "v2", onDone: done, onReconcile: async () => ({ status: "unavailable", message: "offline" } as const), onCurrent: vi.fn(),
    })));
    await click("Approve v2");
    fill("confirmedName", "Test Client");
    fill("confirmedEmail", "client@example.com");
    await act(() => submit());
    expect(container.textContent).toContain("Send it again with the same details");
    const saved = sent[0];
    expect(saved).toMatchObject({ decision: "APPROVED", confirmedName: "Test Client", confirmedEmail: "client@example.com", clientMutationId: expect.any(String) });
    await click("Send again");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(saved);
    expect(done).toHaveBeenCalledWith({ status: "success", outcome: "APPROVED", decision: receipt });
  });

  it("blocks rapid duplicate client decision submissions", async () => {
    const response = deferred<unknown>();
    mocks.record.mockReturnValue(response.promise);
    await act(() => root?.render(createElement(DecisionForm, {
      token: "memory-only-token", label: "v2", onDone: vi.fn(),
      onReconcile: async () => ({ status: "unavailable", message: "offline" } as const), onCurrent: vi.fn(),
    })));
    await click("Approve v2");
    fill("confirmedName", "Test Client");
    fill("confirmedEmail", "client@example.com");
    await act(() => { submit(); submit(); });
    expect(mocks.record).toHaveBeenCalledTimes(1);
    await act(async () => {
      response.resolve({ status: "unavailable", message: "connection lost" });
      await response.promise;
    });
  });

  it("uses an authoritative terminal read after an idempotency conflict", async () => {
    const receipt = { decision: "APPROVED" as const, note: null, confirmedName: "Test Client", createdAt: "2026-11-30T07:15:00.000Z" };
    const terminal: CurrentApproval = { status: "APPROVED", expiresAt: "2026-12-07T07:00:00.000Z", snapshot: finalSnapshot, decision: receipt };
    mocks.record.mockResolvedValue({ status: "conflict", code: "IDEMPOTENCY_KEY_REUSED", message: "key reused" });
    const reconcile = vi.fn(async () => ({ status: "success", data: terminal } as const));
    function Page() {
      const [current, setCurrent] = useState<CurrentApproval | null>(null);
      if (current?.status === "APPROVED" && current.decision) return createElement("p", { role: "status" }, `Approved by ${current.decision.confirmedName}`);
      return createElement(DecisionForm, {
        token: "memory-only-token", label: "v2", onDone: vi.fn(), onReconcile: reconcile,
        onCurrent: (approval) => setCurrent(approval),
      });
    }
    await act(() => root?.render(createElement(Page)));
    await click("Approve v2");
    fill("confirmedName", "Test Client");
    fill("confirmedEmail", "client@example.com");
    await act(() => submit());
    expect(reconcile).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Approved by Test Client");
    expect(container.textContent).not.toContain("Confirm your approval");
  });
});
