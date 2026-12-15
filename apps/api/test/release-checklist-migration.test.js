import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const checklistMigration = "20261214120000_release_checklist";
const migrationSql = (directory) => readFile(new URL(`${directory}/migration.sql`, migrations), "utf8");

it("upgrades a populated database without rewriting a v1 approval and enforces checklist history constraints", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(url.href);
  const admin = new pg.Client({ connectionString: new URL("/postgres", url).href });
  const databaseName = `pinforth_checklist_${randomUUID().replaceAll("-", "")}_test`;
  url.pathname = `/${databaseName}`;
  const client = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    try {
      await client.connect();
      const directories = (await readdir(migrations, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name < checklistMigration).map(({ name }) => name).sort();
      for (const directory of directories) await client.query(await migrationSql(directory));

      const [org, project, environment, deployment, source, actor, approval, item, second, check, newCheck] =
        Array.from({ length: 11 }, randomUUID);
      await client.query('INSERT INTO "User" (id, email, "updatedAt") VALUES ($1, \'member@example.com\', now())', [actor]);
      await client.query('INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, \'Agency\', \'agency\', now())', [org]);
      await client.query('INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, \'Website\', \'site\', now())',
        [project, org]);
      await client.query(`
        INSERT INTO "Environment" (id, "projectId", name, slug, url, "updatedAt")
        VALUES ($1, $2, 'Staging', 'staging', 'https://staging.example.com/', now())
      `, [environment, project]);
      await client.query(`
        INSERT INTO "Deployment" (id, "environmentId", label)
        VALUES ($1, $3, 'v1'), ($2, $3, 'v0')
      `, [deployment, source, environment]);
      const date = "2026-12-13T10:00:00.000Z";
      const snapshot = {
        version: 1, baseline: [], client: {
          version: 1, projectName: "Website", environmentName: "Staging",
          deployment: { label: "v1", url: "https://staging.example.com/", recordedAt: date },
          message: null, issues: [], hasBlockers: false, createdAt: date,
        },
      };
      await client.query(`
        INSERT INTO "ApprovalRequest" (id, "projectId", "environmentId", "deploymentId",
          "createdById", "approverName", "approverEmail", "tokenHash", "expiresAt", snapshot, "clientMutationId", "createPayloadHash")
        VALUES ($1, $2, $3, $4, $5, 'Client', 'client@example.com', repeat('a', 64),
          now() + interval '7 days', $6, 'legacy', repeat('b', 64))
      `, [approval, project, environment, deployment, actor, snapshot]);
      const readApproval = async () => (await client.query('SELECT to_jsonb(a) AS row FROM "ApprovalRequest" a')).rows;
      const before = await readApproval();
      await client.query(await migrationSql(checklistMigration));
      expect(await readApproval()).toEqual(before);
      expect(before[0].row.snapshot).toEqual(snapshot);

      const insertItem = (id, title = "Check forms") => client.query(`
        INSERT INTO "ChecklistItem" (id, "projectId", title, position, "createdById", "updatedAt")
        VALUES ($1, $2, $3, 0, $4, now())
      `, [id, project, title, actor]);
      const insertCheck = (id) => client.query(`
        INSERT INTO "ChecklistCheck" (id, "itemId", "deploymentId", "checkedById", "copiedFromDeploymentId", note)
        VALUES ($1, $2, $3, $4, $5, 'Preserve')
      `, [id, item, deployment, actor, source]);
      await expect(insertItem(item, " ")).rejects.toMatchObject({ code: "23514", constraint: "ChecklistItem_title_check" });
      await insertItem(item);
      await expect(insertItem(second)).rejects.toMatchObject({ code: "23505", constraint: "ChecklistItem_active_position_key" });

      await insertCheck(check);
      await expect(insertCheck(newCheck)).rejects.toMatchObject({ code: "23505", constraint: "ChecklistCheck_active_tick_key" });
      await client.query('UPDATE "ChecklistCheck" SET "uncheckedAt" = now(), "uncheckedById" = $1 WHERE id = $2', [actor, check]);
      await insertCheck(newCheck);
      await client.query('UPDATE "ChecklistItem" SET "archivedAt" = now() WHERE id = $1', [item]);
      await insertItem(second);
      await expect(client.query('DELETE FROM "ChecklistItem" WHERE id = $1', [item]))
        .rejects.toMatchObject({ code: "23503", constraint: "ChecklistCheck_itemId_fkey" });
      await expect(client.query('DELETE FROM "Deployment" WHERE id = $1', [source]))
        .rejects.toMatchObject({ code: "23503", constraint: "ChecklistCheck_copiedFromDeploymentId_fkey" });
      await client.query('DELETE FROM "User" WHERE id = $1', [actor]);
      expect((await client.query('SELECT "createdById" FROM "ChecklistItem"')).rows)
        .toEqual([{ createdById: null }, { createdById: null }]);
      expect((await client.query('SELECT note, "checkedById", "uncheckedById", "uncheckedAt" FROM "ChecklistCheck" WHERE id = $1',
        [check])).rows).toEqual([{ note: "Preserve", checkedById: null, uncheckedById: null, uncheckedAt: expect.any(Date) }]);
    } finally {
      await client.end();
      await admin.query(`DROP DATABASE "${databaseName}"`);
    }
  } finally {
    await admin.end();
  }
}, 20_000);
