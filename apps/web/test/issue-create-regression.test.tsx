/** @vitest-environment happy-dom */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createIssue: vi.fn(),
  push: vi.fn((path: string) => { mocks.pathname = path; }),
  replace: vi.fn(),
  pathname: "/w/oicunt-ai/projects/qzen/issues/new",
  guardStart: vi.fn(() => 1),
  guardAccept: vi.fn(() => true),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, replace: mocks.replace }), usePathname: () => mocks.pathname }));
vi.mock("next/link", () => ({ default: ({ href, children, ...props }: { href: string; children: ReactNode }) => createElement("a", { href, ...props }, children) }));
vi.mock("@/lib/issues/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/issues/api")>("@/lib/issues/api");
  return { ...actual, createIssue: mocks.createIssue };
});
vi.mock("@/lib/auth/context", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }));
vi.mock("@/lib/issues/use-guarded-load", () => ({
  useGuardedLoad: () => ({
    state: { kind: "ready", data: { project: { name: "Qzen", environments: [] }, members: [] } },
    guard: { start: mocks.guardStart, accept: mocks.guardAccept },
    retry: vi.fn(),
  }),
}));
vi.mock("@/components/issues/issue-page-shell", () => ({
  IssuePageShell: ({ children }: { children: (org: unknown, params: unknown) => ReactNode }) =>
    createElement("div", null, children({ id: "org-1", slug: "oicunt-ai", name: "OICUNT AI" }, { projectSlug: "qzen" })),
  BackLink: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children),
  LoadStateView: () => createElement("p", null, "Loading"),
}));

import NewIssuePage from "@/app/w/[orgSlug]/projects/[projectSlug]/issues/new/page";

let root: Root | null = null;
let container: HTMLDivElement;

function titleInput() { return container.querySelector<HTMLInputElement>('input[name="title"]')!; }
function createButton(label = "Create issue") {
  const found = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
function setTitle(value: string) {
  act(() => {
    const input = titleInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function submit() {
  container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  mocks.createIssue.mockReset();
  mocks.push.mockClear();
  mocks.replace.mockClear();
  mocks.pathname = "/w/oicunt-ai/projects/qzen/issues/new";
  mocks.guardStart.mockClear();
  mocks.guardAccept.mockClear();
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

describe("new issue creation state", () => {
  it("blocks duplicate clicks, resets after success, and opens a fresh form on the next visit", async () => {
    let resolveCreate!: (value: unknown) => void;
    const committed = new Promise((resolve) => { resolveCreate = resolve; });
    mocks.createIssue.mockReturnValueOnce(committed).mockResolvedValueOnce({ status: "success", data: { number: 2 } });
    await act(() => root?.render(createElement(NewIssuePage)));
    setTitle("First issue");

    await act(() => { submit(); submit(); });
    expect(mocks.createIssue).toHaveBeenCalledTimes(1);
    expect(createButton("Creating…").disabled).toBe(true);

    await act(async () => { resolveCreate({ status: "success", data: { number: 1 } }); await committed; });
    expect(mocks.push).toHaveBeenCalledWith("/w/oicunt-ai/projects/qzen/issues/1");
    expect(titleInput().value).toBe("");
    expect(createButton().disabled).toBe(false);

    // Keep the page component mounted to model an App Router route-cache restore.
    mocks.pathname = "/w/oicunt-ai/projects/qzen/issues";
    await act(() => root?.render(createElement(NewIssuePage)));
    mocks.pathname = "/w/oicunt-ai/projects/qzen/issues/new";
    await act(() => root?.render(createElement(NewIssuePage)));
    expect(titleInput().value).toBe("");

    setTitle("Second issue");
    await act(() => submit());
    expect(mocks.createIssue).toHaveBeenCalledTimes(2);
    expect(mocks.createIssue.mock.calls[1][2].title).toBe("Second issue");
  });

  it("preserves values after a definite failure and does not auto-retry an unknown outcome", async () => {
    mocks.createIssue
      .mockResolvedValueOnce({ status: "rejected", message: "Title is already in use." })
      .mockResolvedValueOnce({ status: "unavailable", message: "connection lost" });
    await act(() => root?.render(createElement(NewIssuePage)));
    setTitle("Keep this title");
    await act(() => submit());
    expect(titleInput().value).toBe("Keep this title");
    expect(container.textContent).toContain("Title is already in use.");

    await act(() => submit());
    expect(mocks.createIssue).toHaveBeenCalledTimes(2);
    expect(titleInput().value).toBe("Keep this title");
    expect(container.textContent).toContain("Check the issue list before trying again");
    expect(createButton("Create anyway").disabled).toBe(false);

    mocks.pathname = "/w/oicunt-ai/projects/qzen/issues";
    await act(() => root?.render(createElement(NewIssuePage)));
    mocks.pathname = "/w/oicunt-ai/projects/qzen/issues/new";
    await act(() => root?.render(createElement(NewIssuePage)));
    expect(mocks.createIssue).toHaveBeenCalledTimes(2);
    expect(titleInput().value).toBe("Keep this title");
    expect(container.textContent).toContain("Check the issue list before trying again");
  });
});
