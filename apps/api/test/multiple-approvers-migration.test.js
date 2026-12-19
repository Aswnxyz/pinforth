import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { assertTestDatabase } from "./database-url.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const upgrade = "20261214130000_multiple_approval_approvers";
const emailQuotaUpgrade = "20261214131000_approval_link_email_approver_quota";
const rotationUpgrade = "20261214132000_approval_link_rotation_idempotency";
const outboxUpgrade = "20261214133000_approval_link_email_outbox";
const reliabilityUpgrade = "20261214134000_approval_delivery_reliability";
const onBehalfUpgrade = "20261214140000_approval_on_behalf";
const sql = (path) => readFile(new URL(`${path}/migration.sql`, migrations), "utf8");

it("backfills populated approval requests, decisions, rotations and email attempts", async () => {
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
        .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
      for (const dir of dirs.filter((name) => name < upgrade)) await db.query(await sql(dir));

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
      await db.query(`INSERT INTO "ApprovalLinkEmailAttempt" (id, "approvalRequestId", "organizationId", "createdAt")
        SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3::timestamptz FROM generate_series(1, 3)
        UNION ALL SELECT gen_random_uuid(), $4::uuid, $2::uuid, $3::timestamptz`, [open, org, at, decided]);
      const attemptsBefore = (await db.query('SELECT * FROM "ApprovalLinkEmailAttempt" ORDER BY id')).rows;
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

      // An old API writes a decision without an approver or resulting request status.
      await expect(db.query(`INSERT INTO "ApprovalDecision"
        (id, "approvalRequestId", decision, "confirmedName", "confirmedEmail", "clientMutationId")
        VALUES (gen_random_uuid(), $1, 'APPROVED', 'Reviewer', 'reviewer@example.com', 'legacy-write')`, [open]))
        .rejects.toMatchObject({ code: "23502", column: "approverId" });

      // A request that already had multiple approvers before the quota migration
      // has no way to identify the recipients of its historical emails.
      await db.query(`INSERT INTO "ApprovalApprover"
        (id, "approvalRequestId", position, name, email, "tokenHash", "expiresAt")
        VALUES (gen_random_uuid(), $1, 1, 'Peer', 'peer@example.com', repeat('f', 64), now() + interval '1 day')`, [decided]);
      await db.query(await sql(emailQuotaUpgrade));
      expect((await db.query('SELECT * FROM "ApprovalLinkEmailAttempt" ORDER BY id')).rows)
        .toEqual(attemptsBefore.map((row) => ({
          ...row, approverId: row.approvalRequestId === open ? openApprover.id : null,
        })));
      await expect(db.query('UPDATE "ApprovalLinkEmailAttempt" SET "approverId" = $1 WHERE "approvalRequestId" = $2',
        [decidedApprover.id, open])).rejects.toMatchObject({
        code: "23503", constraint: "ApprovalLinkEmailAttempt_approverId_approvalRequestId_fkey",
      });

      await db.query(await sql(rotationUpgrade));
      expect((await db.query('SELECT * FROM "ApprovalLinkRotation"')).rows)
        .toEqual([{ ...rotationBefore, approverId: openApprover.id, clientMutationId: null }]);
      const insertRotation = `INSERT INTO "ApprovalLinkRotation"
        (id, "approvalRequestId", "approverId", "expiresAt", "clientMutationId")
        VALUES (gen_random_uuid(), $1, $2, now() + interval '1 day', 'shared-key')`;
      await db.query(insertRotation, [open, openApprover.id]);
      await db.query(insertRotation, [decided, decidedApprover.id]);
      await expect(db.query(insertRotation, [open, openApprover.id])).rejects.toMatchObject({
        code: "23505", constraint: "ApprovalLinkRotation_request_approver_mutation_key",
      });

      await db.query(await sql(outboxUpgrade));
      expect((await db.query('SELECT * FROM "ApprovalLinkEmailAttempt" ORDER BY id')).rows)
        .toEqual(attemptsBefore.map((row) => ({
          ...row, approverId: row.approvalRequestId === open ? openApprover.id : null,
          deliveryState: null, encryptedLink: null, sendUntil: null,
        })));

      const legacySend = randomUUID();
      await db.query(`INSERT INTO "ApprovalLinkEmailAttempt"
        (id, "approvalRequestId", "organizationId", "approverId", "createdAt", "deliveryState")
        VALUES ($1, $2, $3, $4, clock_timestamp() - interval '90 minutes', 'SENT')`,
        [legacySend, decided, org, decidedApprover.id]);
      await db.query(await sql(reliabilityUpgrade));
      const { rows: [migratedSend] } = await db.query(
        'SELECT "dispatchStartedAt", "deliveryState" FROM "ApprovalLinkEmailAttempt" WHERE id = $1', [legacySend]);
      expect(migratedSend).toEqual({ dispatchStartedAt: expect.any(Date), deliveryState: "SENT" });
      expect((await db.query(`SELECT "dispatchStartedAt", "encryptionKeyId", "nextDeliveryAt", "deliveryReason"
        FROM "ApprovalLinkEmailAttempt" WHERE id <> $1`, [legacySend])).rows)
        .toEqual(attemptsBefore.map(() => ({
          dispatchStartedAt: null, encryptionKeyId: null, nextDeliveryAt: null, deliveryReason: null,
        })));

      // Finish migrating before exercising the current API with the backfilled data.
      await db.query(await sql(onBehalfUpgrade));
      for (const dir of dirs.filter((name) => name > onBehalfUpgrade)) await db.query(await sql(dir));

      // The API is imported only after pointing it at the upgraded database.
      vi.stubEnv("DATABASE_URL", url.href);
      const { prisma } = await import("../src/lib/prisma.js");
      try {
        const { approvalActor, publicApproval } = await import("./approval-fixtures.js");
        const original = await publicApproval("get", openToken).expect(200);
        expect(original.body.data).toMatchObject({ status: "OPEN", snapshot: frozen.client, decision: null });
        const historical = await publicApproval("get", decidedToken).expect(200);
        expect(historical.body.data).toMatchObject({
          status: "CHANGES_REQUESTED", snapshot: frozen.client,
          decision: { decision: "CHANGES_REQUESTED", note: "Keep me", confirmedName: "Reviewer" },
        });
        const owner = await approvalActor("owner@example.com", { organizationId: org });
        const rotated = await owner.mutate("post",
          `/organizations/${org}/projects/site/approval-requests/${open}/link`, { emailLink: true }).expect(200);
        expect(rotated.body.data).toMatchObject({ link: expect.stringContaining("#token="), linkEmail: "RATE_LIMITED" });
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
