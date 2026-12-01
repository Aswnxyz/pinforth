# Source-only MinIO replacement for the withdrawn upstream container images.
# Keep source commits, archive checksums and official base image digests pinned.
FROM golang:1.24.2-bookworm@sha256:79390b5e5af9ee6e7b1173ee3eac7fadf6751a545297672916b59bfa0ecf6f71 AS build

ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOSUMDB=sum.golang.org GOPROXY=https://proxy.golang.org
WORKDIR /src

# MinIO RELEASE.2025-04-22T22-12-26Z; mc RELEASE.2025-04-16T18-13-26Z.
RUN curl --fail --location --retry 3 --connect-timeout 15 --max-time 300 \
      https://codeload.github.com/minio/minio/tar.gz/f19c534b9f457773dcd043d977433e1a71525c3b -o minio.tar.gz \
    && echo "ac3bc23e5d91981a89921800a931a59aad27146434f952e9a79076b919d8a661  minio.tar.gz" | sha256sum --check --strict \
    && curl --fail --location --retry 3 --connect-timeout 15 --max-time 300 \
      https://codeload.github.com/minio/mc/tar.gz/1e78af443bf0443eb177f26421fe081f08d83dc5 -o mc.tar.gz \
    && echo "703d2c20ed692c6d534f680276165fd11e006c273ec64a0c8e708b74d6176112  mc.tar.gz" | sha256sum --check --strict \
    && mkdir minio mc /out \
    && tar -xzf minio.tar.gz --strip-components=1 -C minio \
    && tar -xzf mc.tar.gz --strip-components=1 -C mc \
    && rm minio.tar.gz mc.tar.gz

WORKDIR /src/minio
RUN go mod download && go mod verify \
    && go build -mod=readonly -p 2 -trimpath -buildvcs=false \
      -ldflags="-s -w -buildid= -X github.com/minio/minio/cmd.Version=2025-04-22T22:12:26Z -X github.com/minio/minio/cmd.ReleaseTag=RELEASE.2025-04-22T22-12-26Z -X github.com/minio/minio/cmd.CommitID=f19c534b9f457773dcd043d977433e1a71525c3b -X github.com/minio/minio/cmd.ShortCommitID=f19c534b9f45" \
      -o /out/minio .

WORKDIR /src/mc
RUN go mod download && go mod verify \
    && go build -mod=readonly -p 2 -trimpath -buildvcs=false \
      -ldflags="-s -w -buildid= -X github.com/minio/mc/cmd.Version=2025-04-16T18:13:26Z -X github.com/minio/mc/cmd.ReleaseTag=RELEASE.2025-04-16T18-13-26Z -X github.com/minio/mc/cmd.CommitID=1e78af443bf0443eb177f26421fe081f08d83dc5 -X github.com/minio/mc/cmd.ShortCommitID=1e78af443bf0" \
      -o /out/mc .

FROM alpine:3.21.3@sha256:a8560b36e8b8210634f77d9f7f9efd7ffa463e380b75e2e74aff4511df3ef88c
LABEL org.opencontainers.image.source="https://github.com/minio/minio" \
      org.opencontainers.image.revision="f19c534b9f457773dcd043d977433e1a71525c3b" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/minio /out/mc /usr/local/bin/
COPY --from=build /src/minio/LICENSE /usr/share/licenses/minio/LICENSE
COPY --from=build /src/mc/LICENSE /usr/share/licenses/mc/LICENSE
COPY --chmod=755 init-bucket.sh /usr/local/bin/init-bucket
EXPOSE 9000 9001
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 \
  CMD wget -q -O /dev/null http://127.0.0.1:9000/minio/health/ready || exit 1
ENTRYPOINT ["minio"]
CMD ["server", "/data", "--console-address", ":9001"]
