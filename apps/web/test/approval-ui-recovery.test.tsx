/** @vitest-environment happy-dom */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrozenApprovalSnapshot, ReadinessChecklist } from "@pinforth/shared";
import type { ApprovalRequestDetail, ReadinessResponse } from "@/lib/approvals/api";
import { previewSnapshot } from "@/lib/approvals/approval-values";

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

import { ApproveContent } from "@/app/approve/approve-content";
import { ApprovalLinkOnce } from "@/components/approvals/approval-link-once";
import { ClientSnapshot } from "@/components/approvals/client-snapshot";
import { ReadinessPanel } from "@/components/approvals/readiness-panel";
import { RequestApprovalForm } from "@/components/approvals/request-approval-form";
import { RequestComparison } from "@/components/approvals/request-comparison";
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
const request: ApprovalRequestDetail = {
  id: "request-1", projectId: "project-1", status: "OPEN", environment: { id: "env-1", name: "Staging", slug: "staging", url: "https://example.com" },
  deployment: { id: "deployment-2", environmentId: "env-1", label: "v2", url: null, createdAt: "2026-11-29T10:30:00.000Z" },
  approverName: "Test Client", approverEmail: "client@example.com", expiresAt: "2026-12-07T07:00:00.000Z",
  createdAt: "2026-11-30T07:00:00.000Z", decision: null, message: "Review checkout.", blockersAcknowledged: true,
  blockerNote: "Internal", hiddenIssueIds: [], snapshot: finalSnapshot, createdById: "actor-a", withdrawnAt: null,
  withdrawnById: null, supersededAt: null, supersededByRequestId: null, supersededById: null, linkRotations: [],
};

const environment = { ...request.environment, id: "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086" };
const deployment = { ...request.deployment, environmentId: environment.id, id: "645b21c1-7566-4d3f-a72d-ce99c14b3b8c" };
const legacyReadiness = {
  environment, deployment, latestDeployment: deployment, hasNewerDeployment: false,
  groups: {
    VERIFIED_ON_DEPLOYMENT: [], NEEDS_REVERIFICATION: [], AWAITING_VERIFICATION: [],
    UNRESOLVED: [], CLOSED_WITHOUT_RESOLUTION: [],
  },
  counts: {
    VERIFIED_ON_DEPLOYMENT: 0, NEEDS_REVERIFICATION: 0, AWAITING_VERIFICATION: 0,
    UNRESOLVED: 0, CLOSED_WITHOUT_RESOLUTION: 0,
  },
  unscopedIssues: [], totalBlockingIssues: 0, blockingIssues: [], calculatedAt: finalSnapshot.createdAt,
} satisfies ReadinessResponse;
const checklist: ReadinessChecklist = {
  entries: [
    { item: { id: "11903332-521f-47fa-8dac-135969ab5857", title: "Mobile check", required: true, visibleToClient: true }, checked: true },
    { item: { id: "7934e458-2f3d-4ef8-a8ef-211aa40fdb9d", title: "Checkout check", required: true, visibleToClient: true }, checked: false },
    { item: { id: "7d160690-1594-432d-a0a3-ff26b7ebadef", title: "Internal audit", required: true, visibleToClient: false }, checked: false },
  ],
  total: 3, checked: 1, missingRequired: 2,
};
const checklistReadiness = { ...legacyReadiness, checklist, totalBlockers: 2 } satisfies ReadinessResponse;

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
  window.sessionStorage.clear();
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

describe("release checklist compatibility", () => {
  it("keeps the legacy snapshot copy and displays only the frozen client checklist for version 2", async () => {
    await act(() => root?.render(createElement(ClientSnapshot, { snapshot: finalSnapshot })));
    expect(container.textContent).toContain("Checkout issue");
    expect(container.textContent).toContain("Some important issues are still open in this version.");
    expect(container.textContent).not.toContain("Release checklist");

    const snapshot = previewSnapshot(checklistReadiness, "Client Website", "", new Set());
    await act(() => root?.render(createElement(ClientSnapshot, { snapshot, headingLevel: 2 })));
    expect(container.querySelector("h3")?.textContent).toBe("Release checklist");
    expect([...container.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
      "Mobile checkCompleted",
      "Checkout checkNot completed",
    ]);
    expect(container.textContent).not.toContain("Internal audit");
  });

  it("shows the checklist summary and missing required titles only when checklist readiness is present", async () => {
    await act(() => root?.render(createElement(ReadinessPanel, { readiness: legacyReadiness, issuesHref: "/issues" })));
    expect(container.textContent).toContain("No blocking issues.");
    expect(container.textContent).not.toContain("Release checklist");

    await act(() => root?.render(createElement(ReadinessPanel, { readiness: checklistReadiness, issuesHref: "/issues" })));
    expect(container.textContent).toContain("3 checklist items · 1 completed · 2 required remaining");
    expect([...container.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Checkout check", "Internal audit"]);
  });

  it("explains checklist changes and keeps the original client copy", async () => {
    const comparison = {
      changedIssues: [], newIssues: [], removedIssues: [], latestDeployment: deployment, hasNewerDeployment: false,
    };
    await act(() => root?.render(createElement(RequestComparison, { request, comparison, issuesHref: "/issues" })));
    expect(container.textContent).toContain("Nothing has changed");

    await act(() => root?.render(createElement(RequestComparison, {
      request, comparison: { ...comparison, checklistChanged: true }, issuesHref: "/issues",
    })));
    expect(container.textContent).toContain("The checklist has changed since this request was sent.");
    expect(container.textContent).toContain("The client still sees the original frozen snapshot.");
    expect(container.textContent).not.toContain("Nothing has changed");
  });
});

describe("blocker acknowledgement with either readiness version", () => {
  async function mountRequestForm(readiness: ReadinessResponse) {
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.method).toBe("POST");
      return Response.json({ success: true, data: { request, link: null, linkEmail: null } }, { status: 201 });
    });
    vi.stubGlobal("fetch", send);
    await act(() => root?.render(createElement(RequestApprovalForm, {
      orgId: "organization", projectSlug: "website", projectName: "Client Website", readiness,
      openRequest: null, meId: crypto.randomUUID(), refreshing: false, onCheckActor: async () => null,
      onCreated: vi.fn(), onCancel: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    })));
    await act(() => {
      fill("approverName", "Client Reviewer");
      fill("approverEmail", "client@example.com");
    });
    return send;
  }

  it.each([
    { label: "legacy issue blockers", readiness: { ...legacyReadiness, totalBlockingIssues: 2 }, legend: "2 blocking issues are open" },
    { label: "checklist-only blockers", readiness: checklistReadiness, legend: "2 release blockers", detail: "2 required release checklist items remain incomplete." },
    { label: "combined blockers", readiness: { ...checklistReadiness, totalBlockingIssues: 1, totalBlockers: 3 }, legend: "3 release blockers", detail: "1 blocking issue remains open. 2 required release checklist items remain incomplete." },
  ])("requires acknowledgement and a note for $label", async ({ readiness, legend, detail }) => {
    const send = await mountRequestForm(readiness);
    expect(container.querySelector("legend")?.textContent?.trim()).toBe(legend);
    if (detail) expect(container.textContent).toContain(detail);
    await act(() => submit());
    expect(container.textContent).toContain("Confirm you want to send it with blockers open.");
    expect(container.textContent).toContain("Say why it can go to the client with blockers open.");
    expect(send).not.toHaveBeenCalled();

    await act(() => container.querySelector<HTMLInputElement>('input[name="acknowledged"]')?.click());
    await act(() => submit());
    expect(container.textContent).toContain("Say why it can go to the client with blockers open.");
    expect(send).not.toHaveBeenCalled();

    await act(() => fill("blockerNote", "Retest scheduled"));
    await act(() => submit());
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1].body).toEqual(expect.stringContaining('"blockersAcknowledged":true'));
    expect(send.mock.calls[0][1].body).toEqual(expect.stringContaining('"blockerNote":"Retest scheduled"'));
  });

  it("submits without acknowledgement or a note when totalBlockers is zero", async () => {
    const send = await mountRequestForm({
      ...legacyReadiness, checklist: { entries: [], checked: 0, total: 0, missingRequired: 0 }, totalBlockers: 0,
    });
    expect(container.querySelector('input[name="acknowledged"]')).toBeNull();
    expect(container.querySelector('textarea[name="blockerNote"]')).toBeNull();
    await act(() => submit());
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1].body).toEqual(expect.stringContaining('"blockersAcknowledged":false'));
    expect(send.mock.calls[0][1].body).toEqual(expect.stringContaining('"blockerNote":null'));
  });
});

describe("public approval request status", () => {
  const token = `pf_ap_${"a".repeat(43)}`;
  const ownApproval = {
    decision: "APPROVED", confirmedName: "Your name", createdAt: "2026-11-30T07:15:00.000Z", note: "Your approval note",
  } as const;
  const otherApprover = {
    name: "Other approver", isYou: false, decision: "CHANGES_REQUESTED", onBehalf: false,
    note: "PRIVATE-PEER-NOTE", createdAt: "PRIVATE-PEER-TIME", email: "PRIVATE-PEER-EMAIL",
  } as const;
  const expiresAt = "2026-12-07T07:00:00.000Z";
  function reply(status: "OPEN" | "APPROVED" | "CHANGES_REQUESTED", decision: typeof ownApproval | null) {
    const approvers = [
      { name: "Your name", isYou: true, decision: decision?.decision ?? null, onBehalf: false },
      { ...otherApprover, decision: status === "OPEN" ? null : status },
    ];
    return Response.json({ data: { status, decision, expiresAt, snapshot: finalSnapshot, approvers } });
  }

  async function open() {
    vi.spyOn(window.location, "hash", "get").mockReturnValue(`#token=${token}`);
    vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    await act(async () => { root?.render(createElement(ApproveContent)); });
  }

  it("shows a recorded approval while waiting for other approvers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply("OPEN", ownApproval)));
    await open();
    expect(container.textContent).toContain("Your approval is recorded; awaiting other approvers");
    expect(container.textContent).toContain("Your approval note");
    expect(container.querySelector("#decision-heading")).toBeNull();
  });

  it("keeps the decision controls available for an open request with no receipt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply("OPEN", null)));
    await open();
    expect(container.textContent).toContain("Review and approve");
    expect(container.querySelector("#decision-heading")).not.toBeNull();
    expect(button("Approve v2")).toBeDefined();
  });

  it.each([ownApproval, null])("shows a closed changes request and only the viewer's own receipt", async (decision) => {
    vi.stubGlobal("fetch", vi.fn(async () => reply("CHANGES_REQUESTED", decision)));
    await open();
    expect(container.textContent).toContain("Another approver requested changes. This request is closed");
    expect(container.querySelector("#decision-heading")).toBeNull();
    if (decision) expect(container.textContent).toContain("Your approval note");
    else expect(container.textContent).not.toContain("Your approval note");
    // The other approver appears by name and decision only.
    expect(container.textContent).toContain("Other approver");
    expect(container.textContent).not.toMatch(/PRIVATE-PEER-/);
  });

  it("checks the overall status after a successful individual approval", async () => {
    const fetchApproval = vi.fn()
      .mockImplementationOnce(async () => reply("OPEN", null))
      .mockImplementationOnce(async () => reply("OPEN", ownApproval));
    vi.stubGlobal("fetch", fetchApproval);
    mocks.record.mockResolvedValue({ status: "success", outcome: "APPROVED", decision: ownApproval });
    await open();
    await click("Approve v2");
    await act(() => {
      fill("confirmedName", "Your name");
      fill("confirmedEmail", "client@example.com");
    });
    await act(() => submit());

    expect(mocks.record).toHaveBeenCalledOnce();
    expect(fetchApproval).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Your approval is recorded; awaiting other approvers");
    expect(container.querySelector("#decision-heading")).toBeNull();
  });

  it("keeps the original receipt view for an approved single-approver link", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      data: { status: "APPROVED", decision: ownApproval, expiresAt, snapshot: finalSnapshot },
    })));
    await open();
    expect(container.querySelector("h1")?.textContent).toBe("You approved v2");
    expect(container.textContent).toContain("Your approval note");
    expect(container.textContent).not.toMatch(/awaiting other approvers|Another approver requested changes/);
  });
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
  it("reuses the committed intent after a lost response, then starts a new intent only when asked", async () => {
    const committed = new Set<string>();
    mocks.replace.mockImplementation(async (_org, _project, _id, _actor, { clientMutationId }) => {
      if (committed.has(clientMutationId)) return { status: "success", data: { request, replayed: true, link: null } };
      committed.add(clientMutationId);
      if (committed.size === 2) return { status: "unavailable", message: "response lost after commit" };
      return { status: "success", created: true, data: { request, link: `https://app/approve#token=rotation-${committed.size}` } };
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

    await click("Send again");
    expect(mocks.replace.mock.calls[2]).toEqual(mocks.replace.mock.calls[1]);
    expect(container.textContent).toContain("The replacement was confirmed");
    expect(container.querySelector('input[id^="approval-link-"]')).toBeNull();
    await click("Make a new link");
    await click("Make a new link");
    expect(mocks.replace).toHaveBeenCalledTimes(4);
    expect(committed.size).toBe(3);
    expect(container.querySelector<HTMLInputElement>('input[id^="approval-link-"]')?.value).toContain("rotation-3");
  });

  it("excludes decided approvers from replacement and hides it when none remain", async () => {
    const decided = { id: "a4544dac-ff54-46e8-8a66-81567bb0fc69", name: "First", email: "first@example.com", expiresAt: request.expiresAt, position: 0, decision: { decision: "APPROVED", createdAt: request.createdAt }, decisionSource: null };
    const pending = { id: "c91d6471-1724-42c4-a030-eeb5a55747c2", name: "Second", email: "second@example.com", expiresAt: request.expiresAt, position: 1, decision: null, decisionSource: null };
    const mixed = { ...request, approvers: [decided, pending] } as ApprovalRequestDetail;
    await act(() => root?.render(createElement(RequestActions, {
      orgId: "org", projectSlug: "site", request: mixed, meId: "actor-a", onCheckActor: async () => "actor-a",
      onChanged: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    })));
    await click("Make a new link");
    expect(container.textContent).not.toContain("First (first@example.com)");
    expect(container.textContent).toContain("Also email the new link to second@example.com");

    const settled = { ...request, approvers: [decided, { ...pending, decision: decided.decision }] } as ApprovalRequestDetail;
    await act(() => root?.render(createElement(RequestActions, {
      orgId: "org", projectSlug: "site", request: settled, meId: "actor-a", onCheckActor: async () => "actor-a",
      onChanged: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    })));
    expect([...container.querySelectorAll("button")].map((item) => item.textContent?.trim())).not.toContain("Make a new link");
    expect([...container.querySelectorAll("button")].map((item) => item.textContent?.trim())).toContain("Withdraw request");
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
    expect(mocks.replace).toHaveBeenLastCalledWith("org", "site", "request-1", "actor-a", { clientMutationId: expect.any(String), emailLink: false }, undefined);
    expect(container.textContent).not.toContain("couldn’t send the email");

    await click("Make a new link");
    await act(() => { container.querySelector<HTMLInputElement>('[role="alertdialog"] input[type="checkbox"]')!.click(); });
    await click("Make a new link");
    expect(mocks.replace).toHaveBeenLastCalledWith("org", "site", "request-1", "actor-a", { clientMutationId: expect.any(String), emailLink: true }, undefined);
    expect(container.textContent).toContain("We couldn’t send the email. Copy the link below");
  });

  it("retains the scoped intent across a network failure and reload until it succeeds", async () => {
    const scopedRequest = { ...request, approvers: [
      { id: "a4544dac-ff54-46e8-8a66-81567bb0fc69", name: "First", email: "first@example.com", expiresAt: request.expiresAt, position: 0, decision: null, decisionSource: null },
      { id: "c91d6471-1724-42c4-a030-eeb5a55747c2", name: "Second", email: "second@example.com", expiresAt: request.expiresAt, position: 1, decision: null, decisionSource: null },
    ] } as ApprovalRequestDetail;
    const props = {
      orgId: "org", projectSlug: "site", request: scopedRequest, meId: "actor-a", onCheckActor: async () => "actor-a",
      onChanged: vi.fn(), onStale: vi.fn(), onLogin: vi.fn(),
    };
    mocks.replace.mockRejectedValueOnce(new Error("network failure")).mockResolvedValueOnce({
      status: "success", data: { request: scopedRequest, link: "https://app/approve#token=new", linkEmail: null },
    });
    await act(() => root?.render(createElement(RequestActions, props)));
    await click("Make a new link");
    await act(() => {
      const select = container.querySelector<HTMLSelectElement>("select")!;
      select.value = scopedRequest.approvers![1].id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Make a new link");
    await act(() => root?.render(null));
    await act(() => root?.render(createElement(RequestActions, props)));
    await click("Send again");
    expect(mocks.replace.mock.calls[1]).toEqual(mocks.replace.mock.calls[0]);
    expect(mocks.replace.mock.calls[1][5]).toBe(scopedRequest.approvers![1].id);
    expect(container.querySelector<HTMLInputElement>('input[id^="approval-link-"]')?.value).toContain("token=new");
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
