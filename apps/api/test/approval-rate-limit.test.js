import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.stubEnv("AUTH_RATE_LIMIT", "true");
vi.stubEnv("TRUST_PROXY", "0");

const { approvalSite, publicApproval, tokenFrom } = await import("./approval-fixtures.js");
const { prisma } = await import("../src/lib/prisma.js");
const { resetDatabase } = await import("./reset-database.js");

beforeAll(resetDatabase);
afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.$disconnect();
});

it("limits both public routes by capability and by trusted client IP", async () => {
  const site = await approvalSite();
  const creation = await site.owner.mutate("post", site.approvals, site.createInput()).expect(201);
  const token = tokenFrom(creation);
  for (const { method, knownLimit, ipLimit, knownStatus } of [
    { method: "get", knownLimit: 45, ipLimit: 90, knownStatus: 200 },
    { method: "post", knownLimit: 15, ipLimit: 30, knownStatus: 400 },
  ]) {
    for (let i = 0; i < knownLimit; i += 1) {
      await publicApproval(method, token).expect(knownStatus);
    }
    const tokenLimit = await publicApproval(method, token).expect(429);
    expect(tokenLimit.body.code).toBe("TOO_MANY_REQUESTS");
    for (let i = knownLimit + 1; i < ipLimit; i += 1) {
      await publicApproval(method, `pf_ap_${randomBytes(32).toString("base64url")}`).expect(401);
    }
    const ipLimited = await publicApproval(method, "malformed")
      .set("X-Forwarded-For", "203.0.113.77").expect(429);
    expect(ipLimited.body.code).toBe("TOO_MANY_REQUESTS");
    expect(ipLimited.headers["cache-control"]).toBe("no-store");
  }
  expect(await prisma.approvalDecision.count()).toBe(0);
});
