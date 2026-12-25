import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const migration = "20261225000000_client_reviewers";
const sql = (directory) => readFile(new URL(directory + "/migration.sql", migrations), "utf8");

it("applies the client reviewer migration to existing data and replays it as a no-op", async () => {
  assertTestDatabase(process.env.TEST_DATABASE_URL);
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = "client_reviewers_" + randomUUID().replaceAll("-", "");
  await client.connect();
  try {
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET search_path TO "' + schema + '", public');
    const earlier = (await readdir(migrations, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name < migration).map(entry => entry.name).sort();
    for (const directory of earlier) await client.query(await sql(directory));

    const [org, project] = [randomUUID(), randomUUID()];
    await client.query(`INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, 'Agency', 'agency', now())`, [org]);
    await client.query(`INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, 'Website', 'website', now())`, [project, org]);
    await client.query(`INSERT INTO "Issue" (id, "projectId", number, title, "updatedAt") VALUES ($1, $2, 1, 'Existing', now())`, [randomUUID(), project]);

    const state = async () => (await client.query(`
      SELECT c.conname, c.oid, n.nspname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1 AND (c.conname LIKE '%reviewerId%' OR c.conname LIKE 'ProjectReviewer%' OR c.conname LIKE 'ReviewerLink%')
      ORDER BY c.conname
    `, [schema])).rows;

    await client.query(await sql(migration));
    const first = await state();
    expect(first.map(row => row.conname)).toEqual(expect.arrayContaining([
      "GuestAccessLink_reviewerId_fkey", "GuestSession_reviewerId_fkey", "IssueComment_reviewerId_fkey", "Issue_reviewerId_fkey",
      "ProjectReviewer_invitedById_fkey", "ProjectReviewer_projectId_fkey", "ReviewerLink_issueId_fkey", "ReviewerLink_reviewerId_fkey",
    ]));
    const type = await client.query(`SELECT n.nspname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'ReviewerLinkPurpose' AND n.nspname = $1`, [schema]);
    expect(type.rows).toHaveLength(1);
    expect((await client.query('SELECT reviewerId FROM (SELECT "reviewerId" AS reviewerId FROM "Issue") s')).rows).toEqual([{ reviewerid: null }]);

    await client.query(await sql(migration));
    expect(await state()).toEqual(first);
  } finally {
    await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await client.end();
  }
});
