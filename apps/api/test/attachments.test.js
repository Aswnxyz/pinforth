import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import request from "supertest";
import sharp from "sharp";
import { beforeEach, afterAll, describe, it, expect, vi } from "vitest";
import app from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { waitForPendingMail } from "../src/lib/mailer.js";
import { setTestStorage, storage } from "../src/modules/attachments/storage.js";
import { cleanupAttachments } from "../src/modules/attachments/attachments.service.js";
import { hashToken } from "../src/modules/auth/tokens.js";
import { env } from "../src/config/env.js";
import { approvalSite, publicApproval, tokenFrom } from "./approval-fixtures.js";
import { cookieValue, credentials, WEB_ORIGIN } from "./helpers.js";
import { resetDatabase } from "./reset-database.js";

const objects = new Map();
const fixture = {
  put: vi.fn(async (key, bytes) => { objects.set(key, Buffer.from(bytes)); }),
  get: vi.fn(async key => { if (!objects.has(key)) throw new Error("Missing"); return Readable.from(objects.get(key)); }),
  delete: vi.fn(async key => { objects.delete(key); }),
};
async function user(email) {
  const res = await request(app).post("/api/v1/auth/signup").set("Origin", WEB_ORIGIN).send(credentials({ email }));
  await waitForPendingMail();
  const id = res.body.data.user.id;
  await prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  const cookie = `pf_access=${cookieValue(res, "pf_access")}`;
  return { id, as: (method, path) => request(app)[method](`/api/v1${path}`).set("Origin", WEB_ORIGIN).set("Cookie", cookie).set("X-Pinforth-Expected-Actor", id) };
}
async function setup() {
  const owner = await user("attachments@example.com");
  const org = (await owner.as("post", "/organizations").send({ name: "Attachments Agency" })).body.data.organization;
  const project = (await owner.as("post", `/organizations/${org.id}/projects`).send({ name: "Evidence Site" })).body.data.project;
  const base = `/organizations/${org.id}/projects/${project.slug}`;
  const issue = (await owner.as("post", `${base}/issues`).send({ title: "Broken button" })).body.data.issue;
  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: "red" } }).jpeg().withMetadata({ exif: { IFD0: { Artist: "Sensitive person" } } }).toBuffer();
  const upload = (path = `${base}/issues/${issue.number}/attachments`, id = randomUUID(), bytes = image, filename = "photo.jpg") => owner.as("post", path).field("clientUploadId", id).attach("file", bytes, filename);
  return { owner, org, project, base, issue, image, upload };
}
function mp4() {
  const box = (type, data) => { const head = Buffer.alloc(8); head.writeUInt32BE(8 + data.length); head.write(type, 4); return Buffer.concat([head, data]); };
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isommp41")), box("moov", box("free", Buffer.alloc(1))), box("mdat", Buffer.alloc(4))]);
}
const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n0\n%%EOF\n");

describe("attachment storage and issue API", () => {
  beforeEach(async () => {
    await resetDatabase(); objects.clear(); vi.restoreAllMocks();
    fixture.put.mockClear(); fixture.get.mockClear(); fixture.delete.mockClear(); setTestStorage(fixture);
  });
  afterAll(async () => { setTestStorage(undefined); await prisma.$disconnect(); });

  it("sanitizes images, strips metadata, creates thumbnails, and records active issue metadata", async () => {
    const { upload, owner, base, issue } = await setup();
    const res = await upload(); expect(res.status, JSON.stringify(res.body)).toBe(201);
    const a = res.body.data.attachment;
    expect(a).toMatchObject({ contentType: "image/jpeg", width: 640, height: 480, hasThumbnail: true, issueId: issue.id, expiresAt: null });
    expect(a).not.toHaveProperty("storageKey");
    const row = await prisma.attachment.findUnique({ where: { id: a.id } });
    const metadata = await sharp(objects.get(row.storageKey)).metadata();
    expect(metadata.exif).toBeUndefined(); expect(metadata.icc).toBeUndefined();
    const thumb = await sharp(objects.get(row.thumbnailKey)).metadata();
    expect(thumb.format).toBe("webp"); expect(thumb.width).toBe(320);
    const detail = await owner.as("get", `${base}/issues/${issue.number}`);
    expect(detail.body.data.issue.attachments.map(a => a.id)).toEqual([a.id]);
    const timeline = await owner.as("get", `${base}/issues/${issue.number}/timeline`);
    expect(timeline.body.data.timeline.some(e => e.activityType === "ATTACHMENT_ADDED")).toBe(true);
  });

  it("accepts PDFs and MP4 containers and forces safe short-lived delivery", async () => {
    const { upload, owner, base } = await setup();
    const res = await upload(undefined, randomUUID(), pdf, "document.pdf");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await upload(undefined, randomUUID(), mp4(), "clip.mp4")).status).toBe(201);
    const details = await owner.as("get", `${base}/attachments/${res.body.data.attachment.id}`);
    const a = details.body.data.attachment;
    expect(new Date(a.linksExpireAt).getTime() - Date.now()).toBeLessThanOrEqual(300000);
    const delivered = await request(app).get(new URL(a.fileUrl).pathname);
    expect(delivered.status).toBe(200); expect(delivered.headers["content-type"]).toMatch(/^application\/pdf/);
    expect(delivered.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(delivered.headers["x-content-type-options"]).toBe("nosniff");
    expect(delivered.headers["content-security-policy"]).toContain("sandbox");
    const token = new URL(a.fileUrl).pathname.split("/").pop();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 301000);
    expect((await request(app).get(`/api/v1/attachment-files/${token}`)).status).toBe(404);
    vi.useRealTimers();
    expect((await request(app).get(`/api/v1/attachment-files/${token.slice(0,-2)}xx`)).status).toBe(404);
  });

  it("accepts PNG, WebP and WebM while rejecting malformed image/container bytes", async () => {
    const { upload } = await setup();
    for (const format of ["png", "webp"]) {
      const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: "blue" } }).toFormat(format).toBuffer();
      expect((await upload(undefined, randomUUID(), image, `x.${format}`)).status).toBe(201);
      expect((await upload(undefined, randomUUID(), image.subarray(0,30), `broken.${format}`)).status).toBe(400);
    }
    const element = (id, content) => Buffer.concat([Buffer.from(id, "hex"), Buffer.from([0x80 | content.length]), content]);
    const webm = Buffer.concat([
      element("1a45dfa3", element("4282", Buffer.from("webm"))),
      element("18538067", Buffer.concat([element("1654ae6b", Buffer.from([0xae,0x80])), element("1f43b675", Buffer.from([0xe7,0x81,0]))])),
    ]);
    const good = await upload(undefined, randomUUID(), webm, "clip.webm");
    expect(good.status, JSON.stringify(good.body)).toBe(201);
    expect((await upload(undefined, randomUUID(), webm.subarray(0,webm.length-1), "broken.webm")).status).toBe(400);
  });

  it.each([ ["photo.png", Buffer.from("<html>bad</html>")], ["photo.png", null], ["file.svg", Buffer.from("<svg/>")], ["x.exe", Buffer.from("MZbad")], ["x.pdf", Buffer.from("%PDF-1.7\nbroken")], ["x.mp4", Buffer.from("\0\0\0\x18ftypisom\0\0\0\0isommp41")] ])("rejects renamed, unsupported or malformed files: %s", async (filename, bytes) => {
    const { upload, image } = await setup();
    const res = await upload(undefined, randomUUID(), bytes ?? image, filename);
    expect(res.status).toBe(400); expect(res.body.code).toBe("INVALID_FILE"); expect(objects.size).toBe(0);
  });

  it("enforces byte and decoded image limits", async () => {
    const { upload } = await setup();
    expect((await upload(undefined, randomUUID(), Buffer.concat([pdf, Buffer.alloc(10*1024*1024)]), "large.pdf")).status).toBe(413);
    const bomb = await sharp({ create: { width: 5001, height: 5000, channels: 3, background: "red" } }).png().toBuffer();
    expect((await upload(undefined, randomUUID(), bomb, "big.png")).status).toBe(400);
    expect((await upload(undefined, randomUUID(), Buffer.alloc(50*1024*1024+1), "big.mp4")).status).toBe(413);
  });

  it("replays identical uploads, rejects conflicting IDs, and enforces actor binding", async () => {
    const { upload, owner, base, image } = await setup(); const id = randomUUID();
    const a = await upload(undefined, id); const replay = await upload(undefined, id);
    expect(replay.status).toBe(200); expect(replay.body.data.attachment.id).toBe(a.body.data.attachment.id);
    expect(objects.size).toBe(2);
    expect((await upload(undefined, id, image, "different.jpg")).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    const wrong = await owner.as("post", `${base}/uploads`).set("X-Pinforth-Expected-Actor", randomUUID()).field("clientUploadId", "wrong").field("purpose", "ISSUE").attach("file", image, "x.jpg");
    expect(wrong.body.code).toBe("AUTH_ACTOR_MISMATCH");
  });

  it("enforces the issue count under concurrent uploads", async () => {
    const { upload } = await setup();
    for (let i=0;i<9;i++) expect((await upload()).status).toBe(201);
    const results = await Promise.all([upload(), upload(), upload()]);
    expect(results.filter(r => r.status === 201)).toHaveLength(1);
    expect(results.filter(r => r.body.code === "ATTACHMENT_LIMIT")).toHaveLength(2);
    expect(await prisma.attachment.count({ where: { state: "READY", issueId: { not: null } } })).toBe(10);
  });

  it("consumes pending files atomically and prevents other uploaders and projects consuming them", async () => {
    const { owner, org, base, image, upload } = await setup();
    const pending = await upload(`${base}/uploads`).field("purpose", "ISSUE");
    expect(pending.status, JSON.stringify(pending.body)).toBe(201); const id = pending.body.data.attachment.id;
    const member = await user("other-upload@example.com");
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: member.id, role: "MEMBER" } });
    expect((await member.as("post", `${base}/issues`).send({ title: "Steal", attachmentIds: [id] })).body.code).toBe("INVALID_ATTACHMENT");
    expect((await member.as("get", `${base}/attachments/${id}`)).status).toBe(404);
    const p = (await owner.as("post", `/organizations/${org.id}/projects`).send({ name: "Other Site" })).body.data.project;
    expect((await owner.as("post", `/organizations/${org.id}/projects/${p.slug}/issues`).send({ title: "Wrong scope", attachmentIds: [id] })).body.code).toBe("INVALID_ATTACHMENT");
    const fail = await owner.as("post", `${base}/issues`).send({ title: "Atomic", attachmentIds: [id, randomUUID()] });
    expect(fail.status).toBe(400); expect((await prisma.attachment.findUnique({ where: { id } })).issueId).toBeNull();
    const ok = await owner.as("post", `${base}/issues`).send({ title: "With evidence", attachmentIds: [id] });
    expect(ok.status).toBe(201); expect(ok.body.data.issue.attachments[0].id).toBe(id);
    expect((await owner.as("post", `${base}/issues`).send({ title: "Consumed", attachmentIds: [id] })).status).toBe(400);
    const outsider = await user("outside@example.com");
    expect((await outsider.as("get", `${base}/attachments/${id}`)).status).toBe(404);
    expect((await owner.as("post", `${base}/uploads`).field("clientUploadId", "extra").field("purpose", "ISSUE").attach("file", image, "x.jpg").attach("file", image, "y.jpg")).status).toBe(400);
  });

  it("soft deletes issue files with an actor, hides links, and retries failed object deletion", async () => {
    const { owner, base, issue, upload } = await setup();
    const a = (await upload()).body.data.attachment;
    expect((await owner.as("delete", `${base}/issues/${issue.number}/attachments/${a.id}`)).status).toBe(200);
    const row = await prisma.attachment.findUnique({ where: { id: a.id } });
    expect(row.deletedById).toBe(owner.id); expect(row.deletedAt).toBeTruthy();
    expect((await owner.as("get", `${base}/attachments/${a.id}`)).status).toBe(404);
    await prisma.attachment.update({ where: { id: a.id }, data: { createdAt: new Date(Date.now()-3600000) } });
    fixture.delete.mockRejectedValueOnce(new Error("Storage down"));
    expect(await cleanupAttachments()).toMatchObject({ failed: 1 });
    expect(await cleanupAttachments()).toMatchObject({ purged: 1 }); expect(objects.size).toBe(0);
    expect(await cleanupAttachments()).toEqual({ purged: 0, failed: 0 });
    const timeline = await owner.as("get", `${base}/issues/${issue.number}/timeline`);
    expect(timeline.body.data.timeline.some(e => e.activityType === "ATTACHMENT_REMOVED")).toBe(true);
  });

  it("expires pending uploads, recovers storage failures and database finalization failure", async () => {
    const { base, upload, owner } = await setup();
    const a = (await upload(`${base}/uploads`).field("purpose", "ISSUE")).body.data.attachment;
    await prisma.attachment.update({ where: { id: a.id }, data: { expiresAt: new Date(Date.now()-1000) } });
    expect((await owner.as("post", `${base}/issues`).send({ title: "Expired", attachmentIds: [a.id] })).body.code).toBe("INVALID_ATTACHMENT");
    expect((await cleanupAttachments()).purged).toBe(1);
    fixture.put.mockImplementationOnce(async (key, bytes) => { objects.set(key, bytes); throw new Error("Uncertain object write"); });
    expect((await upload()).body.code).toBe("STORAGE_UNAVAILABLE");
    const realTransaction = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementation(async (fn, options) => realTransaction(async tx => {
      const result = await fn(tx);
      if (result?.state === "READY") throw new Error("Finalization rolled back");
      return result;
    }, options));
    expect((await upload()).body.code).toBe("STORAGE_UNAVAILABLE"); spy.mockRestore();
    await prisma.attachment.updateMany({ where: { state: "DELETING" }, data: { createdAt: new Date(Date.now()-3600000) } });
    expect((await cleanupAttachments()).purged).toBe(2); expect(objects.size).toBe(0);
  });

  it("skips pending rows locked for consumption and cleans abandoned upload intents", async () => {
    const { base, upload } = await setup();
    const id = (await upload(`${base}/uploads`).field("purpose", "ISSUE")).body.data.attachment.id;
    await prisma.attachment.update({ where: { id }, data: { expiresAt: new Date(Date.now()-1000) } });
    let unlock; let locked;
    const ready = new Promise(resolve => { locked = resolve; });
    const gate = new Promise(resolve => { unlock = resolve; });
    const lock = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Attachment" WHERE id=${id}::uuid FOR UPDATE`;
      locked(); await gate;
    }, { timeout: 10000 });
    await ready;
    try { expect(await cleanupAttachments()).toEqual({ purged: 0, failed: 0 }); } finally { unlock(); await lock; }
    expect((await cleanupAttachments()).purged).toBe(1);
    const next = (await upload(`${base}/uploads`).field("purpose", "ISSUE")).body.data.attachment.id;
    await prisma.attachment.update({ where: { id: next }, data: { state: "UPLOADING", createdAt: new Date(Date.now()-3600000) } });
    expect((await cleanupAttachments()).purged).toBe(1); expect(objects.size).toBe(0);
  });

  it("rate limits both member upload routes before file processing", async () => {
    const { owner, base, issue } = await setup();
    const calls = fixture.put.mock.calls.length;
    env.AUTH_RATE_LIMIT = true;
    try {
      for (let i=0;i<30;i++) expect((await owner.as("post", `${base}/uploads`)).status).toBe(400);
      const blocked = await owner.as("post", `${base}/issues/${issue.number}/attachments`);
      expect(blocked.status).toBe(429); expect(blocked.body.code).toBe("TOO_MANY_REQUESTS");
      expect(fixture.put.mock.calls.length).toBe(calls);
    } finally { env.AUTH_RATE_LIMIT = false; }
  });

  it("keeps private attachment data out of approval snapshots and public responses", async () => {
    const site = await approvalSite();
    const issue = await site.issue(1, { title: "Visible issue" });
    const base = `/organizations/${site.project.organizationId}/projects/${site.project.slug}`;
    const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } }).png().toBuffer();
    const result = await site.owner.as("post", `${base}/issues/${issue.number}/attachments`).set("X-Pinforth-Expected-Actor", site.owner.id)
      .field("clientUploadId", "PRIVATE-UPLOAD-ID").attach("file", image, "PRIVATE-EVIDENCE.png");
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    const res = await site.owner.mutate("post", site.approvals, site.createInput({ blockersAcknowledged: true, blockerNote: "Accepted" }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const stored = await prisma.approvalRequest.findUnique({ where: { id: res.body.data.request.id } });
    const publicRes = await publicApproval("get", tokenFrom(res)); expect(publicRes.status).toBe(200);
    for (const output of [JSON.stringify(stored.snapshot), JSON.stringify(publicRes.body)]) {
      expect(output).not.toContain("PRIVATE-EVIDENCE"); expect(output).not.toContain("PRIVATE-UPLOAD-ID");
      expect(output).not.toContain(result.body.data.attachment.id); expect(output).not.toContain("attachments");
    }
  });

  it("binds immutable evidence to a verification attempt and compares IDs on replay", async () => {
    const { owner, base, issue, upload } = await setup();
    const environment = (await owner.as("post", `${base}/environments`).send({ name: "Staging", url: "https://evidence.example.com" })).body.data.environment;
    const deployment = (await owner.as("post", `${base}/environments/${environment.id}/deployments`).send({ label: "v1" })).body.data.deployment;
    const fixRes = await owner.as("post", `${base}/issues/${issue.number}/fixes`).send({ deploymentId: deployment.id, clientMutationId: "fix" });
    expect(fixRes.status, JSON.stringify(fixRes.body)).toBe(201);
    const evidence = (await upload(`${base}/uploads`).field("purpose", "VERIFICATION").field("issueNumber", issue.number)).body.data.attachment;
    const wrong = (await upload(`${base}/uploads`).field("purpose", "ISSUE")).body.data.attachment;
    const body = { fixSubmissionId: fixRes.body.data.fix.id, result: "PASS", clientMutationId: "verify", evidenceIds: [evidence.id] };
    expect((await owner.as("post", `${base}/issues/${issue.number}/verifications`).send({ ...body, evidenceIds: Array.from({ length: 11 }, randomUUID) })).status).toBe(400);
    expect((await owner.as("post", `${base}/issues/${issue.number}/verifications`).send({ ...body, evidenceIds: [wrong.id] })).body.code).toBe("INVALID_ATTACHMENT");
    const res = await owner.as("post", `${base}/issues/${issue.number}/verifications`).send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.verification.evidence[0].id).toBe(evidence.id);
    expect((await owner.as("post", `${base}/issues/${issue.number}/verifications`).send(body)).status).toBe(200);
    expect((await owner.as("post", `${base}/issues/${issue.number}/verifications`).send({ ...body, evidenceIds: [] })).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await owner.as("delete", `${base}/issues/${issue.number}/attachments/${evidence.id}`)).body.code).toBe("IMMUTABLE_EVIDENCE");
    await owner.as("patch", `${base}/issues/${issue.number}`).send({ status: "IN_PROGRESS" });
    const history = await owner.as("get", `${base}/issues/${issue.number}/attempts`);
    expect(history.body.data.attempts[0].verification.evidence[0].id).toBe(evidence.id);
    await expect(prisma.attachment.update({ where: { id: evidence.id }, data: { deletedAt: new Date(), state: "DELETING" } })).rejects.toThrow();
    expect((await cleanupAttachments()).purged).toBe(0);
    expect(await prisma.attachment.count({ where: { verificationId: res.body.data.verification.id } })).toBe(1);
  });

  it("authorizes guest images, limits three files, and isolates guest capabilities", async () => {
    const { owner, base, project, image } = await setup();
    const environment = (await owner.as("post", `${base}/environments`).send({ name: "Review", url: "https://guest.example.com" })).body.data.environment;
    const round = await prisma.reviewRound.create({ data: { projectId: project.id, environmentId: environment.id, name: "Review" } });
    const link = await prisma.guestAccessLink.create({ data: { reviewRoundId: round.id, tokenHash: hashToken("review-link"), expiresAt: new Date(Date.now()+3600000) } });
    const token = "pf_ws_test";
    const session = await prisma.guestSession.create({ data: { guestLinkId: link.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now()+3600000) } });
    await prisma.guestSession.create({ data: { guestLinkId: link.id, tokenHash: hashToken("other-guest"), expiresAt: new Date(Date.now()+3600000) } });
    const guest = (method, path, auth = token) => request(app)[method](`/api/v1/widget${path}`).set("Origin", "https://guest.example.com").set("Authorization", `Bearer ${auth}`);
    const uploadGuest = (id = randomUUID(), auth = token) => guest("post", "/uploads", auth).field("clientUploadId", id).attach("file", image, "photo.jpg");
    expect((await uploadGuest(undefined, "invalid")).status).toBe(401);
    expect((await uploadGuest().set("Origin", "https://evil.example.com")).status).toBe(403);
    expect((await guest("post", "/uploads").field("clientUploadId", "pdf").attach("file", pdf, "x.pdf")).body.code).toBe("INVALID_FILE");
    expect((await guest("post", "/uploads").field("clientUploadId", "oversize").attach("file", Buffer.alloc(10*1024*1024+1), "large.jpg")).status).toBe(413);
    const uploadId = randomUUID(); const first = await uploadGuest(uploadId); expect(first.status, JSON.stringify(first.body)).toBe(201);
    const id = first.body.data.attachment.id;
    expect((await uploadGuest(uploadId)).body.data.attachment.id).toBe(id);
    const two = await uploadGuest(); const three = await uploadGuest();
    expect(two.status).toBe(201); expect(three.status).toBe(201);
    expect((await uploadGuest()).body.code).toBe("ATTACHMENT_LIMIT");
    const body = { title: "Guest feedback", pageUrl: "https://guest.example.com/page", context: { viewport: { width: 1000, height: 800 } }, clientMutationId: "guest-issue", attachmentIds: [id] };
    expect((await guest("post", "/issues", "other-guest").send(body)).body.code).toBe("INVALID_ATTACHMENT");
    const created = await guest("post", "/issues").send(body); expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.issue.attachments.map(a => a.id)).toEqual([id]);
    expect((await guest("post", "/issues").send(body)).status).toBe(200);
    expect((await guest("post", "/issues", "other-guest").send(body)).status).toBe(409);
    expect((await guest("post", "/issues").send({ ...body, attachmentIds: [], clientMutationId: "without-files" })).status).toBe(201);
    expect((await guest("post", "/issues").send({ ...body, description: "x".repeat(66000) })).status).toBe(413);
    env.AUTH_RATE_LIMIT = true;
    try {
      for (let i=0;i<15;i++) expect((await guest("post", "/uploads")).status).toBe(400);
      expect((await guest("post", "/uploads")).status).toBe(429);
    } finally { env.AUTH_RATE_LIMIT = false; }
    await prisma.guestSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    expect((await uploadGuest()).status).toBe(401);
    await prisma.guestSession.update({ where: { id: session.id }, data: { revokedAt: null, expiresAt: new Date(Date.now()-1000) } });
    expect((await uploadGuest()).status).toBe(401);
    await prisma.guestSession.update({ where: { id: session.id }, data: { expiresAt: new Date(Date.now()+3600000) } });
    await prisma.guestAccessLink.update({ where: { id: link.id }, data: { revokedAt: new Date() } });
    expect((await uploadGuest()).status).toBe(401);
  });

  it("releases a removed guest image so its slot can be reused, and never revives it", async () => {
    const { owner, base, project, image } = await setup();
    const environment = (await owner.as("post", `${base}/environments`).send({ name: "Review", url: "https://guest.example.com" })).body.data.environment;
    const round = await prisma.reviewRound.create({ data: { projectId: project.id, environmentId: environment.id, name: "Review" } });
    const link = await prisma.guestAccessLink.create({ data: { reviewRoundId: round.id, tokenHash: hashToken("review-link"), expiresAt: new Date(Date.now()+3600000) } });
    for (const raw of ["pf_ws_test", "other-guest"]) await prisma.guestSession.create({ data: { guestLinkId: link.id, tokenHash: hashToken(raw), expiresAt: new Date(Date.now()+3600000) } });
    const guest = (method, path, auth = "pf_ws_test") => request(app)[method](`/api/v1/widget${path}`).set("Origin", "https://guest.example.com").set("Authorization", `Bearer ${auth}`);
    const uploadGuest = id => guest("post", "/uploads").field("clientUploadId", id).attach("file", image, "photo.jpg");
    const release = (id, auth) => guest("delete", `/uploads/${encodeURIComponent(id)}`, auth);

    const preflight = await request(app).options("/api/v1/widget/uploads/x").set("Origin", "https://guest.example.com");
    expect(preflight.headers["access-control-allow-methods"]).toContain("DELETE");
    expect((await release("anything", "invalid")).status).toBe(401);
    expect((await release("anything").set("Origin", "https://evil.example.com")).status).toBe(403);

    const ids = ["one", "two", "three"];
    const uploaded = [];
    for (const id of ids) uploaded.push((await uploadGuest(id)).body.data.attachment.id);
    expect((await uploadGuest("four")).body.code).toBe("ATTACHMENT_LIMIT");

    // Another session can't release this one's upload; its id simply matches nothing there.
    expect((await release("three", "other-guest")).body.data).toEqual({ released: true });
    expect((await uploadGuest("four")).body.code).toBe("ATTACHMENT_LIMIT");

    const released = await release("three");
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.data).toEqual({ released: true });
    expect((await release("three")).status).toBe(200);
    expect((await release("never-uploaded")).body.data).toEqual({ released: true });
    expect((await uploadGuest("four")).status).toBe(201);
    expect((await uploadGuest("three")).body.code).toBe("INVALID_ATTACHMENT");

    const body = { title: "Guest feedback", pageUrl: "https://guest.example.com/page", context: { viewport: { width: 1000, height: 800 } }, clientMutationId: "with-released" };
    expect((await guest("post", "/issues").send({ ...body, attachmentIds: [uploaded[2]] })).body.code).toBe("INVALID_ATTACHMENT");
    const created = await guest("post", "/issues").send({ ...body, clientMutationId: "with-kept", attachmentIds: [uploaded[0]] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await release("one")).body.code).toBe("ATTACHMENT_IN_USE");
    expect(await prisma.attachment.count({ where: { id: uploaded[0], deletedAt: null } })).toBe(1);
  });
});
