import { afterEach, describe, expect, it, vi } from "vitest";
import { onBehalfLabel } from "@/components/approvals/approver-decisions";
import { downloadRequestSignoff, recordDecisionOnBehalf } from "@/lib/approvals/api";
import { EMPTY_REQUEST_VALUES, prepareRequest } from "@/lib/approvals/approval-values";
import { downloadSignoff, getCurrentApproval } from "@/lib/approvals/public-api";
import { copyChecklistTicks, setChecklistTick } from "@/lib/checklists/api";

/** Pins the team and client screens to docs/contracts/release-signoff-v1.md. */

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ACTOR = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const REQUEST = "dd581034-a64c-465a-98eb-0e31d938ba37";
const APPROVER = "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11";
const TOKEN = `pf_ap_${"a".repeat(43)}`;
const BASE = `/api/v1/organizations/${ORG}/projects/website`;

const calls: Array<{ url: string; init: RequestInit }> = [];
function stub(body: unknown, status = 200, headers: Record<string, string> = { "Content-Type": "application/json" }) {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  }));
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const snapshot = {
  version: 2, projectName: "Client Website", environmentName: "Staging",
  deployment: { label: "v2", url: null, recordedAt: "2026-11-29T10:30:00.000Z" },
  message: null, issues: [], hasBlockers: false, createdAt: "2026-11-30T07:00:00.000Z", checklist: [{ title: "Forms", done: true }],
};
const receipt = { decision: "APPROVED", note: null, confirmedName: "Ana", createdAt: "2026-11-30T08:00:00.000Z" };

describe("client page data", () => {
  it("keeps who recorded a decision made on the client's behalf, and refuses a malformed one", async () => {
    const onBehalf = { ...receipt, source: "TEAM_ON_BEHALF", method: "CALL", recordedByName: "Priya" };
    stub({ success: true, data: { status: "APPROVED", expiresAt: "2026-12-07T07:00:00.000Z", snapshot, decision: onBehalf } });
    expect(await getCurrentApproval(TOKEN)).toMatchObject({ status: "success", data: { decision: onBehalf } });

    stub({ success: true, data: { status: "APPROVED", expiresAt: "2026-12-07T07:00:00.000Z", snapshot, decision: { ...onBehalf, method: "FAX" } } });
    expect((await getCurrentApproval(TOKEN)).status).toBe("unavailable");
  });

  it("downloads the client PDF with the token only, and explains an undecided request", async () => {
    stub("%PDF-1.7", 200, { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="signoff-site-v2.pdf"' });
    const outcome = await downloadSignoff(TOKEN);
    expect(outcome).toMatchObject({ status: "success", filename: "signoff-site-v2.pdf" });
    expect(calls[0].url).toContain("/api/v1/approvals/current/signoff.pdf");
    expect(calls[0].init.credentials).toBe("omit");
    expect(new Headers(calls[0].init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);

    stub({ success: false, code: "APPROVAL_NOT_DECIDED", message: "Not decided" }, 409);
    expect(await downloadSignoff(TOKEN)).toEqual({ status: "not-decided" });
  });
});

describe("team approvals", () => {
  const target = { environmentId: "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", deploymentId: "645b21c1-7566-4d3f-a72d-ce99c14b3b8c", blocking: 0, supersedeRequestId: null };
  const filled = { ...EMPTY_REQUEST_VALUES, approverName: "Ana", approverEmail: "ana@client.com" };

  it("keeps the original shape for one approver and lists everyone for several", () => {
    expect(prepareRequest(filled, target, "m-1")).toMatchObject({ input: { approverName: "Ana", approverEmail: "ana@client.com" } });
    const several = prepareRequest({ ...filled, moreApprovers: [{ name: "Ben", email: "ben@client.com" }] }, target, "m-1");
    expect(several).toMatchObject({ input: { approvers: [{ name: "Ana", email: "ana@client.com" }, { name: "Ben", email: "ben@client.com" }] } });
    expect("input" in several && "approverName" in several.input).toBe(false);
  });

  it("refuses repeated emails, missing details and more than five approvers", () => {
    expect(prepareRequest({ ...filled, moreApprovers: [{ name: "Ana 2", email: "ANA@client.com" }] }, target, "m-1"))
      .toEqual({ errors: { moreApprovers: expect.stringContaining("different email") } });
    expect(prepareRequest({ ...filled, moreApprovers: [{ name: "", email: "x@client.com" }] }, target, "m-1"))
      .toEqual({ errors: { moreApprovers: expect.any(String) } });
    const six = Array.from({ length: 5 }, (_, index) => ({ name: `P${index}`, email: `p${index}@client.com` }));
    expect(prepareRequest({ ...filled, moreApprovers: six }, target, "m-1")).toEqual({ errors: { moreApprovers: expect.stringContaining("5") } });
  });

  it("records a decision on an approver's behalf, bound to the signed-in member", async () => {
    stub({ success: true, data: { approverId: APPROVER, status: "OPEN", approverEmail: "SENT" } });
    const input = { decision: "APPROVED" as const, method: "EMAIL" as const, evidenceNote: "Replied yes", clientMutationId: "m-2" };
    expect(await recordDecisionOnBehalf(ORG, "website", REQUEST, APPROVER, input, ACTOR)).toMatchObject({ status: "success", data: { approverEmail: "SENT" } });
    expect(calls[0].url).toContain(`${BASE}/approval-requests/${REQUEST}/approvers/${APPROVER}/decision-on-behalf`);
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(ACTOR);
    expect(JSON.parse(String(calls[0].init.body))).toEqual(input);
  });

  it("downloads the team PDF with the session", async () => {
    stub("%PDF-1.7", 200, { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="signoff.pdf"' });
    expect(await downloadRequestSignoff(ORG, "website", REQUEST)).toMatchObject({ status: "success", filename: "signoff.pdf" });
    expect(calls[0].url).toContain(`${BASE}/approval-requests/${REQUEST}/signoff.pdf`);
    expect(calls[0].init.credentials).toBe("include");
  });

  it("labels decisions recorded on an approver's behalf", () => {
    expect(onBehalfLabel({ name: "Ana", decisionSource: "TEAM_ON_BEHALF", recordedByName: "Priya", method: "CALL" }))
      .toBe("Recorded by Priya on behalf of Ana (phone or video call)");
    expect(onBehalfLabel({ name: "Ana", decisionSource: "APPROVER_LINK" })).toBeNull();
  });
});

describe("checklist client", () => {
  const entry = {
    item: { id: APPROVER, title: "Forms", description: null, required: true, visibleToClient: true, position: 0, archivedAt: null },
    check: { id: REQUEST, checkedBy: { id: ACTOR, name: "Priya" }, checkedAt: "2026-12-18T09:00:00.000Z", note: null, copiedFrom: null },
  };

  it("ticks an item on one deployment and copies from another", async () => {
    stub({ success: true, data: { entry } });
    expect((await setChecklistTick(ORG, "website", "env-1", "dep-2", APPROVER, { checked: true }, ACTOR)).status).toBe("success");
    expect(calls[0].url).toContain(`${BASE}/environments/env-1/deployments/dep-2/checklist/${APPROVER}`);
    expect(calls[0].init.method).toBe("PUT");
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(ACTOR);

    stub({ success: true, data: { deploymentId: "dep-2", entries: [entry], copied: 1 } });
    expect(await copyChecklistTicks(ORG, "website", "env-1", "dep-2", "dep-1", ACTOR)).toMatchObject({ status: "success", data: { copied: 1 } });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ fromDeploymentId: "dep-1" });
  });
});
