import { createHash } from "node:crypto";
import { cleanupExpiredApiRateLimits, consumeApiAllowance } from "../../lib/api-rate-limit.js";
import { prisma } from "../../lib/prisma.js";

export const ipRateKey = ip => `ip:${createHash("sha256").update(ip).digest("hex")}`;
const requestWindow = 15 * 60;

export async function limitAgentIp(ip) {
  await cleanupExpiredApiRateLimits();
  await consumeApiAllowance(prisma, ipRateKey(ip), 600, requestWindow);
}

export const limitAgentToken = tokenId => consumeApiAllowance(prisma, `token:${tokenId}`, 300, requestWindow);
export const limitAgentNote = (tx, tokenId) => consumeApiAllowance(tx, `note:${tokenId}`, 30, 60 * 60);
