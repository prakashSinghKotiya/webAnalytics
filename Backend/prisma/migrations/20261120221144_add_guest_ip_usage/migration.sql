-- AlterTable
ALTER TABLE "OTP" ALTER COLUMN "expiresAt" SET DEFAULT (now() + interval '10 minutes');

-- AlterTable
ALTER TABLE "Session" ALTER COLUMN "expiresAt" SET DEFAULT (now() + interval '7 days');

-- CreateTable
CREATE TABLE "GuestIpUsage" (
    "id" SERIAL NOT NULL,
    "ipAddress" VARCHAR(45) NOT NULL,
    "day" VARCHAR(10) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuestIpUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GuestIpUsage_expiresAt_idx" ON "GuestIpUsage"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "GuestIpUsage_ipAddress_day_key" ON "GuestIpUsage"("ipAddress", "day");
