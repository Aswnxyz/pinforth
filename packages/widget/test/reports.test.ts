import { afterEach, describe, expect, it, vi } from "vitest";
import { mountWidget, type WidgetController } from "../src/widget";
import type { WidgetSession } from "../src/session";

/** Pins docs/contracts/client-progress-v1.md from the widget's side. */

const session: WidgetSession = {
  kind: "GUEST",
  token: "pf_ws_7e930182417df8a95628103759247190",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  projectName: "Portal",
  environment: { name: "Staging", url: "https://staging.acme.com" },
  roundName: "Sprint 14",
  reviewer: { name: "Alice", email: null },
};

let widget: WidgetController | null = null;

afterEach(() => {
  widget?.destroy();
  widget = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  document.body.replaceChildren();
});

const shadow = () => document.querySelector("[data-pinforth-widget]")!.shadowRoot!;
const panelText = () => shadow().querySelector(".panel")?.textContent ?? "";
const button = (label: string) =>
  [...shadow().querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const counts = { RECEIVED: 1, IN_PROGRESS: 0, FIX_BEING_CHECKED: 1, FIXED_AND_CHECKED: 0, NOT_CHANGING: 1, CLOSED: 0 };
const report = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `Report ${number}`,
  pageUrl: "https://staging.acme.com/checkout?step=2",
  progress: { state: "RECEIVED", reason: null },
  createdAt: "2026-12-08T14:35:15.000Z",
  publicCommentCount: 0,
  lastTeamReplyAt: null,
  ...over,
});
const teamComment = {
  id: "c-1", author: { kind: "TEAM", name: "Priya" }, body: "Which browser?", createdAt: "2026-12-09T09:10:00.000Z", editedAt: null,
};
const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ success: true, data }), { status });
const fail = (status: number, code = "X") => new Response(JSON.stringify({ success: false, code, message: "No" }), { status });
const page = (nextCursor: string | null = null) => ({ limit: 20, nextCursor, hasMore: nextCursor !== null });

type Call = { url: string; method: string; body: unknown; headers: Record<string, string>; credentials?: string };

/** Answers each request with the first handler whose test matches, in order of registration. */
function serve(...routes: Array<[test: (call: Call) => boolean, answer: () => Response]>) {
  const calls: Call[] = [];
  const used = new Set<number>();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call: Call = {
      url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined,
      headers: init.headers as Record<string, string>, credentials: init.credentials,
    };
    calls.push(call);
    const index = routes.findIndex(([test], i) => !used.has(i) && test(call));
    if (index === -1) throw new Error(`Unexpected ${call.method} ${url}`);
    used.add(index);
    return routes[index][1]();
  }));
  return calls;
}

const isList = (call: Call) => call.method === "GET" && call.url.endsWith("/api/v1/widget/reports");
const isDetail = (number: number) => (call: Call) => call.method === "GET" && call.url.endsWith(`/api/v1/widget/reports/${number}`);
const isReply = (call: Call) => call.method === "POST" && call.url.endsWith("/comments");

async function openList() {
  widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "home" } });
  button("Your reports").click();
  await flush();
}

describe("your reports", () => {
  it("lists the reviewer's reports in plain words, with a new-reply badge, without cookies", async () => {
    const calls = serve([isList, () => ok({
      reports: [
        report(3, { progress: { state: "NOT_CHANGING", reason: "DUPLICATE" } }),
        report(2, { progress: { state: "FIX_BEING_CHECKED", reason: null }, publicCommentCount: 1, lastTeamReplyAt: teamComment.createdAt }),
        report(1),
      ],
      counts,
      pagination: page(),
    })]);
    await openList();

    const text = panelText();
    expect(text).toContain("1 received · 1 fixed, being checked · 1 not changing");
    expect(text).toContain("#3 Report 3Not changing · Already reported");
    expect(text).toContain("#2 Report 2Fixed, being checked");
    expect(shadow().querySelectorAll(".badge")).toHaveLength(1);
    expect(calls[0]).toMatchObject({ credentials: "omit", headers: { Authorization: `Bearer ${session.token}` } });
    expect(shadow().activeElement?.textContent).toContain("#3");
  });

  it("opens a report with the team's replies, then clears its badge", async () => {
    const replied = report(2, { publicCommentCount: 1, lastTeamReplyAt: teamComment.createdAt });
    serve(
      [isList, () => ok({ reports: [replied], counts, pagination: page() })],
      [isDetail(2), () => ok({ report: replied, comments: [teamComment], pagination: page() })],
      [isList, () => ok({ reports: [replied], counts, pagination: page() })],
    );
    await openList();
    expect(shadow().querySelector(".badge")).not.toBeNull();

    shadow().querySelector<HTMLButtonElement>("button.report")!.click();
    await flush();
    expect(panelText()).toContain("Report #2");
    expect(panelText()).toContain("Priya");
    expect(panelText()).toContain("Which browser?");
    expect(panelText()).toContain("/checkout");
    expect(panelText()).not.toContain("step=2");

    button("Back to your reports").click();
    await flush();
    expect(shadow().querySelector(".badge")).toBeNull();
  });

  it("sends a reply once across an unknown outcome, then shows it", async () => {
    const mine = { id: "c-2", author: { kind: "YOU", name: "Alice" }, body: "Safari 18", createdAt: "2026-12-09T10:00:00.000Z", editedAt: null };
    const calls = serve(
      [isList, () => ok({ reports: [report(2)], counts, pagination: page() })],
      [isDetail(2), () => ok({ report: report(2), comments: [teamComment], pagination: page() })],
      [isReply, () => fail(503)],
      [isReply, () => ok({ comment: mine }, 201)],
    );
    await openList();
    shadow().querySelector<HTMLButtonElement>("button.report")!.click();
    await flush();

    button("Send reply").click();
    expect(panelText()).toContain("Write your reply first.");

    const box = shadow().querySelector<HTMLTextAreaElement>("textarea[name='reply']")!;
    box.value = "  Safari 18 ";
    box.dispatchEvent(new Event("input"));
    shadow().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(panelText()).toContain("won’t be sent twice");

    button("Try again").click();
    await flush();
    const posts = calls.filter(isReply);
    expect(posts).toHaveLength(2);
    expect(posts[0].body).toEqual({ body: "Safari 18", clientMutationId: expect.any(String) });
    expect((posts[1].body as { clientMutationId: string }).clientMutationId)
      .toBe((posts[0].body as { clientMutationId: string }).clientMutationId);
    expect(panelText()).toContain("Reply sent.");
    expect([...shadow().querySelectorAll(".comments li")].map((li) => li.textContent)).toEqual([
      expect.stringContaining("Which browser?"),
      expect.stringContaining("You"),
    ]);
    expect(shadow().querySelector<HTMLTextAreaElement>("textarea[name='reply']")!.value).toBe("");
  });

  it("pages more reports onto the list", async () => {
    const calls = serve(
      [isList, () => ok({ reports: [report(3)], counts, pagination: page("Mg") })],
      [(call) => call.url.endsWith("/reports?cursor=Mg"), () => ok({ reports: [report(2)], counts, pagination: page() })],
    );
    await openList();
    button("Show more").click();
    await flush();
    expect(shadow().querySelectorAll("button.report")).toHaveLength(2);
    expect(calls[1].url).toBe("http://api.test/api/v1/widget/reports?cursor=Mg");
  });

  it("goes back to the list when a report is no longer available", async () => {
    serve(
      [isList, () => ok({ reports: [report(2)], counts, pagination: page() })],
      [isDetail(2), () => fail(404, "NOT_FOUND")],
    );
    await openList();
    shadow().querySelector<HTMLButtonElement>("button.report")!.click();
    await flush();
    expect(panelText()).toContain("Your reports");
    expect(panelText()).toContain("That report is no longer available.");
  });

  it("offers a retry for an unreadable answer", async () => {
    serve(
      [isList, () => ok({ reports: [{ number: "two" }], counts, pagination: page() })],
      [isList, () => ok({ reports: [], counts, pagination: page() })],
    );
    await openList();
    expect(panelText()).toContain("unexpected response");
    button("Try again").click();
    await flush();
    expect(panelText()).toContain("You haven’t sent any reports yet.");
  });

  it("ends the review when the round is closed or the session stops working", async () => {
    serve([isList, () => fail(403, "FORBIDDEN")]);
    await openList();
    expect(panelText()).toContain("This review has ended");
    expect(panelText()).toContain("The team has closed this review.");
    widget?.destroy();
    document.body.replaceChildren();

    serve([isList, () => fail(401, "UNAUTHORIZED")]);
    await openList();
    expect(panelText()).toContain("Your review session has ended");
  });

  it("can be reached from the confirmation after sending a report", async () => {
    serve([isList, () => ok({ reports: [report(15)], counts, pagination: page() })]);
    widget = mountWidget({ apiBase: "http://api.test", session, view: { kind: "sent", number: 15 } });
    button("Your reports").click();
    await flush();
    expect(panelText()).toContain("#15 Report 15");
  });
});
