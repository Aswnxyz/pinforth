# Pinforth API Contract: Attachments and Evidence (v1)

**Status:** Backend implementation; frontend handover
**Version:** 1.0.0
**Base Path:** /api/v1
**Feature branch:** feat/attachments-api

## Endpoints

Let P = /organizations/:orgId/projects/:projectSlug.

| Method | Path | Input | Response |
| --- | --- | --- | --- |
| POST | P/issues/:number/attachments | multipart file, clientUploadId | 201 new / 200 replay; data.attachment |
| POST | P/uploads | multipart file, clientUploadId, purpose (ISSUE or VERIFICATION), optional issueNumber (required for VERIFICATION) | same |
| POST | /widget/uploads | multipart file, clientUploadId | same; pending image |
| DELETE | /widget/uploads/:clientUploadId | none | data.released |
| GET | P/attachments/:id | none | data.attachment with fileUrl, thumbnailUrl, linksExpireAt |
| DELETE | P/issues/:number/attachments/:id | none | data.deleted |
| GET | /attachment-files/:token | signed capability | safe streamed bytes |

Exactly one file part named file; fields can precede or follow it. Unknown/duplicate fields and additional files are rejected. Normal success envelope: {success:true,data:{attachment:...}}. Metadata includes id, projectId, issueId, verificationId, contentType, size (stored bytes), originalFilename, width, height, hasThumbnail, clientUploadId, createdAt, expiresAt. Storage keys and credentials are never serialized.

## Authentication and authorization

Member routes use existing cookie authentication and organization/project guards. Upload and removal require X-Pinforth-Expected-Actor matching the authenticated user; uploads require verified email. Issue creation with attachments also requires expected-actor binding. Members may attach files; only the uploader or OWNER/ADMIN may remove issue files, following comment permissions. Pending details are uploader-only. Bound issue and evidence details require project membership. All attachments remain agency-only except the submitting widget capability's upload acknowledgement; no new public issue/history access is added.

Widget upload uses the existing Bearer widget session and environment Origin checks, with no cookie authentication. Pending guest files are bound to the exact session, review link, review round, environment and project. Revoked/expired sessions, links and inactive rounds cannot upload or submit. A review invitation does not bypass staging authentication.

Signed delivery links are bearer capabilities valid for 300 seconds, minted only after authorization. Treat them as sensitive. The delivery endpoint rechecks deletion/expiry and current member authorization; it streams private storage bytes with no-store, nosniff, sandbox CSP and attachment disposition (including PDFs). Thumbnails are sanitized WebP. No public permanent object URL exists.

## Validation and limits

JPEG, PNG, WebP, PDF, MP4 and WebM only. Guests: images only. File content and filename extension must agree; browser MIME is ignored. Images/PDF: 10 MiB; videos: 50 MiB. Multipart processing is bounded to 50 MiB plus bounded fields; guest files to 10 MiB. Images decode at most 25 million pixels, are re-encoded without EXIF or input metadata, and receive a WebP thumbnail. Animated/multipage images are rejected. PDF header/trailer and video container structure/signatures are validated; these checks are not malware scanning. Original names are normalized to safe ASCII basenames for headers.

The API admits at most four concurrent multipart uploads per process (503 UPLOAD_BUSY with Retry-After on saturation).

At most 10 active files per issue and 10 per verification, enforced under database locks; widget submissions at most 3. Widget JSON remains 64 KiB; binaries always use multipart uploads. Pending uploads expire after 24 hours. A guest who removes an image releases it with DELETE /widget/uploads/:clientUploadId, addressed by the widget's own upload ID so an upload whose response never arrived can also be released. It marks an unconsumed upload of the same session for deletion, freeing its place among the three at once; an unknown ID succeeds, an upload being finalized returns 409 UPLOAD_IN_PROGRESS, and one already attached to an issue returns 409 ATTACHMENT_IN_USE. A released upload cannot be attached or revived. Rate limits apply before file processing: IP and authenticated uploader/project (guest session and review link).

## Ownership, idempotency and transactions

Pending member uploads declare purpose and optional intended issue (required for evidence). New issue uploads use ISSUE without issueNumber. Consume only unexpired READY pending IDs matching uploader, tenant, project, purpose and intended issue. Member issue creation accepts attachmentIds; verification accepts evidenceIds; widget issue creation accepts attachmentIds. Duplicate IDs are invalid. Consumption and issue/verification creation are atomic. Evidence belongs to the exact verification attempt, is immutable, and cannot be removed by the issue attachment endpoint or reopening.

clientUploadId is required, trimmed, max 128 characters. It is unique per project/uploader; identical original bytes, sanitized filename, purpose and target return the original record without another object. Different bytes or scope return 409 IDEMPOTENCY_KEY_REUSED. Concurrent in-flight retries return 409 UPLOAD_IN_PROGRESS; retry later with the same input. Deleted/expired IDs cannot be revived. Verification retry comparison includes sorted evidence IDs (omitted equals empty); widget retries include sorted attachment IDs and exact session ownership.

## Errors

400 VALIDATION_ERROR / INVALID_MULTIPART / INVALID_FILE / INVALID_ATTACHMENT; 401 UNAUTHORIZED; 403 FORBIDDEN; 404 NOT_FOUND; 409 AUTH_ACTOR_MISMATCH / IDEMPOTENCY_KEY_REUSED / UPLOAD_IN_PROGRESS / ATTACHMENT_LIMIT / ATTACHMENT_IN_USE / IMMUTABLE_EVIDENCE; 413 PAYLOAD_TOO_LARGE; 429 TOO_MANY_REQUESTS; 503 STORAGE_UNAVAILABLE / UPLOAD_BUSY. Existing verification and issue errors remain unchanged. Internal storage diagnostics are never returned.

Issue DELETE additionally returns 409 ISSUE_HAS_ATTACHMENT_HISTORY when attachments or intended uploads retain ownership/audit history. Upload retries after expiry or deletion return 400 INVALID_ATTACHMENT. Pending member uploads are capped at 30 per uploader/project and pending guest uploads at 3 per session/project, in addition to the final owner count limits. Every upload route shares a 120-request/IP/15-minute limit and a 30-request/member-or-review-link/project/15-minute limit; widget uploads also have a 15-request/session/15-minute limit.

## Storage and recovery

Private S3-compatible bucket, server-generated UUID keys; never use user paths. MinIO locally and R2 in production. Provision bucket privately before starting uploads. No anonymous policies or public R2 domain. API credentials need only object read/write/delete in this bucket. Configure storage endpoint, region, credentials, bucket and path-style mode; no production defaults for credentials. Test storage uses injected isolated fixtures, never production.

A durable UPLOADING intent is committed before writing objects. Object writes/finalization hold a row lock; cleanup skips locked rows. Failure retains a deletion intent, including thumbnail keys. Soft removal records actor/time before physical deletion. Cleanup retries object deletion, expires pending records and recovers abandoned upload intents in bounded batches. Deleted rows preserve idempotency/audit. Storage errors leave durable retry work; no successful metadata points to a failed write. Cleanup never removes consumed evidence. Issues with attachment history cannot be hard-deleted.

Run pnpm --filter @pinforth/api attachments:cleanup on a development terminal or production scheduler every five minutes. Each run handles up to 100 rows; overlap is safe. Monitor failures and rerun until backlog clears. Pending retention is 24 hours; abandoned writes have a 15-minute grace. Local setup: docker compose up -d --build minio, then docker compose run --rm minio-init. Both services use the same image built from checksum-verified pinned upstream source, with no dependency on withdrawn MinIO container images. See [MinIO setup and source pins](../../infra/minio/README.md). Configure .env and apply additive migrations explicitly to the desired database. Tests migrate only the isolated test database.

## Frontend and widget handover (Steps 4-5)

Generate a stable clientUploadId per selected file; send file with FormData (let the browser set the boundary). Include credentials and expected actor for member writes, or widget Bearer capability. Upload first, retain returned IDs, then submit attachmentIds/evidenceIds with the existing JSON action. Uploads do not themselves create issues or verification decisions. Retry uncertain uploads with identical ID and bytes; surface conflicts/count/expiry errors. Request fresh authorized details when links expire; never persist signed URLs as permanent evidence references. Evidence becomes read-only after submission. Keep issue creation working with omitted IDs. Do not send storage keys, binary JSON/base64, guest tokens in URLs, or attachments in approval snapshots/public approval responses.

## Environment and local verification

| Variable | Local value / production guidance |
| --- | --- |
| STORAGE_ENDPOINT | http://localhost:9000; R2: https://ACCOUNT_ID.r2.cloudflarestorage.com |
| STORAGE_REGION | us-east-1 locally; auto for R2 |
| STORAGE_BUCKET | pinforth-attachments; provision privately |
| STORAGE_ACCESS_KEY_ID / STORAGE_SECRET_ACCESS_KEY | Local MinIO credentials in .env.example; scoped R2 object credentials in production |
| STORAGE_FORCE_PATH_STYLE | true locally; false for R2 |
| ATTACHMENT_SIGNING_SECRET | Independent random secret, 32+ characters; rotate to invalidate outstanding links |
| API_PUBLIC_URL | http://localhost:4000 locally; HTTPS API origin in production |

Storage configuration is all-or-none. With no storage configuration, development can run unrelated features but uploads fail with STORAGE_UNAVAILABLE. Production requires HTTPS and explicit non-placeholder configuration. Rate limits use existing AUTH_RATE_LIMIT and TRUST_PROXY settings; the current in-memory limiter assumes one API process. Use a shared rate-limit store before scaling across processes.

Run shared build and isolated tests with pnpm build:shared and pnpm --filter @pinforth/api test. For a live local MinIO round-trip, set TEST_S3_ENDPOINT=http://localhost:9000 (and optionally TEST_S3_ACCESS_KEY_ID / TEST_S3_SECRET_ACCESS_KEY), then run pnpm --filter @pinforth/api exec vitest run test/attachments-s3.test.js. The smoke test accepts loopback only, creates a random private test bucket, verifies anonymous denial and object round-trip/deletion, and deletes that bucket. Default integration tests inject private in-memory fixtures and never contact object storage.

Apply the additive migration with pnpm --filter @pinforth/api exec prisma migrate deploy only after explicitly setting DATABASE_URL to the intended database. No reset is needed.

Widget upload acknowledgements contain metadata, not download links. Use local selected-file previews in Step 5. Agency-only attachments and evidence must stay out of client approval screens. Image metadata stripping applies only to images; PDF/video content can retain their own embedded metadata. Container validation does not certify playable media or scan for malware.

### Automatic selected-area screenshots

The widget refuses automatic capture when the bounds of a visible embedded document (an iframe, `object` or `embed`) in the page scan overlap the capture area, regardless of its origin. It does not inspect embedded documents. Manual images and reports without images remain available.

A selected-area widget screenshot is an optional PNG attachment of the picked element's actual visible browser pixels. It is captured only after the reviewer clicks **Capture selected area** and grants tab capture in the browser, stays in the reviewer’s browser until Send, and counts toward the existing three-image limit. The browser initially grants a tab capture stream; Pinforth validates the source, applies native browser Region Capture to the selected element, extracts exactly one successfully cropped frame, and immediately stops every track. It neither reads, configures nor resets host-page Capture Handle settings. The widget uses the existing guest upload endpoint and the same upload and report IDs on unchanged retries. The preview states that the image came from visible pixels and warns on partial captures where the selected element exceeds the visible viewport; reviewers can remove or retake it, attach a manual image, or send without the screenshot. Detectable private, form, editable and text-security content blocks capture rather than being masked or approximated, with whole `data-pinforth-private` subtrees protected through composed content (DOM children, open shadow roots, slots, `display: contents` wrappers, positioned/fixed descendants of off-crop ancestors, and generated pseudo-elements on protected elements). Capture is revalidated before prompting, after permission, before cropping, before frame extraction and after extraction before acceptance; layout or relevant protected-content changes discard the frame, and an exhausted safety scan budget refuses capture. Closed shadow content is captured only as visible pixels; hidden DOM content and elements not visibly rendered are never reconstructed. Unsupported browsers, insecure contexts, denied permissions, wrong capture sources and changed pages show an explanation and leave manual attachment available. Manual image uploads and server validation follow the existing workflow. See [widget capture and privacy](../../packages/widget/README.md#selected-area-screenshots).
