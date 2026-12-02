import { randomUUID } from "node:crypto";
import { S3Client, CreateBucketCommand, DeleteBucketCommand } from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { storage } from "../src/modules/attachments/storage.js";

// Explicit opt-in, loopback-only and a random test bucket. Never use an existing
// development bucket, production endpoint, or production credentials here.
const endpoint = process.env.TEST_S3_ENDPOINT;
it.skipIf(!endpoint)("round-trips private objects through local MinIO", async () => {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(endpoint).hostname)) throw new Error("TEST_S3_ENDPOINT must be loopback");
  const credentials = { accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "pinforth-local",
    secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "pinforth-local-storage-password" };
  const bucket = `pinforth-test-${randomUUID()}`;
  const client = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials });
  Object.assign(env, { STORAGE_ENDPOINT: endpoint, STORAGE_REGION: "us-east-1", STORAGE_FORCE_PATH_STYLE: true,
    STORAGE_BUCKET: bucket, STORAGE_ACCESS_KEY_ID: credentials.accessKeyId, STORAGE_SECRET_ACCESS_KEY: credentials.secretAccessKey });
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  const key = `attachments/${randomUUID()}/file`;
  try {
    await storage.put(key, Buffer.from("private test object"), "application/pdf");
    const response = await fetch(`${endpoint}/${bucket}/${key}`);
    expect(response.status).toBe(403);
    const stream = await storage.get(key); const parts = [];
    for await (const part of stream) parts.push(part);
    expect(Buffer.concat(parts).toString()).toBe("private test object");
    await storage.delete(key); await storage.delete(key);
    await expect(storage.get(key)).rejects.toThrow();
  } finally {
    await storage.delete(key);
    await client.send(new DeleteBucketCommand({ Bucket: bucket })); client.destroy();
  }
}, 30000);
