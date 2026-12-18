import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const upgrade = "20261214140000_approval_on_behalf";
const readSql = (dir) => readFile(new URL(`${dir}/migration.sql`, migrations), "utf8");

it("upgrades populated attachment tables without changing legacy uploads or issue attachments", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(url.href);
  const admin = new pg.Client({ connectionString: new URL("/postgres", url).href });
  const name = `pinforth_be4_${randomUUID().replaceAll("-", "")}_test`;
  url.pathname = `/${name}`;
  const db = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await db.connect();
      const dirs = (await readdir(migrations, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name < upgrade).map(({ name }) => name).sort();
      for (const dir of dirs) await db.query(await readSql(dir));

      const [org, project, user, issue] = Array.from({ length: 4 }, randomUUID);
      await db.query(`INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, 'Agency', 'agency', now())`, [org]);
      await db.query(`INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt")
        VALUES ($1, $2, 'Site', 'site', now())`, [project, org]);
      await db.query(`INSERT INTO "User" (id, email, "updatedAt") VALUES ($1, 'team@example.com', now())`, [user]);
      await db.query(`INSERT INTO "Issue" (id, "projectId", number, title, "updatedAt")
        VALUES ($1, $2, 1, 'Old issue', now())`, [issue, project]);

      for (const [purpose, issueId, expiresAt] of [
        ["ISSUE", issue, null], ["VERIFICATION", null, new Date(Date.now() + 3600_000)],
      ]) {
        const id = randomUUID();
        await db.query(`INSERT INTO "Attachment" (
            id, "organizationId", "projectId", "issueId", "intendedIssueId", purpose, "uploaderId", "uploaderKey",
            "storageKey", "contentType", size, "originalFilename", "clientUploadId", fingerprint, state, "expiresAt"
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'application/pdf', 10, 'legacy.pdf', $10, repeat('a', 64), 'READY', $11)`,
        [id, org, project, issueId, issue, purpose, user, `member:${user}`, `legacy/${id}`, id, expiresAt]);
      }
      const read = async () => (await db.query('SELECT * FROM "Attachment" ORDER BY id')).rows;
      const before = await read();
      await db.query(await readSql(upgrade));
      expect(await read()).toEqual(before.map((row) => ({ ...row, approvalRequestId: null, approvalDecisionId: null })));
      expect((await db.query('SELECT count(*)::int AS total FROM "ApprovalOnBehalfNotice"')).rows).toEqual([{ total: 0 }]);
    } finally {
      await db.end();
      await admin.query(`DROP DATABASE "${name}"`);
    }
  } finally {
    await admin.end();
  }
}, 30_000);
