import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const reportedOnMigration = "20261218120000_reported_on_deployment";
const migrationSql = (name) => readFile(new URL(`${name}/migration.sql`, migrations), "utf8");

it("leaves existing issues untouched, replays the migration safely and clears references on deployment deletion", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(url.href);
  const schema = `reported_on_${randomUUID().replaceAll("-", "")}`;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();

  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    // The migrated test database already has pg_trgm installed in public.
    await client.query(`SET search_path TO "${schema}", public`);
    const directories = (await readdir(migrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name < reportedOnMigration)
      .map((entry) => entry.name).sort();
    for (const name of directories) await client.query(await migrationSql(name));

    const [orgId, projectId, environmentId, deploymentId, widgetId, dashboardId] = Array.from({ length: 6 }, () => randomUUID());
    await client.query('INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, now())', [orgId, "agency"]);
    await client.query('INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, $3, $3, now())',
      [projectId, orgId, "website"]);
    await client.query('INSERT INTO "Environment" (id, "projectId", name, slug, url, "updatedAt") VALUES ($1, $2, $3, $3, $4, now())',
      [environmentId, projectId, "staging", "https://example.com"]);
    await client.query('INSERT INTO "Deployment" (id, "environmentId", label) VALUES ($1, $2, $3)', [deploymentId, environmentId, "v1"]);
    await client.query(`
      INSERT INTO "Issue" (id, "projectId", "environmentId", number, title, source, "updatedAt")
      VALUES ($1, $3, $4, 1, 'Old widget issue', 'WIDGET', now()),
             ($2, $3, $4, 2, 'Old team issue', 'DASHBOARD', now())
    `, [widgetId, dashboardId, projectId, environmentId]);

    const issues = () => client.query('SELECT * FROM "Issue" ORDER BY number');
    const before = (await issues()).rows;
    const sql = await migrationSql(reportedOnMigration);
    await client.query(sql);
    const untouched = before.map((issue) => ({ ...issue, reportedOnDeploymentId: null }));
    expect((await issues()).rows).toEqual(untouched);

    await client.query('UPDATE "Issue" SET "reportedOnDeploymentId" = $2 WHERE id = $1', [widgetId, deploymentId]);
    await client.query(sql);
    expect((await issues()).rows).toEqual([{ ...untouched[0], reportedOnDeploymentId: deploymentId }, untouched[1]]);
    await client.query('DELETE FROM "Deployment" WHERE id = $1', [deploymentId]);
    expect((await issues()).rows).toEqual(untouched);
  } finally {
    try {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await client.end();
    }
  }
}, 20_000);
