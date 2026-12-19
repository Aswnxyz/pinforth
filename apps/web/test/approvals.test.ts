import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadinessChecklist } from "@pinforth/shared";
import {
  createApprovalRequest,
  getApprovalCount,
  getApprovalRequest,
  getReadiness,
  isSnapshot,
  replaceApprovalLink,
  withdrawApprovalRequest,
} from "@/lib/approvals/api";
import { EMPTY_REQUEST_VALUES, isExpired, linkEmailNotice, prepareRequest, previewSnapshot, scopedIssues } from "@/lib/approvals/approval-values";

/** Pins docs/contracts/approvals-v1.md for the team screens. */

const ORG_ID = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const BASE = `/api/v1/organizations/${ORG_ID}/projects/website`;
const ENV_ID = "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086";
const DEP_ID = "645b21c1-7566-4d3f-a72d-ce99c14b3b8c";
const ACTOR = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const REQUEST_ID = "dd581034-a64c-465a-98eb-0e31d938ba37";

const environment = { id: ENV_ID, name: "Staging", slug: "staging", url: "https://staging.example.com/?preview=1#x" };
const deployment = (over = {}) => ({
  id: DEP_ID, environmentId: ENV_ID, label: "v1", url: null, createdAt: "2026-11-29T10:30:00.000Z", ...over,
});
const issue = (number: number, group: string, over = {}) => ({
  id: `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
  number, title: `Issue ${number}`, environmentId: ENV_ID, status: "NEW", priority: "LOW",
  closeReason: null, group, blocking: false, latestAttempt: null, ...over,
});
const emptyGroups = () => ({
  VERIFIED_ON_DEPLOYMENT: [] as unknown[], NEEDS_REVERIFICATION: [] as unknown[], AWAITING_VERIFICATION: [] as unknown[],
  UNRESOLVED: [] as unknown[], CLOSED_WITHOUT_RESOLUTION: [] as unknown[],
});

function readiness(over: Record<string, unknown> = {}) {
  const groups = emptyGroups();
  groups.UNRESOLVED = [issue(3, "UNRESOLVED", { priority: "HIGH", blocking: true })];
  groups.VERIFIED_ON_DEPLOYMENT = [issue(1, "VERIFIED_ON_DEPLOYMENT", {
    status: "VERIFIED",
    latestAttempt: { id: "f-1", attemptNumber: 1, deploymentId: DEP_ID, withdrawnAt: null, verification: { id: "v-1", result: "PASS", deploymentId: DEP_ID } },
  })];
  groups.CLOSED_WITHOUT_RESOLUTION = [issue(2, "CLOSED_WITHOUT_RESOLUTION", { status: "CLOSED", closeReason: "WONT_FIX" })];
  return {
    environment, deployment: deployment(), latestDeployment: deployment(), hasNewerDeployment: false, groups,
    counts: { VERIFIED_ON_DEPLOYMENT: 1, NEEDS_REVERIFICATION: 0, AWAITING_VERIFICATION: 0, UNRESOLVED: 1, CLOSED_WITHOUT_RESOLUTION: 1 },
    unscopedIssues: [issue(9, "UNRESOLVED", { environmentId: null, priority: "CRITICAL", blocking: true })],
    totalBlockingIssues: 2,
    blockingIssues: [{ id: "b-3", number: 3, environmentId: ENV_ID }, { id: "b-9", number: 9, environmentId: null }],
    calculatedAt: "2026-11-30T07:00:00.000Z",
    ...over,
  };
}

const snapshot = {
  version: 1, projectName: "Client Website", environmentName: "Staging",
  deployment: { label: "v1", url: "https://staging.example.com/", recordedAt: "2026-11-29T10:30:00.000Z" },
  message: null, issues: [{ number: 1, title: "Issue 1", state: "VERIFIED" }], hasBlockers: true,
  createdAt: "2026-11-30T07:00:00.000Z",
};
const checklist: ReadinessChecklist = {
  entries: [
    { item: { id: issue(10, "UNRESOLVED").id, title: "Second alphabetically", required: true, visibleToClient: true }, checked: false },
    { item: { id: issue(11, "UNRESOLVED").id, title: "Internal check", required: true, visibleToClient: false }, checked: false },
    { item: { id: issue(12, "UNRESOLVED").id, title: "First alphabetically", required: false, visibleToClient: true }, checked: true },
  ],
  total: 3, checked: 1, missingRequired: 2,
};
const checklistSnapshot = {
  ...snapshot, version: 2,
  checklist: [{ title: "Second alphabetically", done: false }, { title: "First alphabetically", done: true }],
};
const detail = (over = {}) => ({
  id: REQUEST_ID, projectId: "p-1", status: "OPEN", environment, deployment: deployment(),
  approverName: "Client Reviewer", approverEmail: "reviewer@example.com", expiresAt: "2026-12-07T07:00:00.000Z",
  createdAt: "2026-11-30T07:00:00.000Z", decision: null, message: null, blockersAcknowledged: true,
  blockerNote: "Investigating", hiddenIssueIds: [], snapshot, createdById: ACTOR, withdrawnAt: null, withdrawnById: null,
  supersededAt: null, supersededByRequestId: null, supersededById: null, linkRotations: [], ...over,
});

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

describe("readiness", () => {
  it("reads the five groups and asks for one deployment", async () => {
    const calls = stubFetch({ success: true, data: readiness() });
    const outcome = await getReadiness(ORG_ID, "website", ENV_ID, DEP_ID);
    expect(outcome.status).toBe("success");
    expect(calls[0].url).toContain(`${BASE}/environments/${ENV_ID}/readiness?deploymentId=${DEP_ID}`);
  });

  it("treats a missing group as unavailable, never as empty", async () => {
    const broken = readiness();
    delete (broken.groups as Record<string, unknown>).NEEDS_REVERIFICATION;
    stubFetch({ success: true, data: broken });
    expect((await getReadiness(ORG_ID, "website", ENV_ID, DEP_ID)).status).toBe("unavailable");
  });

  it.each([readiness(), readiness({ checklist, totalBlockers: 4 })])(
    "preserves issue readiness and reads checklist readiness when present",
    async (data) => {
      stubFetch({ success: true, data });
      expect(await getReadiness(ORG_ID, "website", ENV_ID, DEP_ID)).toMatchObject({ status: "success", data });
    },
  );

  it.each([
    { checklist: null, totalBlockers: 4 },
    { checklist: { ...checklist, entries: [{ item: checklist.entries[0].item, checked: "yes" }] }, totalBlockers: 4 },
    { checklist: { ...checklist, missingRequired: 1 }, totalBlockers: 3 },
    { checklist, totalBlockers: "4" },
    { checklist, totalBlockers: -1 },
    { checklist, totalBlockers: 2 },
    { checklist },
    { totalBlockers: 4 },
  ])("rejects malformed or incomplete checklist readiness %#", async (extra) => {
    stubFetch({ success: true, data: readiness(extra) });
    expect((await getReadiness(ORG_ID, "website", ENV_ID, DEP_ID)).status).toBe("unavailable");
  });

  it("lists only the environment's issues as in scope", () => {
    const data = readiness() as never;
    expect(scopedIssues(data).map((item: { number: number }) => item.number)).toEqual([1, 3, 2]);
  });
});

describe("client preview", () => {
  it("maps groups to client states in group order, drops hidden rows and keeps the blocker warning", () => {
    const data = readiness() as never;
    const hidden = new Set([issue(3, "UNRESOLVED").id]);
    const preview = previewSnapshot(data, "Client Website", "  Please review  ", hidden);
    expect(preview.issues).toEqual([
      { number: 1, title: "Issue 1", state: "VERIFIED" },
      { number: 2, title: "Issue 2", state: "CLOSED" },
    ]);
    // Hidden and unscoped blockers still raise the warning.
    expect(preview.hasBlockers).toBe(true);
    expect(preview.version).toBe(1);
    expect(preview.message).toBe("Please review");
  });

  it("uses the environment address without its query or fragment when the deployment has none", () => {
    const preview = previewSnapshot(readiness() as never, "Client Website", "", new Set());
    expect(preview.deployment.url).toBe("https://staging.example.com/");
    expect(preview.message).toBeNull();
  });

  it("previews only client-visible checklist entries in release order with their frozen completion state", async () => {
    stubFetch({ success: true, data: readiness({ totalBlockingIssues: 0, blockingIssues: [], checklist, totalBlockers: 2 }) });
    const outcome = await getReadiness(ORG_ID, "website", ENV_ID, DEP_ID);
    if (outcome.status !== "success") throw new Error("Expected checklist readiness");
    expect(previewSnapshot(outcome.data, "Client Website", "", new Set())).toMatchObject({
      version: 2, hasBlockers: true, checklist: checklistSnapshot.checklist,
    });
  });
});

describe("frozen snapshot validation", () => {
  it.each([snapshot, checklistSnapshot])("accepts version $version", (candidate) => {
    expect(isSnapshot(candidate)).toBe(true);
  });

  it.each([
    { ...snapshot, version: 3 },
    { ...snapshot, version: 2 },
    { ...checklistSnapshot, checklist: [{ title: "A", done: "yes" }] },
    { ...checklistSnapshot, checklist: [{ title: "A", done: true, visibleToClient: false }] },
  ])("rejects invalid versions and checklist shapes %#", (candidate) => {
    expect(isSnapshot(candidate)).toBe(false);
  });
});

describe("request form", () => {
  const target = { environmentId: ENV_ID, deploymentId: DEP_ID, blocking: 2, supersedeRequestId: null };
  const filled = { ...EMPTY_REQUEST_VALUES, approverName: "Client Reviewer", approverEmail: "reviewer@example.com" };

  it("needs the tick and an internal note when blockers are open", () => {
    expect(prepareRequest(filled, target, "m-1")).toEqual({
      errors: { acknowledged: expect.any(String), blockerNote: expect.any(String) },
    });
  });

  it("sends the acknowledgement, sorted hidden ids and the request it replaces", () => {
    const prepared = prepareRequest(
      { ...filled, acknowledged: true, blockerNote: "Investigating", hiddenIssueIds: new Set(["b", "a"]) },
      { ...target, supersedeRequestId: REQUEST_ID },
      "m-1",
    );
    expect(prepared).toMatchObject({
      input: { blockersAcknowledged: true, blockerNote: "Investigating", hiddenIssueIds: ["a", "b"], supersedeRequestId: REQUEST_ID, clientMutationId: "m-1" },
    });
  });

  it("drops the blocker fields when nothing blocks", () => {
    const prepared = prepareRequest({ ...filled, acknowledged: true, blockerNote: "stale" }, { ...target, blocking: 0 }, "m-1");
    expect(prepared).toMatchObject({ input: { blockersAcknowledged: false, blockerNote: null } });
  });

  it("sends the link-email choice, off unless ticked", () => {
    const target0 = { ...target, blocking: 0 };
    expect(prepareRequest(filled, target0, "m-1")).toMatchObject({ input: { emailLink: false } });
    expect(prepareRequest({ ...filled, emailLink: true }, target0, "m-1")).toMatchObject({ input: { emailLink: true } });
  });

  it("explains each link-email result", () => {
    expect(linkEmailNotice(null, "a@b.co")).toBeNull();
    expect(linkEmailNotice("SENT", "a@b.co")).toEqual({ ok: true, text: expect.stringContaining("a@b.co") });
    expect(linkEmailNotice("FAILED", "a@b.co")).toEqual({ ok: false, text: expect.stringContaining("Copy the link") });
    expect(linkEmailNotice("RATE_LIMITED", "a@b.co")).toEqual({ ok: false, text: expect.stringContaining("limit") });
  });

  it("checks the approver", () => {
    const prepared = prepareRequest({ ...EMPTY_REQUEST_VALUES, approverEmail: "nope" }, { ...target, blocking: 0 }, "m-1");
    expect(prepared).toEqual({ errors: { approverName: expect.any(String), approverEmail: expect.any(String) } });
  });
});

describe("team writes", () => {
  it.each([snapshot, checklistSnapshot])("reads version $version on create, detail, link replacement and withdrawal", async (candidate) => {
    const request = detail({ snapshot: candidate });
    const link = "https://app/approve#token=x";
    stubFetch({ success: true, data: { request, link } }, 201);
    const input = { environmentId: ENV_ID, deploymentId: DEP_ID, approverName: "Client", approverEmail: "client@example.com", clientMutationId: "m-1" };
    expect(await createApprovalRequest(ORG_ID, "website", input, ACTOR)).toMatchObject({ status: "success", data: { request } });

    const comparison = { changedIssues: [], newIssues: [], removedIssues: [], latestDeployment: deployment(), hasNewerDeployment: false };
    stubFetch({ success: true, data: { request, comparison } });
    expect(await getApprovalRequest(ORG_ID, "website", REQUEST_ID)).toMatchObject({ status: "success", data: { request, comparison } });

    stubFetch({ success: true, data: { request, link } });
    expect(await replaceApprovalLink(ORG_ID, "website", REQUEST_ID, ACTOR, { clientMutationId: "rotation-1" })).toMatchObject({ status: "success", data: { request } });

    const withdrawn = { ...request, status: "WITHDRAWN" };
    stubFetch({ success: true, data: { request: withdrawn } });
    expect(await withdrawApprovalRequest(ORG_ID, "website", REQUEST_ID, ACTOR)).toMatchObject({ status: "success", data: { request: withdrawn } });
  });

  it.each([
    [{}, "success"],
    [{ checklistChanged: false }, "success"],
    [{ checklistChanged: true }, "success"],
    [{ checklistChanged: "true" }, "unavailable"],
    [{ checklistChanged: null }, "unavailable"],
  ])("validates optional checklist comparison %j", async (extra, expectedStatus) => {
    const comparison = {
      changedIssues: [], newIssues: [], removedIssues: [], latestDeployment: deployment(), hasNewerDeployment: false, ...extra,
    };
    stubFetch({ success: true, data: { request: detail(), comparison } });
    const outcome = await getApprovalRequest(ORG_ID, "website", REQUEST_ID);
    expect(outcome.status).toBe(expectedStatus);
    if (outcome.status === "success") expect(outcome.data.comparison).toEqual(comparison);
  });

  it("reads one link per approver, and builds it from an older single-link answer", async () => {
    const approver = {
      id: "9f1c0f4e-2b6a-4a2f-9d1e-3c5b7a9e0d11", position: 0, name: "Client Reviewer", email: "reviewer@example.com",
      expiresAt: "2026-12-07T07:00:00.000Z", decision: null, decisionSource: null,
    };
    stubFetch({ success: true, data: { request: detail({ approvers: [approver] }), link: "https://app/approve#token=a" } }, 201);
    expect(await createApprovalRequest(ORG_ID, "website", {} as never, ACTOR)).toMatchObject({
      status: "success", data: { links: [{ approverId: approver.id, link: "https://app/approve#token=a", linkEmail: null }] },
    });

    const links = [{ approverId: approver.id, link: "https://app/approve#token=b", linkEmail: "SENT" }];
    stubFetch({ success: true, data: { request: detail({ approvers: [approver] }), link: null, linkEmail: null, links } }, 201);
    expect(await createApprovalRequest(ORG_ID, "website", {} as never, ACTOR)).toMatchObject({ status: "success", data: { links } });
  });

  it("binds create to the signed-in actor and tells a new link from a replay", async () => {
    const calls = stubFetch({ success: true, data: { request: detail(), link: "https://app/approve#token=x" } }, 201);
    const created = await createApprovalRequest(ORG_ID, "website", { clientMutationId: "m-1" } as never, ACTOR);
    expect(created).toMatchObject({ status: "success", created: true });
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(ACTOR);

    stubFetch({ success: true, data: { request: detail(), link: null } }, 200);
    expect(await createApprovalRequest(ORG_ID, "website", {} as never, ACTOR)).toMatchObject({
      status: "success", created: false, data: { link: null },
    });
  });

  it("keeps the conflict code for the replace and blocker flows", async () => {
    stubFetch({ success: false, code: "APPROVAL_ALREADY_OPEN", message: "An open approval request already exists" }, 409);
    expect(await createApprovalRequest(ORG_ID, "website", {} as never, ACTOR)).toMatchObject({
      status: "conflict", code: "APPROVAL_ALREADY_OPEN",
    });
  });

  it("posts withdrawal and sends a stable key to both replacement routes", async () => {
    const calls = stubFetch({ success: true, data: { request: detail({ status: "WITHDRAWN" }) } });
    expect((await withdrawApprovalRequest(ORG_ID, "website", REQUEST_ID, ACTOR)).status).toBe("success");
    expect(calls[0].url).toContain(`${BASE}/approval-requests/${REQUEST_ID}/withdraw`);
    expect(calls[0].init.body).toBe("{}");

    for (const approverId of [undefined, "approver-1"]) {
      const response = stubFetch({ success: true, data: { request: detail(), replayed: true, link: null } });
      const intent = { clientMutationId: "rotation-1", emailLink: false };
      expect(await replaceApprovalLink(ORG_ID, "website", REQUEST_ID, ACTOR, intent, approverId))
        .toMatchObject({ status: "success", data: { replayed: true, link: null } });
      const suffix = approverId ? `/approvers/${approverId}/link` : "/link";
      expect(response[0].url).toContain(`/approval-requests/${REQUEST_ID}${suffix}`);
      expect(JSON.parse(response[0].init.body as string)).toEqual(intent);
    }
  });

  const validApprover = {
    id: "f88bfd7e-ecc8-42f7-9282-f9bdd1b75086", position: 0, name: "Client", email: "client@example.com",
    expiresAt: "2026-12-15T12:00:00.000Z",
    decision: { decision: "APPROVED", createdAt: "2026-12-14T12:00:00.000Z" },
    decisionSource: "APPROVER_LINK",
  };

  it.each([
    ["legacy response", {}, "success"],
    ["no approvers", { approvers: [] }, "success"],
    ["populated approvers", { approvers: [validApprover] }, "success"],
    ["object instead of array", { approvers: {} }, "unavailable"],
    ["null instead of array", { approvers: null }, "unavailable"],
    ["null entry", { approvers: [null] }, "unavailable"],
    ["malformed entry", { approvers: [{ ...validApprover, position: "0" }] }, "unavailable"],
    ["empty entry", { approvers: [{}] }, "unavailable"],
    ...Object.keys(validApprover).map((field): [string, object, string] => [
      `missing ${field}`,
      { approvers: [Object.fromEntries(Object.entries(validApprover).filter(([key]) => key !== field))] },
      "unavailable",
    ]),
  ])("validates optional approvers in %s", async (_label, fields, status) => {
    const comparison = { changedIssues: [], newIssues: [], removedIssues: [], latestDeployment: deployment(), hasNewerDeployment: false };
    stubFetch({ success: true, data: { request: { ...detail(), ...fields }, comparison } });
    expect(await getApprovalRequest(ORG_ID, "website", REQUEST_ID)).toMatchObject({ status });
  });

  it("reads the detail with its comparison and rejects a snapshot that isn't the frozen shape", async () => {
    const comparison = { changedIssues: [], newIssues: [], removedIssues: [], latestDeployment: deployment(), hasNewerDeployment: false };
    stubFetch({ success: true, data: { request: detail(), comparison } });
    expect((await getApprovalRequest(ORG_ID, "website", REQUEST_ID)).status).toBe("success");

    stubFetch({ success: true, data: { request: detail({ snapshot: { ...snapshot, baseline: [] } }), comparison } });
    expect((await getApprovalRequest(ORG_ID, "website", REQUEST_ID)).status).toBe("unavailable");
  });

  it("asks for the link email and reads its result, treating an older answer as not requested", async () => {
    const calls = stubFetch({ success: true, data: { request: detail(), link: "https://app/approve#token=y", linkEmail: "SENT" } });
    expect(await replaceApprovalLink(ORG_ID, "website", REQUEST_ID, ACTOR, { clientMutationId: "rotation-2", emailLink: true })).toMatchObject({
      status: "success", data: { linkEmail: "SENT" },
    });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ clientMutationId: "rotation-2", emailLink: true });

    stubFetch({ success: true, data: { request: detail(), link: "https://app/approve#token=z" } }, 201);
    expect(await createApprovalRequest(ORG_ID, "website", {} as never, ACTOR)).toMatchObject({
      status: "success", data: { linkEmail: null },
    });

    stubFetch({ success: true, data: { request: detail(), link: "https://app/approve#token=z", linkEmail: "QUEUED" } }, 201);
    expect((await createApprovalRequest(ORG_ID, "website", {} as never, ACTOR)).status).toBe("unavailable");
  });

  it("reads the workspace count", async () => {
    const calls = stubFetch({ success: true, data: { awaitingApprovalCount: 2 } });
    expect(await getApprovalCount(ORG_ID)).toMatchObject({ status: "success", data: { awaitingApprovalCount: 2 } });
    expect(calls[0].url).toContain(`/api/v1/organizations/${ORG_ID}/approval-count`);
  });
});

it("treats a link as expired from its expiry time on", () => {
  expect(isExpired("2026-12-07T07:00:00.000Z", Date.parse("2026-12-07T07:00:00.000Z"))).toBe(true);
  expect(isExpired("2026-12-07T07:00:00.000Z", Date.parse("2026-12-07T06:59:59.000Z"))).toBe(false);
});
