CREATE TYPE "CommentAuthorKind" AS ENUM ('MEMBER', 'GUEST');

ALTER TABLE "IssueComment"
    ADD COLUMN "authorKind" "CommentAuthorKind" NOT NULL DEFAULT 'MEMBER',
    ADD COLUMN "guestLinkId" UUID,
    ADD COLUMN "guestName" VARCHAR(160),
    ADD COLUMN "guestEmail" VARCHAR(320),
    ADD COLUMN "clientMutationId" VARCHAR(128),
    ADD CONSTRAINT "IssueComment_guest_author_check"
        CHECK ("authorKind" = 'MEMBER' OR ("authorId" IS NULL AND "visibility" = 'PUBLIC')),
    ADD CONSTRAINT "IssueComment_guestLinkId_fkey"
        FOREIGN KEY ("guestLinkId") REFERENCES "GuestAccessLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "IssueComment_guestLinkId_clientMutationId_key"
    ON "IssueComment"("guestLinkId", "clientMutationId");

CREATE INDEX "IssueComment_issueId_visibility_createdAt_idx"
    ON "IssueComment"("issueId", "visibility", "createdAt");
