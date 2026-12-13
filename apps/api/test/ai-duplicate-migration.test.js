import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const duplicateMigration = "20261210010000_ai_duplicate_detection";
const sql = (directory) => readFile(new URL(`${directory}/migration.sql`, migrations), "utf8");

it("upgrades existing issues and historical closures without rewriting records", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assertTestDatabase(connectionString);
  const client = new pg.Client({ connectionString });
  const schema = `duplicate_upgrade_${randomUUID().replaceAll("-", "")}`;
  await client.connect();

  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}", public`);
    const directories = (await readdir(migrations, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name < duplicateMigration)
      .map(entry => entry.name).sort();
    for (const directory of directories) await client.query(await sql(directory));

    const [orgId, projectId, issueId, targetId, activityId] = Array.from({ length: 5 }, () => randomUUID());
    const timestamp = new Date("2026-12-02T00:00:00.000Z");
    await client.query(
      'INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, $3)',
      [orgId, "agency", timestamp],
    );
    await client.query(
      'INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, $3, $3, $4)',
      [projectId, orgId, "website", timestamp],
    );
    await client.query(`
      INSERT INTO "Issue" (id, "projectId", number, title, status, "closeReason", "closedAt", "updatedAt") VALUES
        ($1, $3, 1, 'Client report', 'CLOSED', 'DUPLICATE', $4, $4),
        ($2, $3, 2, 'Similar client report', 'NEW', NULL, NULL, $4)
    `, [issueId, targetId, projectId, timestamp]);
    await client.query(`
      INSERT INTO "IssueActivity" (id, "issueId", type, "newValue")
      VALUES ($1, $2, 'ISSUE_CLOSED', '{"closeReason":"DUPLICATE"}')
    `, [activityId, issueId]);
    const before = await client.query('SELECT * FROM "Issue" ORDER BY number');
    const history = await client.query('SELECT * FROM "IssueActivity"');
    await client.query(await sql(duplicateMigration));
    expect((await client.query('SELECT * FROM "Issue" ORDER BY number')).rows)
      .toEqual(before.rows.map(row => ({ ...row, duplicateOfId: null })));
    await client.query('UPDATE "Issue" SET "duplicateOfId" = $1 WHERE id = $2', [targetId, issueId]);
    await client.query('DELETE FROM "Issue" WHERE id = $1', [targetId]);
    expect((await client.query('SELECT "duplicateOfId" FROM "Issue" WHERE id = $1', [issueId])).rows)
      .toEqual([{ duplicateOfId: null }]);
    expect((await client.query('SELECT * FROM "IssueActivity"')).rows).toEqual(history.rows);
    expect((await client.query(`
      SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'Issue_title_idx'
    `, [schema])).rows[0].indexdef).toContain("USING gin (title gin_trgm_ops)");

    await client.query(`
      INSERT INTO "AiSuggestion" (id,"organizationId","projectId","issueId",kind,status,provider,
        "clientMutationId",model,input,"inputHash",output,"appliedFields")
      VALUES ($1,$2,$3,$4,'WRITE_UP','APPLIED','groq','legacy','old-reported-model','{}',$5,
        '{"title":"Historical result"}',ARRAY['title'])
    `, [randomUUID(), orgId, projectId, issueId, "a".repeat(64)]);
    const beforePolicy = (await client.query('SELECT * FROM "AiSuggestion"')).rows;
    await client.query(await sql("20261212120000_ai_suggestion_safety_policy"));
    expect((await client.query('SELECT * FROM "AiSuggestion"')).rows)
      .toEqual(beforePolicy.map(row => ({ ...row, safetyPolicyVersion: null })));
  } finally {
    try {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await client.end();
    }
  }
}, 30_000);
