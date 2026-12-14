-- Durable Start (plan S1): additive, nullable or defaulted columns only.
ALTER TABLE "Job" ADD COLUMN "intakeKey" TEXT;
ALTER TABLE "Job" ADD COLUMN "enqueuedAt" TIMESTAMP(3);
ALTER TABLE "Job" ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Job" ADD COLUMN "destinationVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Job" ADD COLUMN "requestedModel" TEXT;

-- Jobs queued before this release are already in the queue: they are not the reconciler's to re-queue.
UPDATE "Job" SET "enqueuedAt" = "createdAt";

CREATE UNIQUE INDEX "Job_userId_intakeKey_key" ON "Job"("userId", "intakeKey");

CREATE TABLE "JobPhase" (
    "jobId" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobPhase_pkey" PRIMARY KEY ("jobId","phase","attempt")
);
ALTER TABLE "JobPhase" ADD CONSTRAINT "JobPhase_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;
