import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.stubEnv("AUTH_RATE_LIMIT", "true");
vi.stubEnv("TRUST_PROXY", "0");

const { approvalSite, publicApproval } = await import("./approval-fixtures.js");
const { prisma } = await import("../src/lib/prisma.js");
const { resetDatabase } = await import("./reset-database.js");

beforeAll(resetDatabase);
afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.$disconnect();
});

it("limits both public routes by capability and by trusted client IP", async () => {
  const site = await approvalSite();
  const { approverName: _name, approverEmail: _email, ...input } = site.createInput();
  const { body: { data: { request, links } } } = await site.owner.mutate("post", site.approvals, {
    ...input, approvers: [{ name: "First", email: "first@example.com" }, { name: "Second", email: "second@example.com" }],
  }).expect(201);
  const tokenFromLink = (link) => new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  let token = tokenFromLink(links[0].link);
  const second = tokenFromLink(links[1].link);
  const rotate = () => site.owner.mutate("post", `${site.approvals}/${request.id}/approvers/${links[0].approverId}/link`).expect(200);
  for (const { method, knownLimit, ipLimit, knownStatus } of [
    { method: "get", knownLimit: 45, ipLimit: 90, knownStatus: 200 },
    { method: "post", knownLimit: 15, ipLimit: 30, knownStatus: 400 },
  ]) {
    for (let i = 0; i < knownLimit; i += 1) {
      await publicApproval(method, token).expect(knownStatus);
    }
    const tokenLimit = await publicApproval(method, token).expect(429);
    expect(tokenLimit.body.code).toBe("TOO_MANY_REQUESTS");
    const oldToken = token;
    token = tokenFromLink((await rotate()).body.data.link);
    await publicApproval(method, oldToken).expect(401);
    const rotatedLimit = await publicApproval(method, token).expect(429);
    expect(rotatedLimit.body.code).toBe("TOO_MANY_REQUESTS");
    await publicApproval(method, second).expect(knownStatus);
    for (let i = knownLimit + 4; i < ipLimit; i += 1) {
      await publicApproval(method, `pf_ap_${randomBytes(32).toString("base64url")}`).expect(401);
    }
    const ipLimited = await publicApproval(method, "malformed")
      .set("X-Forwarded-For", "203.0.113.77").expect(429);
    expect(ipLimited.body.code).toBe("TOO_MANY_REQUESTS");
    expect(ipLimited.headers["cache-control"]).toBe("no-store");
  }
  expect(await prisma.approvalDecision.count()).toBe(0);
});
