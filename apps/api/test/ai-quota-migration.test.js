import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const migration = "20261224000000_ai_quota_retention";
const sql = (directory, file = "migration.sql") => readFile(new URL(directory + "/" + file, migrations), "utf8");

it("replays guarded up/down migrations without changing data or recreating constraints", async () => {
  assertTestDatabase(process.env.TEST_DATABASE_URL);
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = "quota_upgrade_" + randomUUID().replaceAll("-", "");
  await client.connect();
  try {
    expect((await client.query("SHOW timezone")).rows[0].TimeZone).toBe("UTC");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET search_path TO "' + schema + '", public');
    const directories = (await readdir(migrations, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name < migration).map(entry => entry.name).sort();
    for (const directory of directories) await client.query(await sql(directory));
    const [org, project, issue, suggestion] = Array.from({ length: 4 }, () => randomUUID());
    await client.query(`INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, 'Agency', 'agency', now())`, [org]);
    await client.query(`INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, 'Website', 'website', now())`, [project, org]);
    await client.query(`INSERT INTO "Issue" (id, "projectId", number, title, "updatedAt") VALUES ($1, $2, 1, 'Report', now())`, [issue, project]);
    await client.query(`
      INSERT INTO "AiSuggestion" (id, "organizationId", "projectId", "issueId", kind, provider, "clientMutationId", input, "inputHash")
      VALUES ($1, $2, $3, $4, 'WRITE_UP', 'anthropic', 'historical', '{}', $5)
    `, [suggestion, org, project, issue, "a".repeat(64)]);
    const rows = async () => (await client.query('SELECT * FROM "AiSuggestion" ORDER BY id')).rows;
    const constraints = async () => (await client.query(`
      SELECT oid, conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = '"AiSuggestion"'::regclass ORDER BY conname
    `)).rows;
    const columns = async () => (await client.query(`
      SELECT attname, attnotnull FROM pg_attribute
      WHERE attrelid = '"AiSuggestion"'::regclass AND attname IN ('issueId', 'projectId') ORDER BY attname
    `)).rows;
    const before = await rows();
    const originalColumns = await columns();
    const originalDefinitions = (await constraints()).map(({ oid, ...rest }) => rest);
    const up = await sql(migration);
    const down = await sql(migration, "down.sql");
    await client.query(up);
    expect(await columns()).toEqual(originalColumns.map(row => ({ ...row, attnotnull: false })));
    const upgradedConstraints = await constraints();
    await client.query(up);
    expect(await constraints()).toEqual(upgradedConstraints);
    expect(await rows()).toEqual(before);
    await client.query(down);
    expect(await columns()).toEqual(originalColumns);
    expect((await constraints()).map(({ oid, ...rest }) => rest)).toEqual(originalDefinitions);
    const revertedConstraints = await constraints();
    await client.query(down);
    expect(await constraints()).toEqual(revertedConstraints);
    expect(await rows()).toEqual(before);
    await client.query(up);
    await client.query('DELETE FROM "Issue" WHERE id = $1', [issue]);
    expect(await rows()).toEqual(before.map(row => ({ ...row, issueId: null })));
    await expect(client.query(down)).rejects.toThrow("Cannot revert AI quota retention");
    await client.query('DELETE FROM "Project" WHERE id = $1', [project]);
    expect(await rows()).toEqual(before.map(row => ({ ...row, issueId: null, projectId: null })));
    const orphanConstraints = await constraints();
    await client.query(up);
    await expect(client.query(down)).rejects.toThrow("Cannot revert AI quota retention");
    expect(await constraints()).toEqual(orphanConstraints);
    expect(await columns()).toEqual(originalColumns.map(row => ({ ...row, attnotnull: false })));
    expect(await rows()).toHaveLength(1);
  } finally {
    await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await client.end();
  }
}, 30_000);
