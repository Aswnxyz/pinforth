import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const phaseSix = "20261130090000_add_release_approvals";

it("applies the additive approval migration to populated Phase 5 data and enforces history constraints", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(url.href);
  const maintenanceUrl = new URL("/postgres", url);
  const admin = new pg.Client({ connectionString: maintenanceUrl.href });
  const databaseName = `pinforth_approvals_${randomUUID().replaceAll("-", "")}_test`;
  url.pathname = `/${databaseName}`;
  const client = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    try {
      await client.connect();
      const directories = (await readdir(migrations, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
      for (const directory of directories.filter((name) => name < phaseSix)) {
        await client.query(await readFile(new URL(`${directory}/migration.sql`, migrations), "utf8"));
      }
      const [org, project, environment, otherEnvironment, deployment, issue, fix, verification, user] =
        Array.from({ length: 9 }, randomUUID);
      await client.query('INSERT INTO "User" (id, email, "updatedAt") VALUES ($1, $2, now())', [user, "creator@example.com"]);
      await client.query('INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, now())', [org, "agency"]);
      await client.query('INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ($1, $2, $3, $3, now())',
        [project, org, "website"]);
      await client.query(`
        INSERT INTO "Environment" (id, "projectId", name, slug, url, "updatedAt")
        VALUES ($1, $3, 'staging', 'staging', 'https://staging.example.com', now()),
               ($2, $3, 'preview', 'preview', 'https://preview.example.com', now())
      `, [environment, otherEnvironment, project]);
      await client.query('INSERT INTO "Deployment" (id, "environmentId", label) VALUES ($1, $2, $3)', [deployment, environment, "v1"]);
      await client.query(`
        INSERT INTO "Issue" (id, "projectId", "environmentId", number, title, status, "updatedAt")
        VALUES ($1, $2, $3, 1, 'Issue', 'VERIFIED', now())
      `, [issue, project, environment]);
      await client.query(`
        INSERT INTO "FixSubmission" (id, "issueId", "deploymentId", "clientMutationId", "attemptNumber")
        VALUES ($1, $2, $3, 'fix', 1)
      `, [fix, issue, deployment]);
      await client.query(`
        INSERT INTO "Verification" (id, "issueId", "fixSubmissionId", "deploymentId", result, "clientMutationId")
        VALUES ($1, $2, $3, $4, 'PASS', 'verify')
      `, [verification, issue, fix, deployment]);

      await client.query(await readFile(new URL(`${phaseSix}/migration.sql`, migrations), "utf8"));
      expect((await client.query('SELECT status FROM "Issue"')).rows).toEqual([{ status: "VERIFIED" }]);
      expect((await client.query('SELECT id, result FROM "Verification"')).rows).toEqual([{ id: verification, result: "PASS" }]);
      const insertRequest = (id, scope, key) => client.query(`
        INSERT INTO "ApprovalRequest" (id, "projectId", "environmentId", "deploymentId", "createdById",
          "approverName", "approverEmail", "tokenHash", "expiresAt", snapshot, "clientMutationId", "createPayloadHash")
        VALUES ($1, $2, $3, $4, $5, 'Client', 'reviewer@example.com', $6::text, now() - interval '1 day', '{}', $6::text, $6::text)
      `, [id, project, scope, deployment, user, key]);
      const approvalId = randomUUID();
      await insertRequest(approvalId, environment, "first");
      await expect(insertRequest(randomUUID(), environment, "second")).rejects.toMatchObject({
        code: "23505", constraint: "ApprovalRequest_one_open_per_environment",
      });
      await expect(insertRequest(randomUUID(), otherEnvironment, "wrong-scope")).rejects.toMatchObject({
        code: "23503", constraint: "ApprovalRequest_deploymentId_environmentId_fkey",
      });

      const insertDecision = () => client.query(`
        INSERT INTO "ApprovalDecision" (id, "approvalRequestId", decision, "confirmedName", "confirmedEmail", "clientMutationId")
        VALUES ($1, $2, 'APPROVED', 'Client', 'reviewer@example.com', 'decision')
      `, [randomUUID(), approvalId]);
      await insertDecision();
      await expect(insertDecision()).rejects.toMatchObject({ code: "23505", constraint: "ApprovalDecision_approvalRequestId_key" });
      await client.query('DELETE FROM "User" WHERE id = $1', [user]);
      expect((await client.query('SELECT "createdById" FROM "ApprovalRequest" WHERE id = $1', [approvalId])).rows)
        .toEqual([{ createdById: null }]);
      await expect(client.query('DELETE FROM "ApprovalRequest" WHERE id = $1', [approvalId])).rejects.toMatchObject({ code: "23503" });
    } finally {
      await client.end();
      await admin.query(`DROP DATABASE "${databaseName}"`);
    }
  } finally {
    await admin.end();
  }
}, 20_000);
