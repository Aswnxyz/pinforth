import { randomBytes } from "node:crypto";
import { REVIEWER_HANDOFF_PREFIX, REVIEWER_LINK_PREFIX } from "@pinforth/shared";
import { env } from "../../config/env.js";
import { AppError, badRequest, notFound, unauthorized } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { hashToken } from "../auth/tokens.js";

/**
 * How an invited client gets onto a website (client-experience-v1 §3.3).
 *
 * A client reuses the guest review machinery through a hidden guest link per
 * review round (`GuestAccessLink.reviewerId`). Its token is random and never
 * shown, so the link can only be reached through a reviewer handoff; the
 * session, origin, upload and idempotency checks stay the tested guest ones.
 */

const HANDOFF_TTL_MS = 10 * 60 * 1000;
// Hidden links never expire on their own: removal revokes them.
const HIDDEN_LINK_EXPIRES_AT = new Date("9999-12-31T00:00:00.000Z");

const randomToken = (prefix) => `${prefix}${randomBytes(24).toString("base64url")}`;

export const inviteUrlFor = (token) => `${env.APP_URL}/review#invite=${token}`;

/** Replaces the reviewer's invite link; devices already signed in are unaffected. */
export async function issueInviteLink(tx, reviewerId) {
  await tx.reviewerLink.updateMany({
    where: { reviewerId, purpose: "INVITE", revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const token = randomToken(REVIEWER_LINK_PREFIX);
  await tx.reviewerLink.create({ data: { reviewerId, purpose: "INVITE", tokenHash: hashToken(token) } });
  return token;
}

const invalidLink = () => unauthorized("This invite link no longer works");

/** The reviewer behind a usable link, or a 401 that says nothing more. */
export async function reviewerForLink(token, db = prisma) {
  const link = await db.reviewerLink.findUnique({
    where: { tokenHash: hashToken(token) },
    select: {
      revokedAt: true, expiresAt: true,
      reviewer: {
        select: {
          id: true, projectId: true, name: true, email: true, removedAt: true,
          project: { select: { id: true, name: true } },
        },
      },
    },
  });
  const now = new Date();
  if (!link || link.revokedAt || (link.expiresAt && link.expiresAt <= now) || link.reviewer.removedAt) throw invalidLink();
  return link.reviewer;
}

export function newestActiveRound(environmentId, db = prisma) {
  return db.reviewRound.findFirst({
    where: { environmentId, status: "ACTIVE" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, environmentId: true },
  });
}

/** Websites open for review: environments with an active round, by name. */
export async function openEnvironments(projectId, db = prisma) {
  const rounds = await db.reviewRound.findMany({
    where: { projectId, status: "ACTIVE" },
    select: { environment: { select: { id: true, name: true, url: true } } },
  });
  const byId = new Map(rounds.map(({ environment }) => [environment.id, environment]));
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The client's hidden link for a round, created or reopened as needed. */
export function hiddenLinkFor(reviewer, roundId, db = prisma) {
  return db.guestAccessLink.upsert({
    where: { reviewRoundId_reviewerId: { reviewRoundId: roundId, reviewerId: reviewer.id } },
    create: {
      reviewRoundId: roundId,
      reviewerId: reviewer.id,
      tokenHash: hashToken(randomToken("pf_hidden_")),
      reviewerName: reviewer.name,
      reviewerEmail: reviewer.email,
      expiresAt: HIDDEN_LINK_EXPIRES_AT,
    },
    update: { revokedAt: null, reviewerName: reviewer.name, reviewerEmail: reviewer.email },
    select: { id: true },
  });
}

export async function openReviewerInvite(token) {
  const reviewer = await reviewerForLink(token);
  return {
    reviewer: { name: reviewer.name },
    project: { name: reviewer.project.name },
    environments: await openEnvironments(reviewer.projectId),
    target: null,
  };
}

/** A one-time code for the website, like a guest handoff but tied to the client. */
export async function reviewerHandoff(token, environmentId, path) {
  return prisma.$transaction(async (tx) => {
    const reviewer = await reviewerForLink(token, tx);
    const environment = await tx.environment.findFirst({
      where: { id: environmentId, projectId: reviewer.projectId },
      select: { id: true, url: true },
    });
    if (!environment) throw notFound("Website not found");
    const round = await newestActiveRound(environment.id, tx);
    if (!round) throw new AppError(409, "REVIEW_PAUSED", "Reviews are paused on this website");

    const base = new URL(environment.url);
    const target = path ? new URL(path, base) : base;
    if (target.origin !== base.origin) throw badRequest("The path must stay on the website");

    const link = await hiddenLinkFor(reviewer, round.id, tx);
    const code = randomToken(REVIEWER_HANDOFF_PREFIX);
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_MS);
    await tx.guestHandoffCode.create({ data: { guestLinkId: link.id, codeHash: hashToken(code), expiresAt } });
    target.hash = `pf_handoff=${code}`;
    return { siteUrl: target.toString(), expiresAt: expiresAt.toISOString() };
  }, { isolationLevel: "ReadCommitted" });
}
