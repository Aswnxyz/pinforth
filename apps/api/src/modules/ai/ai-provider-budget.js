import { env } from "../../config/env.js";
import { AppError } from "../../lib/errors.js";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
export const groqProviderLimits = {
  rpm: env.GROQ_RPM, rpd: env.GROQ_RPD, tpm: env.GROQ_TPM, tpd: env.GROQ_TPD,
};

export function aiUnavailable(reason, retryAt) {
  return new AppError(503, "AI_UNAVAILABLE", "AI is currently unavailable", {
    reason, ...(retryAt ? { retryAt: retryAt.toISOString() } : {}),
  });
}

async function lockProvider(tx, provider) {
  const key = `pinforth-ai-provider-${provider}`;
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function reserveProviderBudget(tx, { provider, tokens, limits, clock, holdMs, id }) {
  // Checked before the cooldown, so a request that can never fit isn't told to wait first.
  if (tokens > limits.tpm) throw aiUnavailable("TOO_LARGE");
  await lockProvider(tx, provider);
  const now = await clock(tx);
  const minute = new Date(now.getTime() - minuteMs);
  const day = new Date(now.getTime() - dayMs);
  const cooldown = await tx.aiProviderCooldown.findUnique({ where: { provider } });
  if (cooldown?.retryAt > now) throw aiUnavailable("RATE_LIMITED", cooldown.retryAt);

  const [usage] = await tx.$queryRaw`
    SELECT COUNT(*) FILTER (WHERE "requestedAt" > ${minute}) AS rpm,
           COUNT(*) FILTER (WHERE "requestedAt" > ${day}) AS rpd,
           COALESCE(SUM(tokens) FILTER (WHERE "tokensAt" > ${minute}), 0)::bigint AS tpm,
           COALESCE(SUM(tokens) FILTER (WHERE "tokensAt" > ${day}), 0)::bigint AS tpd
    FROM "AiProviderUsage"
    WHERE provider = ${provider}::"AiProvider" AND ("requestedAt" > ${day} OR "tokensAt" > ${day})
  `;
  if (usage.rpm >= limits.rpm || usage.rpd >= limits.rpd ||
      usage.tpm + tokens > limits.tpm || usage.tpd + tokens > limits.tpd) {
    throw aiUnavailable("RATE_LIMITED");
  }

  await tx.aiProviderUsage.deleteMany({ where: { provider, requestedAt: { lte: day }, tokensAt: { lte: day } } });
  await tx.aiProviderUsage.create({
    data: { id, provider, requestedAt: now, tokensAt: new Date(now.getTime() + holdMs), tokens },
  });
}

export async function settleProviderBudget(tx, { id, result, clock }) {
  const { provider, failure, usage, retryAfterMs } = result;
  await lockProvider(tx, provider);
  const now = await clock(tx);
  const measured = usage.inputTokens !== null && usage.outputTokens !== null;
  const updated = await tx.aiProviderUsage.updateMany({
    where: { id, provider, settledAt: null },
    data: {
      settledAt: now,
      ...(measured ? { tokens: BigInt(usage.inputTokens + usage.outputTokens), tokensAt: now } : {}),
    },
  });
  if (updated.count === 0 || failure !== "RATE_LIMITED") return null;
  const retryAt = new Date(now.getTime() + (retryAfterMs ?? minuteMs));
  const cooldown = await tx.aiProviderCooldown.findUnique({ where: { provider } });
  if (cooldown?.retryAt >= retryAt) return cooldown.retryAt;
  await tx.aiProviderCooldown.upsert({ where: { provider }, create: { provider, retryAt }, update: { retryAt } });
  return retryAt;
}
