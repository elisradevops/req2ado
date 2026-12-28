-- The lasting review record (owner decision 2026-12-28): who decided what, kept after the job is deleted. No relation to Job.
CREATE TABLE "ReviewLog" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "jobId" TEXT NOT NULL,
    "ownerId" TEXT,
    "fileName" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "areaPath" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userName" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "localId" TEXT,
    "itemTitle" TEXT,
    "customerId" TEXT,
    "decision" TEXT NOT NULL,
    "reviewed" BOOLEAN,
    "adoId" INTEGER,
    CONSTRAINT "ReviewLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ReviewLog_jobId_idx" ON "ReviewLog"("jobId");
CREATE INDEX "ReviewLog_ownerId_at_idx" ON "ReviewLog"("ownerId", "at");
