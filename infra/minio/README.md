# Local and CI MinIO

The official MinIO server and client container images are no longer publicly
available. This directory builds both binaries from upstream source; it does
not use a container mirror or download an unchecked executable.

## Pinned inputs

| Input | Pin |
| --- | --- |
| MinIO server | [RELEASE.2025-04-22T22-12-26Z](https://github.com/minio/minio/tree/f19c534b9f457773dcd043d977433e1a71525c3b), commit `f19c534b9f457773dcd043d977433e1a71525c3b` |
| Server archive SHA-256 | `ac3bc23e5d91981a89921800a931a59aad27146434f952e9a79076b919d8a661` |
| MinIO client | [RELEASE.2025-04-16T18-13-26Z](https://github.com/minio/mc/tree/1e78af443bf0443eb177f26421fe081f08d83dc5), commit `1e78af443bf0443eb177f26421fe081f08d83dc5` |
| Client archive SHA-256 | `703d2c20ed692c6d534f680276165fd11e006c273ec64a0c8e708b74d6176112` |
| Official Go builder | `golang:1.24.2-bookworm`, index digest `sha256:79390b5e5af9ee6e7b1173ee3eac7fadf6751a545297672916b59bfa0ecf6f71` |
| Official Alpine runtime | `alpine:3.21.3`, index digest `sha256:a8560b36e8b8210634f77d9f7f9efd7ffa463e380b75e2e74aff4511df3ef88c` |

These are the same server/client releases previously selected in Compose.
Archives come only from `codeload.github.com/minio/{minio,mc}` at full commit
IDs and must match the recorded checksums before extraction. Go dependencies
are pinned by upstream `go.mod`/`go.sum`, verified using `sum.golang.org` and
`go mod verify`, and built with `-mod=readonly`. The toolchain cannot silently
upgrade (`GOTOOLCHAIN=local`). Builds disable CGO, strip host paths/build IDs,
and supply fixed version metadata. The runtime includes both AGPL licenses.

The build is pinned per target architecture; it is not a claim that different
architectures produce identical binaries. Updating an input requires reviewing
the upstream commit and updating its corresponding checksum/digest here and
in the Dockerfile. Do not replace a failed checksum with a newly downloaded
value without investigating the source change.

## Local setup

Use Docker Desktop with Linux containers, or Docker Engine and Compose v2.17+.
Copy the root `.env.example` to `.env` only if you do not already have one.
The first source build needs internet access to Docker Hub's official base
images, GitHub codeload, `proxy.golang.org` and `sum.golang.org`, plus several
minutes and a few GB of build space/memory. Subsequent builds reuse Docker's
cache. A host Go installation is not required.

From the repository root:

```sh
docker compose up -d --build minio
docker compose run --rm minio-init
docker compose ps minio
```

The server becomes healthy before initialization starts. `init-bucket` creates
the configured `STORAGE_BUCKET` if absent and explicitly sets anonymous access
to `none`; it is safe to rerun. Both services use the same locally built image
and never attempt to pull a MinIO image. Server data stays in the existing
`miniodata` volume; no database command or volume reset is involved.

The API endpoint is `http://localhost:9000`; the console is
`http://localhost:9001`. Both ports bind to loopback only. Keep
`STORAGE_ACCESS_KEY_ID`/`STORAGE_SECRET_ACCESS_KEY` aligned with
`MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` if overriding the local defaults. The
defaults in `.env.example` and Compose are for development only. Production
continues to use a separately provisioned private R2 bucket and scoped keys.

To stop only the storage server without deleting records or volumes:

```sh
docker compose stop minio
```

## CI and live smoke test

CI builds this exact Dockerfile, starts a disposable server with CI-only
credentials, runs the same initializer against a separate private bucket, and
checks that anonymous access returns 403. It then executes
`test/attachments-s3.test.js` with `TEST_S3_ENDPOINT` set. That test creates a
random `pinforth-test-<UUID>` bucket and verifies private object upload,
download and retry-safe deletion before removing its bucket. CI verifies its
JSON report contains one passed test and zero skipped tests; infrastructure
failure fails the job. The server container is removed in an `always()` step.
No development volume or production storage credentials are used.

To run only the live storage test locally after initialization (PowerShell):

```powershell
$env:TEST_S3_ENDPOINT = 'http://127.0.0.1:9000'
# Set TEST_S3_ACCESS_KEY_ID / TEST_S3_SECRET_ACCESS_KEY if defaults were changed.
pnpm --filter @pinforth/api exec vitest run test/attachments-s3.test.js
Remove-Item Env:TEST_S3_ENDPOINT
```

The existing API test harness applies migrations only to its isolated test
database. The smoke test accepts only a loopback storage endpoint. Image build
or download failures must be fixed rather than bypassing the test.
