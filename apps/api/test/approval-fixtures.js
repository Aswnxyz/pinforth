import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { createSession } from "../src/modules/auth/session.service.js";
import { WEB_ORIGIN } from "./helpers.js";

export async function approvalActor(email, { organizationId, role = "OWNER", verified = true } = {}) {
  const user = await prisma.user.create({
    data: {
      email, name: email.split("@")[0], emailVerifiedAt: verified ? new Date() : null,
      ...(organizationId ? { memberships: { create: { organizationId, role } } } : {}),
    },
  });
  const { accessToken } = await createSession(user.id, {});
  return {
    id: user.id,
    as(method, path) {
      return request(app)[method](`/api/v1${path}`)
        .set("Origin", WEB_ORIGIN)
        .set("Cookie", `pf_access=${accessToken}`);
    },
    mutate(method, path, body) {
      const call = this.as(method, path).set("X-Pinforth-Expected-Actor", user.id);
      return body === undefined ? call : call.send(body);
    },
  };
}

export async function approvalSite(slug = "agency") {
  const org = await prisma.organization.create({ data: { name: slug, slug } });
  const owner = await approvalActor(`owner@${slug}.example`, { organizationId: org.id });
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: "website", name: "Client Website" },
  });
  const environment = await prisma.environment.create({
    data: { projectId: project.id, name: "Staging", slug: "staging", url: "https://staging.example.com" },
  });
  const deployment = await prisma.deployment.create({
    data: { environmentId: environment.id, label: "v1", createdAt: new Date("2026-11-29T10:30:00.000Z") },
  });
  const path = `/organizations/${org.id}/projects/${project.slug}`;
  return {
    org, owner, project, environment, deployment, path,
    approvals: `${path}/approval-requests`,
    count: `/organizations/${org.id}/approval-count`,
    readiness: `${path}/environments/${environment.id}/readiness`,
    issue(number, fields = {}) {
      return prisma.issue.create({
        data: { projectId: project.id, environmentId: environment.id, title: `Issue ${number}`, number, ...fields },
      });
    },
    createInput(fields = {}) {
      return {
        environmentId: environment.id,
        deploymentId: deployment.id,
        approverName: "Client Reviewer",
        approverEmail: "reviewer@example.com",
        clientMutationId: randomUUID(),
        ...fields,
      };
    },
  };
}

export const tokenFrom = (response) => new URLSearchParams(new URL(response.body.data.link).hash.slice(1)).get("token");

export function publicApproval(method, token, body) {
  const route = method === "get" ? "/api/v1/approvals/current" : "/api/v1/approvals/current/decision";
  const call = request(app)[method](route).set("Origin", WEB_ORIGIN);
  if (token !== undefined) call.set("Authorization", `Bearer ${token}`);
  return body === undefined ? call : call.send(body);
}

export const decisionInput = (fields = {}) => ({
  decision: "APPROVED",
  confirmedName: "Client Reviewer",
  confirmedEmail: "reviewer@example.com",
  clientMutationId: randomUUID(),
  ...fields,
});
