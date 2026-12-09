import { randomBytes } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { hashToken } from "../src/modules/auth/tokens.js";

export async function widgetRound(site, createdById = site.owner.id) {
  return prisma.reviewRound.create({
    data: { projectId: site.project.id, environmentId: site.environment.id, name: "Checkout review", createdById },
  });
}

export async function widgetGuest(site, round, name = "Alice Client") {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const link = await prisma.guestAccessLink.create({
    data: {
      reviewRoundId: round.id, reviewerName: name, reviewerEmail: "reviewer@example.com",
      tokenHash: hashToken(randomBytes(24)), expiresAt,
    },
  });
  const token = `pf_ws_${randomBytes(24).toString("base64url")}`;
  const session = await prisma.guestSession.create({
    data: { tokenHash: hashToken(token), guestLinkId: link.id, expiresAt },
  });
  const origin = new URL(site.environment.url).origin;
  return {
    link, session, origin,
    as(method, path, requestOrigin = origin) {
      return request(app)[method](`/api/v1/widget${path}`)
        .set("Authorization", `Bearer ${token}`).set("Origin", requestOrigin);
    },
    issue(number, fields = {}) {
      return site.issue(number, {
        source: "WIDGET", reviewRoundId: round.id, guestLinkId: link.id,
        pageUrl: `${origin}/checkout`, guestName: link.reviewerName, guestEmail: link.reviewerEmail, ...fields,
      });
    },
    feedback(fields = {}) {
      return this.as("post", "/issues").send({
        title: "Checkout feedback", pageUrl: `${origin}/checkout`,
        context: { viewport: { width: 800, height: 600 } }, ...fields,
      });
    },
    reply(number, body = "More context", clientMutationId = "reply-1") {
      return this.as("post", `/reports/${number}/comments`).send({ body, clientMutationId });
    },
  };
}
