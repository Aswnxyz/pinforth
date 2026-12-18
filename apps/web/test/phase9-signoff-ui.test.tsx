/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...props }, children),
}));
vi.mock("@/lib/auth/context", () => ({ useAuth: () => ({ user: { id: "a8db7d04-35bf-4ff0-aa24-f111d5749a45" } }) }));

import { ApproveContent } from "@/app/approve/approve-content";
import { ApprovalLinkOnce } from "@/components/approvals/approval-link-once";
import { ApproverDecisions } from "@/components/approvals/approver-decisions";
import { DeploymentChecklist } from "@/components/checklists/deployment-checklist";

const ME = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const TOKEN = `pf_ap_${"a".repeat(43)}`;
const A1 = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";
const A2 = "1f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d12";
const snapshot = {
  version: 2, projectName: "Client Website", environmentName: "Staging",
  deployment: { label: "v2", url: null, recordedAt: "2026-11-29T10:30:00.000Z" },
  message: null, issues: [], hasBlockers: false, createdAt: "2026-11-30T07:00:00.000Z", checklist: [{ title: "Forms", done: true }],
};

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
function serve(answer: (url: string, init: RequestInit) => [number, unknown]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const [status, data] = answer(String(url), init);
    return new Response(JSON.stringify(status < 300 ? { success: true, data } : data), { status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

describe("client approval page", () => {
  async function open() {
    vi.spyOn(window.location, "hash", "get").mockReturnValue(`#token=${TOKEN}`);
    vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    await act(async () => { root?.render(createElement(ApproveContent)); });
    await flush();
  }

  it("says plainly when the team recorded the decision, and shows everyone's progress and the PDF", async () => {
    serve(() => [200, {
      status: "APPROVED", expiresAt: "2026-12-07T07:00:00.000Z", snapshot,
      decision: { decision: "APPROVED", note: null, confirmedName: "Ana", createdAt: "2026-11-30T08:00:00.000Z", source: "TEAM_ON_BEHALF", method: "CALL", recordedByName: "Priya" },
      approvers: [
        { name: "Ana", isYou: true, decision: "APPROVED", onBehalf: true },
        { name: "Ben", isYou: false, decision: "APPROVED", onBehalf: false },
      ],
    }]);
    await open();
    expect(container.textContent).toContain("The team recorded your approval of v2");
    expect(container.textContent).toContain("Recorded by Priya on your behalf (phone or video call)");
    expect(container.textContent).not.toContain("You approved v2");
    expect(container.textContent).toContain("Approvals: 2 of 2");
    expect(container.textContent).toContain("Ana (you)");
    expect(button("Download sign-off (PDF)")).toBeDefined();
  });

  it("offers no PDF while the request is still open", async () => {
    serve(() => [200, {
      status: "OPEN", expiresAt: "2026-12-07T07:00:00.000Z", snapshot, decision: null,
      approvers: [{ name: "Ana", isYou: true, decision: null, onBehalf: false }, { name: "Ben", isYou: false, decision: "APPROVED", onBehalf: false }],
    }]);
    await open();
    expect(container.textContent).toContain("Approvals: 1 of 2");
    expect([...container.querySelectorAll("button")].map((item) => item.textContent)).not.toContain("Download sign-off (PDF)");
  });
});

const request = {
  id: "dd581034-a64c-465a-98eb-0e31d938ba37", status: "OPEN", expiresAt: "2026-12-07T07:00:00.000Z",
  deployment: { label: "v2" }, approverName: "Ana", approverEmail: "ana@client.com",
  approvalProgress: { approved: 1, total: 2 },
  approvers: [
    { id: A1, position: 0, name: "Ana", email: "ana@client.com", expiresAt: "2026-12-07T07:00:00.000Z",
      decision: { decision: "APPROVED", createdAt: "2026-11-30T08:00:00.000Z" }, decisionSource: "TEAM_ON_BEHALF",
      recordedByName: "Priya", method: "EMAIL", evidenceNote: "Replied yes", evidenceIds: ["e1"] },
    { id: A2, position: 1, name: "Ben", email: "ben@client.com", expiresAt: "2026-12-07T07:00:00.000Z", decision: null, decisionSource: null },
  ],
} as unknown as ApprovalRequestDetail;

describe("team request page", () => {
  it("labels a decision recorded on someone's behalf and records one for an undecided approver", async () => {
    const calls = serve(() => [200, { approverId: A2, status: "OPEN", approverEmail: "SENT" }]);
    const onRecorded = vi.fn();
    await act(() => root?.render(createElement(ApproverDecisions, {
      orgId: "org", projectSlug: "site", request, canManage: true, meId: ME, onRecorded, onLogin: vi.fn(),
    })));
    expect(container.textContent).toContain("Approvers · 1 of 2 approved");
    expect(container.textContent).toContain("Recorded by Priya on behalf of Ana (email)");
    expect(container.textContent).toContain("Team-only evidence note: Replied yes · 1 file attached");

    await act(() => button("Record their decision (given outside Pinforth)").click());
    await act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(container.textContent).toContain("Say how the approver gave their decision");
    expect(calls).toHaveLength(0);

    const note = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Ben said yes on a call");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    expect(calls[0].url).toContain(`/approvers/${A2}/decision-on-behalf`);
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ decision: "APPROVED", method: "EMAIL", evidenceNote: "Ben said yes on a call", evidenceIds: [] });
    expect(onRecorded).toHaveBeenCalledWith(expect.stringContaining("Ben was emailed about it."));
  });

  it("shows each approver's one-time link after the final copy is reviewed", async () => {
    const detail = { ...request, snapshot } as unknown as ApprovalRequestDetail;
    await act(() => root?.render(createElement(ApprovalLinkOnce, {
      request: detail, link: null, provisionalSnapshot: null, requestHref: "/r",
      links: [{ approverId: A1, link: "https://app/approve#token=one", linkEmail: "SENT" }, { approverId: A2, link: "https://app/approve#token=two", linkEmail: null }],
    })));
    expect(container.textContent).toContain("Approval links ready");
    expect(container.textContent).toContain("Emailed to ana@client.com");
    expect(container.textContent).not.toContain("token=one");
    await act(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect([...container.querySelectorAll<HTMLInputElement>('input[id^="approval-link-"]')].map((input) => input.value))
      .toEqual(["https://app/approve#token=one", "https://app/approve#token=two"]);
  });
});

describe("deployment checklist", () => {
  const entry = (checked: boolean) => ({
    item: { id: A1, title: "Forms tested on mobile", description: null, required: true, visibleToClient: true, position: 0, archivedAt: null },
    check: checked ? { id: A2, checkedBy: { id: ME, name: "Priya" }, checkedAt: "2026-12-18T09:00:00.000Z", note: null, copiedFrom: null } : null,
  });

  it("ticks an item on this version and refreshes readiness", async () => {
    const calls = serve((_url, init) => init.method === "PUT" ? [200, { entry: entry(true) }] : [200, { deploymentId: "d2", entries: [entry(false)] }]);
    const onChanged = vi.fn();
    await act(() => root?.render(createElement(DeploymentChecklist, {
      orgId: "org", projectSlug: "site", environmentId: "env", deployment: { id: "d2", label: "v2" },
      otherDeployments: [{ id: "d1", label: "v1" }], onChanged,
    })));
    await flush();
    expect(container.textContent).toContain("Forms tested on mobile");
    expect(container.textContent).toContain("Required");

    await act(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await flush();
    expect(calls.at(-1)?.url).toContain("/environments/env/deployments/d2/checklist/");
    expect(container.textContent).toContain("Ticked by Priya");
    expect(onChanged).toHaveBeenCalled();
    expect(button("Copy ticks")).toBeDefined();
  });
});
