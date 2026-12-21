import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const deployTokensMigration = "20261218110000_deploy_tokens";
const migrationSql = (name) => readFile(new URL(`${name}/migration.sql`, migrations), "utf8");

it("adds nullable CI attribution without changing an existing manual deployment", async () => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(testUrl.href);
  const schema = `deploy_token_migration_${randomUUID().replaceAll("-", "")}`;
  const client = new pg.Client({ connectionString: testUrl.href });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    try {
      // The migrated test database already has extensions such as pg_trgm in public.
      await client.query(`SET search_path TO "${schema}", public`);
      const entries = await readdir(migrations, { withFileTypes: true });
      const previous = entries.filter((entry) => entry.isDirectory() && entry.name < deployTokensMigration)
        .map((entry) => entry.name).sort();
      for (const name of previous) await client.query(await migrationSql(name));

      const [userId, orgId, projectId, environmentId, deploymentId] = Array.from({ length: 5 }, () => randomUUID());
      await client.query('INSERT INTO "User" (id, email, "updatedAt") VALUES ($1, $2, now())', [userId, "developer@example.com"]);
      await client.query('INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, now())', [orgId, "agency"]);
      await client.query('INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, $3, $3, now())',
        [projectId, orgId, "website"]);
      await client.query('INSERT INTO "Environment" (id, "projectId", name, slug, url, "updatedAt") VALUES ($1, $2, $3, $3, $4, now())',
        [environmentId, projectId, "staging", "https://example.com"]);
      await client.query(`
        INSERT INTO "Deployment" (id, "environmentId", label, "createdById", "commitSha", notes)
        VALUES ($1, $2, 'Existing release', $3, 'ABCDEF1', 'Recorded before CI tokens')
      `, [deploymentId, environmentId, userId]);
      const { rows: [before] } = await client.query('SELECT * FROM "Deployment"');

      await client.query(await migrationSql(deployTokensMigration));
      const { rows } = await client.query('SELECT * FROM "Deployment"');
      expect(rows).toEqual([{ ...before, createdByTokenId: null, createdByTokenName: null }]);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  } finally {
    await client.end();
  }
}, 20_000);
