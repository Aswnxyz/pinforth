/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnvironmentDeployments } from "@/components/deployments/environment-deployments";
import { IssueFilters } from "@/components/issues/issue-filters";
import { filtersFromSearch, type IssueCounts } from "@/lib/issues/api";
import { overviewHref } from "@/lib/organizations/overview-api";

/** Pins docs/contracts/pre-launch-cleanup-v1.md FE-2 and FE-3. */

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ENV = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";
const AT = "2026-12-18T09:00:00.000Z";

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
  window.location.hash = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function render(element: React.ReactElement) {
  await act(() => root?.render(element));
  await flush();
}
const pressed = () =>
  [...container.querySelectorAll("button[aria-pressed=true]")].map((item) => item.textContent?.trim());

const counts: IssueCounts = { all: 20, NEW: 4, IN_PROGRESS: 3, READY_FOR_VERIFICATION: 2, VERIFIED: 5, CLOSED: 6 };

describe("issue filters from overview links", () => {
  it("shows the overview's open, high-priority list as the Open tab and the High or Critical option", async () => {
    const filters = filtersFromSearch(new URL(overviewHref("acme", "site", "highPriorityOpen"), "https://pinforth.test").searchParams);
    const onChange = vi.fn();
    await render(<IssueFilters filters={filters} counts={counts} assignees={[]} onChange={onChange} />);

    expect(pressed()).toEqual(["Open9"]);
    expect(container.querySelector<HTMLSelectElement>("select[name=priority]")?.value).toBe("HIGH,CRITICAL");

    const select = container.querySelector<HTMLSelectElement>("select[name=priority]")!;
    await act(() => {
      select.value = "LOW";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith({ ...filters, priority: ["LOW"] });
  });

  it("shows a status combination with no tab of its own so it can be cleared", async () => {
    const onChange = vi.fn();
    await render(
      <IssueFilters filters={{ status: ["NEW", "CLOSED"], priority: null, type: null, assignee: null }} counts={counts} assignees={[]} onChange={onChange} />,
    );
    expect(pressed()).toEqual(["New or Closed10"]);
  });
});

describe("reported-on landing", () => {
  it("opens the deployment history when the link targets this environment", async () => {
    window.location.hash = `#deployments-${ENV}`;
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const fetch = vi.fn(async (_url: string) => Response.json({ success: true, data: { deployments: [], nextCursor: null } }));
    vi.stubGlobal("fetch", fetch);

    await render(
      <EnvironmentDeployments
        orgId={ORG}
        projectSlug="site"
        environment={{ id: ENV, name: "Staging" }}
        latest={{ id: "d4e5f6a7-b8c9-4dab-9cde-f0123456789a", label: "v1.4", createdAt: AT }}
        canManage={false}
        onGone={() => {}}
        onLogin={() => {}}
      />,
    );

    expect(container.querySelector("button[aria-expanded=true]")?.textContent).toContain("Deployment history");
    expect(scrolled).toHaveBeenCalled();
    expect(String(fetch.mock.calls[0]?.[0])).toContain(`/environments/${ENV}/deployments`);
  });

  it("stays closed for another environment's link", async () => {
    window.location.hash = "#deployments-other";
    vi.stubGlobal("fetch", vi.fn());
    await render(
      <EnvironmentDeployments
        orgId={ORG}
        projectSlug="site"
        environment={{ id: ENV, name: "Staging" }}
        latest={{ id: "d4e5f6a7-b8c9-4dab-9cde-f0123456789a", label: "v1.4", createdAt: AT }}
        canManage={false}
        onGone={() => {}}
        onLogin={() => {}}
      />,
    );
    expect(container.querySelector("button[aria-expanded=true]")).toBeNull();
  });
});
