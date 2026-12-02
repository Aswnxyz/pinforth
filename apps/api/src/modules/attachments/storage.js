import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { env } from "../../config/env.js";
import { AppError } from "../../lib/errors.js";

let fixture;
// Only isolated tests may replace storage. Production never falls back to memory.
export function setTestStorage(storage) {
  if (env.NODE_ENV !== "test") throw new Error("Test storage is test-only");
  fixture = storage;
}
let client;
function s3() {
  if (!env.STORAGE_BUCKET) throw new AppError(503, "STORAGE_UNAVAILABLE", "Attachment storage is unavailable");
  client ??= new S3Client({
    endpoint: env.STORAGE_ENDPOINT, region: env.STORAGE_REGION,
    forcePathStyle: env.STORAGE_FORCE_PATH_STYLE,
    credentials: { accessKeyId: env.STORAGE_ACCESS_KEY_ID, secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY },
    maxAttempts: 2, requestHandler: { requestTimeout: 30000, connectionTimeout: 5000 },
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
  return client;
}
export const storage = {
  async put(key, body, contentType) {
    if (fixture) return fixture.put(key, body, contentType);
    await s3().send(new PutObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: key, Body: body, ContentType: contentType }));
  },
  async get(key) {
    if (fixture) return fixture.get(key);
    return (await s3().send(new GetObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: key }))).Body;
  },
  async delete(key) {
    if (fixture) return fixture.delete(key);
    await s3().send(new DeleteObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: key }));
  },
};
