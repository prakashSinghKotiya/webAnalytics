-- AlterTable
ALTER TABLE "HostingReview" ADD COLUMN IF NOT EXISTS "image" TEXT;

-- Backfill from extra->>'logoUrl'
UPDATE "HostingReview"
SET "image" = "extra"->>'logoUrl'
WHERE "image" IS NULL AND "extra"->>'logoUrl' IS NOT NULL;
