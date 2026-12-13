const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const hardLimits = Object.freeze({ attempts: 76, tokens: 150_000, rpm: 30, rpd: 1000, tpm: 8000, tpd: 200_000 });

export function boundedLimits(configured = {}) {
  return Object.fromEntries(Object.entries(hardLimits).map(([key, limit]) => {
    const value = configured[key];
    if (value === undefined) return [key, limit];
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid evaluation limit");
    return [key, Math.min(value, limit)];
  }));
}

export function accountedTokens(row) {
  return row.result?.usage.inputTokens != null && row.result?.usage.outputTokens != null
    ? row.result.usage.inputTokens + row.result.usage.outputTokens : row.reserved;
}

function tokenTime(row) {
  if (!row.result) return row.startedAt + 120_000;
  if (row.result.usage.inputTokens == null || row.result.usage.outputTokens == null) {
    return Math.max(row.result.finishedAt, row.startedAt + 120_000);
  }
  return row.result.finishedAt;
}

export function canReserve({ rows, providerRows = rows, reserved, now, limits, remaining, invocationStart }) {
  const tokens = rows.reduce((sum, row) => sum + accountedTokens(row), 0);
  if (rows.length >= limits.attempts || tokens + reserved > limits.tokens) return { stop: "EVALUATION_CAP" };
  if (limits.rpm < 1 || reserved > limits.tpm) return { stop: "RESERVATION_TOO_LARGE" };
  const recentRequests = window => providerRows.filter(row => row.startedAt > now - window);
  const recentTokens = window => providerRows.filter(row => tokenTime(row) > now - window);
  const used = list => list.reduce((sum, row) => sum + accountedTokens(row), 0);
  if (recentRequests(DAY).length >= limits.rpd || used(recentTokens(DAY)) + reserved > limits.tpd) {
    return { stop: "DAILY_APPLICATION_CAP" };
  }
  const newRows = rows.slice(invocationStart);
  if (newRows.length >= remaining.requests || used(newRows) + reserved > remaining.tokens) {
    return { stop: "DAILY_ACCOUNT_CAP" };
  }

  let waitUntil = 0;
  const requestsInMinute = recentRequests(MINUTE);
  const tokensInMinute = recentTokens(MINUTE);
  if (requestsInMinute.length >= limits.rpm) waitUntil = requestsInMinute[0].startedAt + MINUTE;
  if (used(tokensInMinute) + reserved > limits.tpm) {
    waitUntil = Math.max(waitUntil, Math.min(...tokensInMinute.map(tokenTime)) + MINUTE);
  }
  for (const row of providerRows) {
    if (row.result?.retryAt > now) waitUntil = Math.max(waitUntil, row.result.retryAt);
  }
  const last = providerRows.at(-1)?.result?.rate;
  if (last?.requests === 0 && (last.requestsResetAt === null || last.requestsResetAt > now)) {
    return { stop: "PROVIDER_DAILY_CAP" };
  }
  if (last?.tokens != null && reserved > last.tokens) {
    if (last.tokensResetAt === null) return { stop: "PROVIDER_MINUTE_CAP_UNKNOWN_RESET" };
    if (last.tokensResetAt > now) waitUntil = Math.max(waitUntil, last.tokensResetAt);
  }
  return waitUntil > now ? { waitUntil } : {};
}

function readLimit(headers, name) {
  const value = headers.get(name);
  return value && /^\d{1,9}$/.test(value) ? Number(value) : null;
}

function resetAt(value, now) {
  if (!value || !/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(value)) return null;
  const units = { ms: 1, s: 1000, m: MINUTE, h: 60 * MINUTE, d: DAY };
  const delay = [...value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)]
    .reduce((sum, [, amount, unit]) => sum + Number(amount) * units[unit], 0);
  return Number.isFinite(delay) && delay <= 2 * DAY ? now + Math.ceil(delay) : null;
}

export function readRateHeaders(headers, now) {
  return {
    requests: readLimit(headers, "x-ratelimit-remaining-requests"),
    tokens: readLimit(headers, "x-ratelimit-remaining-tokens"),
    requestsResetAt: resetAt(headers.get("x-ratelimit-reset-requests"), now),
    tokensResetAt: resetAt(headers.get("x-ratelimit-reset-tokens"), now),
  };
}
