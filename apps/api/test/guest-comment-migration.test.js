import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const guestCommentMigration = "20261209000000_guest_comment_authorship";

it("preserves existing comments and backfills deleted-member rows as MEMBER", async () => {
  const testUrl = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(testUrl.href);
  const client = new pg.Client({ connectionString: testUrl.href });
  const schema = `guest_comment_${randomUUID().replaceAll("-", "")}`;
  await client.connect();

  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);

    const directories = (await readdir(migrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name < guestCommentMigration)
      .map((entry) => entry.name)
      .sort();
    for (const directory of directories) {
      await client.query(await readFile(new URL(`${directory}/migration.sql`, migrations), "utf8"));
    }

    const [orgId, projectId, issueId, userId, liveCommentId, deletedAuthorCommentId] =
      Array.from({ length: 6 }, () => randomUUID());
    const createdAt = new Date("2026-12-01T12:00:00.000Z");
    await client.query('INSERT INTO "User" (id, email, "updatedAt") VALUES ($1, $2, $3)',
      [userId, "member@example.com", createdAt]);
    await client.query('INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, $3)',
      [orgId, "agency", createdAt]);
    await client.query('INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, $3, $3, $4)',
      [projectId, orgId, "site", createdAt]);
    await client.query('INSERT INTO "Issue" (id, "projectId", number, title, "updatedAt") VALUES ($1, $2, 1, $3, $4)',
      [issueId, projectId, "Checkout issue", createdAt]);
    await client.query(`
      INSERT INTO "IssueComment" (id, "issueId", "authorId", body, visibility, "createdAt", "editedAt", "deletedAt")
      VALUES ($1, $3, $4, 'Internal note', 'INTERNAL', $5, $5, NULL),
             ($2, $3, NULL, 'Historical comment', 'PUBLIC', $5, NULL, $5)
    `, [liveCommentId, deletedAuthorCommentId, issueId, userId, createdAt]);

    const before = await client.query('SELECT * FROM "IssueComment" ORDER BY id');
    await client.query(await readFile(new URL(`${guestCommentMigration}/migration.sql`, migrations), "utf8"));
    const after = await client.query('SELECT * FROM "IssueComment" ORDER BY id');

    expect(after.rows).toEqual(before.rows.map((comment) => ({
      ...comment, authorKind: "MEMBER", guestLinkId: null, guestName: null, guestEmail: null,
      clientMutationId: null,
    })));
  } finally {
    try {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await client.end();
    }
  }
}, 20_000);
