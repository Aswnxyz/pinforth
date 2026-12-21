import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentApproval, prepareDecision, readApprovalToken, recordDecision } from "@/lib/approvals/public-api";

/** Pins the public half of docs/contracts/approvals-v1.md. */

const TOKEN = `pf_ap_${"a".repeat(43)}`;
const snapshot = {
  version: 1, projectName: "Client Website", environmentName: "Staging",
  deployment: { label: "v1", url: "https://staging.example.com/", recordedAt: "2026-11-29T10:30:00.000Z" },
  message: "Review checkout.", issues: [{ number: 1, title: "Checkout", state: "VERIFIED" }], hasBlockers: true,
  createdAt: "2026-11-30T07:00:00.000Z",
};
const receipt = { decision: "CHANGES_REQUESTED", note: "Update checkout.", confirmedName: "Client Reviewer", createdAt: "2026-11-30T07:15:00.000Z" };
const approvalReceipt = { ...receipt, decision: "APPROVED", note: "My approval" };
const input = { decision: "APPROVED" as const, note: null, confirmedName: "Client Reviewer", confirmedEmail: "reviewer@example.com", clientMutationId: "c-1" };

function stubFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the link", () => {
  it("reads only a well-formed approval token from the fragment", () => {
    expect(readApprovalToken(`#token=${TOKEN}`)).toBe(TOKEN);
    expect(readApprovalToken(`#token=pf_gr_${"a".repeat(43)}`)).toBeNull();
    expect(readApprovalToken("#token=pf_ap_short")).toBeNull();
    expect(readApprovalToken("")).toBeNull();
  });
});

describe("reading the request", () => {
  it.each([
    snapshot,
    { ...snapshot, version: 2, checklist: [{ title: "Check checkout", done: true }] },
  ])("reads both open and decided client links with snapshot version $version", async (candidate) => {
    const data = { status: "OPEN", expiresAt: "2026-12-07T07:00:00.000Z", snapshot: candidate, decision: null };
    stubFetch({ success: true, data });
    expect(await getCurrentApproval(TOKEN)).toEqual({ status: "success", data });

    const decided = { ...data, status: receipt.decision, decision: receipt };
    stubFetch({ success: true, data: decided });
    expect(await getCurrentApproval(TOKEN)).toEqual({ status: "success", data: decided });
  });

  it.each([
    { status: "OPEN", decision: approvalReceipt },
    { status: "OPEN", decision: null },
    { status: "CHANGES_REQUESTED", decision: approvalReceipt },
    { status: "CHANGES_REQUESTED", decision: null },
  ])("reads request status $status independently of the viewer's receipt", async ({ status, decision }) => {
    const expiresAt = "2026-12-07T07:00:00.000Z";
    const approvers = [
      { name: "Client Reviewer", isYou: true, decision: decision?.decision ?? null, onBehalf: false },
      {
        name: "Other Reviewer", isYou: false, decision: status === "OPEN" ? null : "CHANGES_REQUESTED", onBehalf: false,
        note: "PRIVATE-OTHER-NOTE", createdAt: "PRIVATE-OTHER-TIME", email: "PRIVATE-OTHER-EMAIL",
      },
    ];
    const receiptWithExtraData = decision ? { ...decision, confirmedEmail: "PRIVATE-EMAIL" } : null;
    stubFetch({ success: true, data: { status, expiresAt, snapshot, decision: receiptWithExtraData, approvers } });

    // Peers keep only name, decision and whether the team recorded it; never emails, notes or times.
    expect(await getCurrentApproval(TOKEN)).toEqual({
      status: "success",
      data: {
        status, expiresAt, snapshot, decision, multipleApprovers: true,
        approvers: approvers.map(({ name, isYou, decision: choice, onBehalf }) => ({ name, isYou, decision: choice, onBehalf })),
      },
    });
  });

  it.each([
    { status: "OPEN", decision: receipt },
    { status: "CHANGES_REQUESTED", decision: { ...approvalReceipt, createdAt: 123 } },
    { status: "APPROVED", decision: null },
  ])("rejects inconsistent statuses and malformed receipts for $status", async ({ status, decision }) => {
    stubFetch({ success: true, data: { status, expiresAt: "2026-12-07T07:00:00.000Z", snapshot, decision } });
    expect((await getCurrentApproval(TOKEN)).status).toBe("unavailable");
  });

  it("sends the token as a Bearer header without cookies", async () => {
    const calls = stubFetch({ success: true, data: { status: "OPEN", expiresAt: "2026-12-07T07:00:00.000Z", snapshot, decision: null } });
    expect(await getCurrentApproval(TOKEN)).toMatchObject({ status: "success", data: { status: "OPEN" } });
    expect(calls[0].url).toMatch(/\/api\/v1\/approvals\/current$/);
    expect(calls[0].init.credentials).toBe("omit");
    expect(new Headers(calls[0].init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("reads decided, withdrawn and replaced requests", async () => {
    stubFetch({ success: true, data: { status: "CHANGES_REQUESTED", expiresAt: "2026-12-07T07:00:00.000Z", snapshot, decision: receipt } });
    expect(await getCurrentApproval(TOKEN)).toMatchObject({ status: "success", data: { decision: { note: "Update checkout." } } });
    stubFetch({ success: true, data: { status: "WITHDRAWN" } });
    expect(await getCurrentApproval(TOKEN)).toEqual({ status: "success", data: { status: "WITHDRAWN" } });
    stubFetch({ success: true, data: { status: "SUPERSEDED" } });
    expect(await getCurrentApproval(TOKEN)).toEqual({ status: "success", data: { status: "SUPERSEDED" } });
  });

  it("never shows a copy that isn't the frozen shape, or a receipt that disagrees with the status", async () => {
    stubFetch({ success: true, data: { status: "OPEN", expiresAt: "x", snapshot: { ...snapshot, baseline: [] }, decision: null } });
    expect((await getCurrentApproval(TOKEN)).status).toBe("unavailable");
    stubFetch({ success: true, data: { status: "APPROVED", expiresAt: "x", snapshot, decision: receipt } });
    expect((await getCurrentApproval(TOKEN)).status).toBe("unavailable");
  });

  it("tells an invalid link from an expired one and a busy server", async () => {
    stubFetch({ success: false, code: "UNAUTHORIZED", message: "Invalid approval token" }, 401);
    expect(await getCurrentApproval(TOKEN)).toEqual({ status: "invalid" });
    stubFetch({ success: false, code: "APPROVAL_LINK_EXPIRED", message: "This approval link has expired" }, 410);
    expect(await getCurrentApproval(TOKEN)).toEqual({ status: "expired" });
    stubFetch({ success: false, code: "TOO_MANY_REQUESTS", message: "Too many" }, 429);
    expect((await getCurrentApproval(TOKEN)).status).toBe("rate-limited");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    expect((await getCurrentApproval(TOKEN)).status).toBe("unavailable");
  });
});

describe("deciding", () => {
  it("posts the decision and reads the receipt, first time or replayed", async () => {
    const calls = stubFetch({ success: true, data: { status: "CHANGES_REQUESTED", decision: receipt } }, 201);
    expect(await recordDecision(TOKEN, { ...input, decision: "CHANGES_REQUESTED", note: "Update checkout." })).toMatchObject({
      status: "success", outcome: "CHANGES_REQUESTED",
    });
    expect(calls[0].url).toMatch(/\/approvals\/current\/decision$/);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.credentials).toBe("omit");
    stubFetch({ success: true, data: { status: "CHANGES_REQUESTED", decision: receipt } }, 200);
    expect((await recordDecision(TOKEN, input)).status).toBe("success");
  });

  it.each(["OPEN", "CHANGES_REQUESTED"])("accepts an approval receipt while the request is %s", async (status) => {
    stubFetch({ success: true, data: { status, decision: approvalReceipt } }, 201);
    expect(await recordDecision(TOKEN, input)).toEqual({ status: "success", outcome: status, decision: approvalReceipt });
  });

  it("maps the refusals the page acts on", async () => {
    stubFetch({ success: false, code: "APPROVAL_NOT_OPEN", message: "no longer open" }, 409);
    expect((await recordDecision(TOKEN, input)).status).toBe("not-open");
    stubFetch({ success: false, code: "IDEMPOTENCY_KEY_REUSED", message: "reused" }, 409);
    expect((await recordDecision(TOKEN, input)).status).toBe("conflict");
    stubFetch({ success: false, code: "APPROVER_EMAIL_MISMATCH", message: "x" }, 403);
    expect((await recordDecision(TOKEN, input)).status).toBe("email-mismatch");
    stubFetch({ success: false, code: "VALIDATION_ERROR", message: "x", details: [{ path: "note", message: "A note is required" }] }, 400);
    expect(await recordDecision(TOKEN, input)).toMatchObject({ status: "rejected", fields: { note: "A note is required" } });
    stubFetch({ success: false, code: "APPROVAL_LINK_EXPIRED", message: "expired" }, 410);
    expect((await recordDecision(TOKEN, input)).status).toBe("expired");
  });

  it("needs a name, an email, and a note when asking for changes", () => {
    expect(prepareDecision({ decision: "CHANGES_REQUESTED", note: " ", confirmedName: "", confirmedEmail: "nope" }, "c-1")).toEqual({
      errors: { note: "Say what needs to change.", confirmedName: "Enter your name.", confirmedEmail: expect.any(String) },
    });
    expect(prepareDecision({ decision: "APPROVED", note: "", confirmedName: "Ann", confirmedEmail: "ann@example.com" }, "c-1")).toEqual({
      input: { decision: "APPROVED", note: "", confirmedName: "Ann", confirmedEmail: "ann@example.com", clientMutationId: "c-1" },
    });
  });
});
