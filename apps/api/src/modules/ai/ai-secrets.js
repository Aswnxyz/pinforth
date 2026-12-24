import { createHmac, randomBytes } from "node:crypto";

const redacted = "[redacted]";
const secretPatterns = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/gi,
  /\b(?:pf_[a-z]+_|sk-ant-|gsk_|sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[\w-]{8,}\b/gi,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gi,
  /\bBearer\s+([a-z0-9._~+/-]{8,}=*)/gi,
  /\b(?:otp|passcode|(?:verification|one[ -]time|recovery) code)\s+(?:is|was)\s+(\d{4,8})\b/gi,
  /\b(?:card[ _-]?(?:number|digits))\s*[:=]\s*([\d -]{13,24})\b/gi,
  /\b(?:api[ _-]?(?:key|secret)|password|passphrase|passcode|otp|(?:verification|recovery|one[ -]time) code|(?:access|refresh|auth|reset)[ _-]?token|session(?:[ _-]?(?:cookie|token|id))?|cvv2?|cvc2?|token|secret|storage[ _-]?key)\s*[:=]\s*("([^"\r\n]*)"|'([^'\r\n]*)'|([^\s<>,;]+))/gi,
  /\b(?:set-cookie|cookie|authorization)\s*:\s*([^\r\n]+)/gi,
];

const comparable = value => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const enumFields = new Set(["type", "confidence", "verdict"]);
const textFields = value => typeof value === "string" ? [value]
  : value && typeof value === "object"
    ? Object.entries(value).filter(([key]) => !enumFields.has(key)).flatMap(([, item]) => textFields(item)) : [];

export function redactAiSecrets(value, values) {
  if (!value.isWellFormed() || value.includes("\0")) throw new Error("AI text cannot be safely processed");
  let text = value.normalize("NFKC").replace(/\p{Cf}/gu, "");
  for (const pattern of secretPatterns) {
    text = text.replace(pattern, (match, ...args) => {
      const [capture, doubleQuoted, singleQuoted, unquoted] = args.slice(0, -2);
      const secret = doubleQuoted ?? singleQuoted ?? unquoted ?? capture ?? match;
      if (secret && secret !== redacted) values?.add(secret);
      return redacted;
    });
  }
  return text;
}

export function hasAiSecretPattern(value) {
  return textFields(value).some(text => {
    const candidate = text.replaceAll(redacted, "");
    const normalized = candidate.normalize("NFKC").replace(/\p{Cf}/gu, "");
    return secretPatterns.some(pattern => !normalized.matchAll(pattern).next().done);
  });
}

export function createAiEchoCheck(values) {
  if (!values.size) return () => false;
  const key = randomBytes(32);
  const fingerprint = fragment => createHmac("sha256", key).update(fragment).digest("base64");
  const byLength = new Map();
  for (const secret of values) {
    const value = comparable(secret);
    if (value.length < 3) throw new Error("AI input contains an ambiguous sensitive value");
    const width = Math.min(/^\d+$/.test(value) ? 4 : 8, value.length);
    if (!byLength.has(width)) byLength.set(width, new Set());
    for (let index = 0; index <= value.length - width; index++) {
      byLength.get(width).add(fingerprint(value.slice(index, index + width)));
    }
  }
  return output => {
    const text = comparable(textFields(output).join(""));
    for (const [width, expected] of byLength) {
      for (let index = 0; index <= text.length - width; index++) {
        if (expected.has(fingerprint(text.slice(index, index + width)))) return true;
      }
    }
    return false;
  };
}
