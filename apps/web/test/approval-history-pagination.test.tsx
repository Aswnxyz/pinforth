/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestSummary, ReadinessResponse } from "@/lib/approvals/api";

const mocks = vi.hoisted(() => ({ getReadiness: vi.fn(), listApprovalRequests: vi.fn(), pageResponses: [] as unknown[] }));
vi.mock("@/lib/approvals/api", () => mocks);

import { useReleaseData } from "@/components/approvals/use-release-data";

let container: HTMLDivElement;
let root: Root | null = null;
let state: ReturnType<typeof useReleaseData> | null = null;
function capture(next: ReturnType<typeof useReleaseData>) { state = next; }

function Probe() {
  capture(useReleaseData("org", "website", "environment", "deployment"));
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  state = null;
  mocks.getReadiness.mockResolvedValue({ status: "success", data: {} as ReadinessResponse });
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  root = null;
  container.remove();
  vi.clearAllMocks();
  mocks.pageResponses = [];
  vi.unstubAllGlobals();
});

describe("approval history pagination", () => {
  it("loads later history rows and discovers an older OPEN request independently", async () => {
    const firstPage = Array.from({ length: 25 }, (_, index) => ({
      id: `closed-${index}`, status: "APPROVED",
    })) as ApprovalRequestSummary[];
    const olderOpen = { id: "older-open", status: "OPEN" } as ApprovalRequestSummary;
    const secondPage = [olderOpen, firstPage[24]];
    mocks.listApprovalRequests.mockImplementation((_org, _project, query) => Promise.resolve({
      status: "success",
      data: query.status === "OPEN"
        ? { requests: [olderOpen], nextCursor: null }
        : query.cursor
          ? { requests: secondPage, nextCursor: null }
          : { requests: firstPage, nextCursor: "older-page" },
    }));

    root = createRoot(container);
    await act(() => root?.render(createElement(Probe)));

    expect(state?.requests.state.kind).toBe("ready");
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.requests : []).toHaveLength(25);
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.nextCursor : null).toBe("older-page");
    expect(state?.openRequest?.id).toBe("older-open");
    expect(mocks.listApprovalRequests).toHaveBeenCalledWith("org", "website", { environmentId: "environment" });
    expect(mocks.listApprovalRequests).toHaveBeenCalledWith("org", "website", { environmentId: "environment", status: "OPEN", limit: "1" });

    await act(() => state?.loadMore());
    expect(mocks.listApprovalRequests).toHaveBeenCalledWith("org", "website", { environmentId: "environment", cursor: "older-page" });
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.requests : []).toHaveLength(26);
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.requests.filter((request) => request.id === "closed-24") : []).toHaveLength(1);
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.nextCursor : "not-ready").toBeNull();
  });

  it("keeps loaded history when a later page fails and retries that page", async () => {
    const firstPage = Array.from({ length: 25 }, (_, index) => ({
      id: `terminal-${index}`, status: "APPROVED",
    })) as ApprovalRequestSummary[];
    const laterPage = { id: "terminal-older", status: "CHANGES_REQUESTED" } as ApprovalRequestSummary;
    mocks.listApprovalRequests.mockImplementation((_org, _project, query) => Promise.resolve(
      query.status === "OPEN"
        ? { status: "success", data: { requests: [], nextCursor: null } }
        : query.cursor
          ? mocks.pageResponses.shift()!
          : { status: "success", data: { requests: firstPage, nextCursor: "older-page" } },
    ));
    mocks.pageResponses = [
      { status: "unavailable", message: "Page temporarily unavailable." },
      { status: "success", data: { requests: [laterPage], nextCursor: null } },
    ];
    root = createRoot(container);
    await act(() => root?.render(createElement(Probe)));

    await act(() => state?.loadMore());
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.requests : []).toHaveLength(25);
    expect(state?.moreError).toBe("Page temporarily unavailable.");

    await act(() => state?.loadMore());
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.requests : []).toHaveLength(26);
    expect(state?.requests.state.kind === "ready" ? state.requests.state.data.requests.at(-1)?.id : null).toBe("terminal-older");
  });
});
