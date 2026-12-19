import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const workRolesMigration = "20261218100000_work_roles";
const migrationSql = (name) => readFile(new URL(`${name}/migration.sql`, migrations), "utf8");

it("backfills work roles and the QA policy and preserves edits if the migration is reapplied", async () => {
  const databaseUrl = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(databaseUrl.href);
  const databaseName = `pinforth_roles_${randomUUID().replaceAll("-", "")}_test`;
  const maintenanceUrl = new URL(databaseUrl);
  maintenanceUrl.pathname = "/postgres";
  databaseUrl.pathname = `/${databaseName}`;
  const admin = new pg.Client({ connectionString: maintenanceUrl.href });
  const client = new pg.Client({ connectionString: databaseUrl.href });
  await admin.connect();

  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    try {
      await client.connect();
      const directories = (await readdir(migrations, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
      for (const name of directories.filter((name) => name < workRolesMigration)) {
        await client.query(await migrationSql(name));
      }

      const [userId, orgId, memberId] = [randomUUID(), randomUUID(), randomUUID()];
      await client.query('INSERT INTO "User" (id, email, "updatedAt") VALUES ($1, $2, now())', [userId, "owner@example.com"]);
      await client.query('INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, now())', [orgId, "agency"]);
      await client.query('INSERT INTO "OrganizationMember" (id, "organizationId", "userId", role) VALUES ($1, $2, $3, $4)',
        [memberId, orgId, userId, "OWNER"]);

      const readPolicy = () => client.query('SELECT "qaRequiredForTests" FROM "Organization"');
      const readRoles = () => client.query('SELECT "workRoles"::text[] AS roles FROM "OrganizationMember"');
      const migration = await migrationSql(workRolesMigration);
      await client.query(migration);
      expect((await readPolicy()).rows).toEqual([{ qaRequiredForTests: false }]);
      expect((await readRoles()).rows).toEqual([{ roles: ["DEVELOPER", "QA"] }]);

      await client.query('UPDATE "Organization" SET "qaRequiredForTests" = true');
      await client.query('UPDATE "OrganizationMember" SET "workRoles" = ARRAY[\'QA\']::"WorkRole"[]');
      await client.query(migration);
      expect((await readPolicy()).rows).toEqual([{ qaRequiredForTests: true }]);
      expect((await readRoles()).rows).toEqual([{ roles: ["QA"] }]);
    } finally {
      await client.end();
      await admin.query(`DROP DATABASE "${databaseName}"`);
    }
  } finally {
    await admin.end();
  }
}, 20_000);
