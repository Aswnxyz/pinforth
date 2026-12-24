// Synthetic examples covering every pattern in ai-secrets.js.
export const secretFixtures = [
  "-----BEGIN PRIVATE KEY-----\nfixtureprivatekey\n-----END PRIVATE KEY-----",
  ...["pf_mcp_", "sk-ant-", "gsk_", "sk-", "sk-proj-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "AIza"].map(prefix => `${prefix}AbCdEf1234567890`),
  "eyJfixtureHeader.fixtureBody.fixtureSignature", "AKIA1234567890ABCDEF", "ASIA1234567890ABCDEF",
  "Bearer AbCdEf1234567890", "otp is 842716", "card number=4111 1111 1111 1111",
  "password=FixtureCredential74", "password=\"Fixture Credential74\"", "password='Fixture Credential74'",
  "Cookie: custom=FixtureCredential74", "Set-Cookie: custom=FixtureCredential74", "Authorization: Basic FixtureCredential74",
];
