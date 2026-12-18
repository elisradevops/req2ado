-- Administrators picked in the app (owner 2026-12-18): everyone who has signed in, with an administrator flag, and a record of each change.
-- Additive only. The user list starts from the sessions already stored, so people who signed in before this release can be picked at once.
CREATE TABLE "AppUser" (
    "userId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "email" TEXT,
    "isAdmin" BOOLEAN NOT NULL DEFAULT false,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSignInAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppUser_pkey" PRIMARY KEY ("userId")
);

CREATE TABLE "AdminChange" (
    "id" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "via" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminChange_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AdminChange_targetUserId_idx" ON "AdminChange"("targetUserId");

-- One row per person: the name and email of their latest session, their first and latest sign-in.
INSERT INTO "AppUser" ("userId", "displayName", "email", "firstSeenAt", "lastSignInAt")
SELECT latest."userId", latest."displayName", latest."email", span."firstSeenAt", span."lastSignInAt"
FROM (
    SELECT DISTINCT ON ("userId") "userId", "displayName", "email"
    FROM "Session"
    ORDER BY "userId", "createdAt" DESC
) AS latest
JOIN (
    SELECT "userId", MIN("createdAt") AS "firstSeenAt", MAX("createdAt") AS "lastSignInAt"
    FROM "Session"
    GROUP BY "userId"
) AS span ON span."userId" = latest."userId";
