-- The organisation knowledge base beside each user's own (owner decisions 2026-12-15): a knowledge-base file or batch belongs to a scope,
-- the user's own (their user id, so every existing row keeps its meaning) or the organisation's ("org:<hash>"). userId stays who added it.
ALTER TABLE "IngestedDocument" ADD COLUMN "scopeKey" TEXT;
UPDATE "IngestedDocument" SET "scopeKey" = "userId" WHERE "scopeKey" IS NULL;
ALTER TABLE "IngestedDocument" ALTER COLUMN "scopeKey" SET NOT NULL;
DROP INDEX "IngestedDocument_userId_driveItemId_key";
CREATE UNIQUE INDEX "IngestedDocument_scopeKey_driveItemId_key" ON "IngestedDocument"("scopeKey", "driveItemId");

ALTER TABLE "KbIngestBatch" ADD COLUMN "scopeKey" TEXT;
UPDATE "KbIngestBatch" SET "scopeKey" = "userId" WHERE "scopeKey" IS NULL;
ALTER TABLE "KbIngestBatch" ALTER COLUMN "scopeKey" SET NOT NULL;
CREATE INDEX "KbIngestBatch_scopeKey_createdAt_idx" ON "KbIngestBatch"("scopeKey", "createdAt");
