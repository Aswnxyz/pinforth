import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAttachmentDetails,
  isAttachment,
  removeIssueFile,
  uploadIssueFile,
  uploadPendingFile,
} from "@/lib/attachments/api";
import { checkFile, kindOfName, namePastedFile, uploadErrorMessage } from "@/lib/attachments/attachment-values";
import { isVerification } from "@/lib/issues/verification-api";
import type { ActivityEntry } from "@/lib/issues/comments-api";
import { describeActivity } from "@/lib/issues/timeline";

/** Pins the web side of docs/contracts/attachments-v1.md. */

const ORG = "57c5dac9-50f1-4ff3-b0e4-4c9ec25cb761";
const ACTOR = "a8db7d04-35bf-4ff0-aa24-f111d5749a45";
const FILE_ID = "6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aaaa";
const MB = 1024 * 1024;

const attachment = (over = {}) => ({
  id: FILE_ID, projectId: "ec76433c-8aa7-49a9-8cd1-662458b73026", issueId: null, verificationId: null,
  contentType: "image/png", size: 2048, originalFilename: "shot.png", width: 800, height: 600, hasThumbnail: true,
  clientUploadId: "u-1", createdAt: "2026-12-02T10:00:00.000Z", expiresAt: "2026-12-03T10:00:00.000Z", ...over,
});

/** Records what an upload sent and answers with a canned response. */
class FakeXHR {
  static responses: Array<{ status: number; body: unknown }> = [];
  static sent: Array<{ url: string; headers: Record<string, string>; form: FormData; credentials: boolean }> = [];
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  withCredentials = false;
  responseType = "";
  status = 0;
  responseText = "";
  private url = "";
  private headers: Record<string, string> = {};
  open(_method: string, url: string) { this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(form: FormData) {
    FakeXHR.sent.push({ url: this.url, headers: this.headers, form, credentials: this.withCredentials });
    const next = FakeXHR.responses.shift();
    queueMicrotask(() => {
      if (!next) return this.onerror?.();
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
      this.status = next.status;
      this.responseText = JSON.stringify(next.body);
      this.onload?.();
    });
  }
}

function stubXHR(...responses: typeof FakeXHR.responses) {
  FakeXHR.responses = [...responses];
  FakeXHR.sent = [];
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
}

function stubFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const png = () => new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

describe("choosing files", () => {
  it("accepts the contract's types by extension and refuses the rest", () => {
    expect(kindOfName("Shot.PNG")).toBe("image");
    expect(kindOfName("report.pdf")).toBe("document");
    expect(kindOfName("demo.webm")).toBe("video");
    expect(kindOfName("anim.gif")).toBeNull();
    expect(checkFile({ name: "anim.gif", size: 10 })).toMatch(/Only JPEG/);
  });

  it("applies the size limit for each kind", () => {
    expect(checkFile({ name: "a.png", size: 10 * MB })).toBeNull();
    expect(checkFile({ name: "a.png", size: 10 * MB + 1 })).toMatch(/up to 10\.0 MB/);
    expect(checkFile({ name: "a.mp4", size: 50 * MB })).toBeNull();
    expect(checkFile({ name: "a.mp4", size: 50 * MB + 1 })).toMatch(/up to 50\.0 MB/);
    expect(checkFile({ name: "a.pdf", size: 0 })).toBe("This file is empty.");
  });

  it("names a pasted screenshot so the API accepts it", () => {
    const pasted = namePastedFile(new File([new Uint8Array([1])], "", { type: "image/png" }), new Date("2026-12-02T10:11:12Z"));
    expect(pasted.name).toBe("pasted-2026-12-02-10-11-12.png");
    expect(namePastedFile(png()).name).toBe("shot.png");
  });

  it("explains refusals in plain words", () => {
    expect(uploadErrorMessage("INVALID_FILE", "x")).toMatch(/couldn’t be read as the type its name says/);
    expect(uploadErrorMessage("ATTACHMENT_LIMIT", "x")).toMatch(/limit of 10/);
    expect(uploadErrorMessage(null, "fallback")).toBe("fallback");
  });
});

describe("uploading", () => {
  it("sends one file with its id, the actor and cookies, and reports progress", async () => {
    stubXHR({ status: 201, body: { success: true, data: { attachment: attachment({ issueId: "ec76433c-8aa7-49a9-8cd1-662458b7aaaa", expiresAt: null }) } } });
    const progress: number[] = [];
    const outcome = await uploadIssueFile(ORG, "site", 12, png(), "u-1", ACTOR, (fraction) => progress.push(fraction));
    expect(outcome.status).toBe("success");
    const [sent] = FakeXHR.sent;
    expect(sent.url).toMatch(new RegExp(`/organizations/${ORG}/projects/site/issues/12/attachments$`));
    expect(sent.headers["X-Pinforth-Expected-Actor"]).toBe(ACTOR);
    expect(sent.credentials).toBe(true);
    expect(sent.form.get("clientUploadId")).toBe("u-1");
    expect((sent.form.get("file") as File).name).toBe("shot.png");
    expect([...sent.form.keys()]).toEqual(["clientUploadId", "file"]);
    expect(progress).toEqual([0.5]);
  });

  it("holds evidence for a named issue", async () => {
    stubXHR({ status: 201, body: { success: true, data: { attachment: attachment() } } });
    await uploadPendingFile(ORG, "site", { purpose: "VERIFICATION", issueNumber: 7 }, png(), "u-2", ACTOR, () => {});
    const [sent] = FakeXHR.sent;
    expect(sent.url).toMatch(/\/projects\/site\/uploads$/);
    expect(sent.form.get("purpose")).toBe("VERIFICATION");
    expect(sent.form.get("issueNumber")).toBe("7");
  });

  it("refreshes an expired session once and resends the same bytes and id", async () => {
    stubXHR({ status: 401, body: { success: false } }, { status: 200, body: { success: true, data: { attachment: attachment() } } });
    stubFetch({ success: true }, 200);
    expect((await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u-3", ACTOR, () => {})).status).toBe("success");
    expect(FakeXHR.sent.map((row) => row.form.get("clientUploadId"))).toEqual(["u-3", "u-3"]);
  });

  it("tells a resend-worthy answer from a refusal", async () => {
    stubXHR({ status: 409, body: { success: false, code: "UPLOAD_IN_PROGRESS", message: "busy" } });
    expect(await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).toMatchObject({ status: "retry", afterMs: 3000 });
    stubXHR({ status: 503, body: { success: false, code: "UPLOAD_BUSY", message: "busy" } });
    expect(await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).toMatchObject({ status: "retry", afterMs: 5000 });
    stubXHR();
    expect(await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).toMatchObject({ status: "retry", afterMs: 0 });
    stubXHR({ status: 400, body: { success: false, code: "INVALID_FILE", message: "bad" } });
    expect(await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).toMatchObject({ status: "rejected", code: "INVALID_FILE" });
    stubXHR({ status: 413, body: { success: false, code: "PAYLOAD_TOO_LARGE", message: "big" } });
    expect((await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).status).toBe("rejected");
    stubXHR({ status: 409, body: { success: false, code: "ATTACHMENT_LIMIT", message: "full" } });
    expect(await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).toMatchObject({ status: "conflict", code: "ATTACHMENT_LIMIT" });
  });

  it("never treats a malformed success as uploaded", async () => {
    stubXHR({ status: 201, body: { success: true, data: { attachment: { id: FILE_ID } } } });
    expect((await uploadPendingFile(ORG, "site", { purpose: "ISSUE" }, png(), "u", ACTOR, () => {})).status).toBe("retry");
  });
});

describe("reading and removing", () => {
  it("reads details with their short-lived links", async () => {
    const calls = stubFetch({ success: true, data: { attachment: {
      ...attachment(), fileUrl: "http://api/f/x", thumbnailUrl: "http://api/f/t", linksExpireAt: "2026-12-02T10:05:00.000Z",
    } } });
    expect(await getAttachmentDetails(ORG, "site", FILE_ID)).toMatchObject({ status: "success", data: { fileUrl: "http://api/f/x" } });
    expect(calls[0].url).toMatch(new RegExp(`/projects/site/attachments/${FILE_ID}$`));
  });

  it("removes an issue file as the signed-in actor", async () => {
    const calls = stubFetch({ success: true, data: { deleted: true } });
    expect((await removeIssueFile(ORG, "site", 12, FILE_ID, ACTOR)).status).toBe("success");
    expect(calls[0].init.method).toBe("DELETE");
    expect(new Headers(calls[0].init.headers).get("X-Pinforth-Expected-Actor")).toBe(ACTOR);
    stubFetch({ success: false, code: "IMMUTABLE_EVIDENCE", message: "no" }, 409);
    expect(await removeIssueFile(ORG, "site", 12, FILE_ID, ACTOR)).toMatchObject({ status: "conflict", code: "IMMUTABLE_EVIDENCE" });
  });
});

describe("where files show up", () => {
  it("accepts a test's evidence and refuses a malformed one", () => {
    const verification = {
      id: "v-1", issueId: "i-1", fixSubmissionId: "f-1",
      deployment: { id: "d-1", label: "v1", environmentId: "e-1", createdAt: "2026-12-02T10:00:00.000Z" },
      verifiedBy: null, result: "PASS", note: null, selfVerified: false, createdAt: "2026-12-02T10:00:00.000Z",
    };
    expect(isVerification(verification)).toBe(true);
    expect(isVerification({ ...verification, evidence: [attachment({ verificationId: "6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1bbbb" })] })).toBe(true);
    expect(isVerification({ ...verification, evidence: [{ id: "x" }] })).toBe(false);
    expect(isAttachment(attachment({ contentType: "image/gif" }))).toBe(false);
  });

  it("describes file events in the timeline", () => {
    const entry = (activityType: string, newValue: unknown): ActivityEntry =>
      ({ id: "a", type: "ACTIVITY", activityType, actor: null, oldValue: null, newValue, createdAt: "2026-12-02T10:00:00.000Z" }) as ActivityEntry;
    expect(describeActivity(entry("ATTACHMENT_ADDED", { attachmentId: FILE_ID, originalFilename: "shot.png" }))).toBe("added the file “shot.png”");
    expect(describeActivity(entry("ATTACHMENT_REMOVED", { attachmentId: FILE_ID, originalFilename: "shot.png" }))).toBe("removed the file “shot.png”");
    expect(describeActivity(entry("ATTACHMENT_ADDED", null))).toBe("added a file");
  });
});
