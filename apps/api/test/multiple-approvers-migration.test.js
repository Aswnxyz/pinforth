import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const upgrade = "20261214130000_multiple_approval_approvers";
const sql = (path) => readFile(new URL(`${path}/migration.sql`, migrations), "utf8");

it("backfills populated approval requests, decisions and rotations without changing their historical values", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assertTestDatabase(url.href);
  const admin = new pg.Client({ connectionString: new URL("/postgres", url).href });
  const name = `pinforth_approvers_${randomUUID().replaceAll("-", "")}_test`;
  url.pathname = `/${name}`;
  const db = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await db.connect();
      const dirs = (await readdir(migrations, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name < upgrade).map(({ name }) => name).sort();
      for (const dir of dirs) await db.query(await sql(dir));

      const [org, project, env, deployment, open, decided, decision, rotation] = Array.from({ length: 8 }, randomUUID);
      await db.query(`INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1, 'Agency', 'agency', now())`, [org]);
      await db.query(`INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt")
        VALUES ($1, $2, 'Site', 'site', now())`, [project, org]);
      await db.query(`INSERT INTO "Environment" (id, "projectId", name, slug, url, "updatedAt")
        VALUES ($1, $2, 'Staging', 'staging', 'https://staging.example.com/', now())`, [env, project]);
      await db.query(`INSERT INTO "Deployment" (id, "environmentId", label) VALUES ($1, $2, 'v1')`, [deployment, env]);
      const at = "2026-12-13T10:00:00.000Z";
      const frozen = { client: {
        version: 1, projectName: "Site", environmentName: "Staging",
        deployment: { label: "v1", url: "https://staging.example.com/", recordedAt: at },
        message: null, issues: [], hasBlockers: false, createdAt: at,
      }, baseline: [] };
      const openToken = `pf_ap_${randomBytes(32).toString("base64url")}`;
      const decidedToken = `pf_ap_${randomBytes(32).toString("base64url")}`;
      for (const [id, status, marker, token] of [[open, "OPEN", "a", openToken], [decided, "CHANGES_REQUESTED", "b", decidedToken]]) {
        const tokenHash = createHash("sha256").update(token).digest("hex");
        await db.query(`INSERT INTO "ApprovalRequest"
          (id, "projectId", "environmentId", "deploymentId", status, "approverName", "approverEmail",
            "tokenHash", "expiresAt", snapshot, "clientMutationId", "createPayloadHash")
          VALUES ($1, $2, $3, $4, $5, 'Reviewer', 'reviewer@example.com', $8,
            now() + interval '1 day', $7, $6::text, repeat($6::text,64))`, [id, project, env, deployment, status, marker, frozen, tokenHash]);
      }
      await db.query(`INSERT INTO "ApprovalDecision"
        (id, "approvalRequestId", decision, note, "confirmedName", "confirmedEmail", "clientMutationId")
        VALUES ($1, $2, 'CHANGES_REQUESTED', 'Keep me', 'Reviewer', 'reviewer@example.com', 'decision')`, [decision, decided]);
      await db.query(`INSERT INTO "ApprovalLinkRotation" (id, "approvalRequestId", "expiresAt")
        VALUES ($1, $2, now() + interval '1 day')`, [rotation, open]);
      const requestsBefore = (await db.query('SELECT * FROM "ApprovalRequest" ORDER BY id')).rows;
      const decisionBefore = (await db.query('SELECT * FROM "ApprovalDecision"')).rows[0];
      const rotationBefore = (await db.query('SELECT * FROM "ApprovalLinkRotation"')).rows[0];

      await db.query(await sql(upgrade));

      expect((await db.query('SELECT * FROM "ApprovalRequest" ORDER BY id')).rows)
        .toEqual(requestsBefore.map((row) => ({ ...row, legacyCreatePayloadHash: row.createPayloadHash })));
      const { rows: approvers } = await db.query('SELECT * FROM "ApprovalApprover" ORDER BY "approvalRequestId"');
      expect(approvers).toEqual(requestsBefore.map((row) => ({
        id: expect.any(String), approvalRequestId: row.id, position: 0, name: row.approverName,
        email: row.approverEmail, tokenHash: row.tokenHash, expiresAt: row.expiresAt, createdAt: row.createdAt,
      })));
      const [openApprover, decidedApprover] = [open, decided].map((id) => approvers.find((row) => row.approvalRequestId === id));
      expect((await db.query('SELECT * FROM "ApprovalDecision"')).rows).toEqual([{
        ...decisionBefore, approverId: decidedApprover.id, source: "APPROVER_LINK", recordedById: null,
        method: null, evidenceNote: null, requestStatusAfterDecision: "CHANGES_REQUESTED",
      }]);
      expect((await db.query('SELECT * FROM "ApprovalLinkRotation"')).rows)
        .toEqual([{ ...rotationBefore, approverId: openApprover.id }]);
      await expect(db.query('UPDATE "ApprovalLinkRotation" SET "approverId" = $1 WHERE id = $2', [decidedApprover.id, rotation]))
        .rejects.toMatchObject({ code: "23503", constraint: "ApprovalLinkRotation_approverId_approvalRequestId_fkey" });
      await expect(db.query('UPDATE "ApprovalApprover" SET position = 5 WHERE id = $1', [openApprover.id]))
        .rejects.toMatchObject({ code: "23514", constraint: "ApprovalApprover_position_check" });

      // The API is imported only after pointing it at the upgraded database.
      vi.stubEnv("DATABASE_URL", url.href);
      const { prisma } = await import("../src/lib/prisma.js");
      try {
        const { publicApproval } = await import("./approval-fixtures.js");
        const original = await publicApproval("get", openToken).expect(200);
        expect(original.body.data).toMatchObject({ status: "OPEN", snapshot: frozen.client, decision: null });
        const historical = await publicApproval("get", decidedToken).expect(200);
        expect(historical.body.data).toMatchObject({
          status: "CHANGES_REQUESTED", snapshot: frozen.client,
          decision: { decision: "CHANGES_REQUESTED", note: "Keep me", confirmedName: "Reviewer" },
        });
      } finally {
        await prisma.$disconnect();
        vi.unstubAllEnvs();
      }
    } finally {
      await db.end();
      await admin.query(`DROP DATABASE "${name}"`);
    }
  } finally {
    await admin.end();
  }
}, 30_000);
