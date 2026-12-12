-- CreateTable
CREATE TABLE "MonthlyUptimeStat" (
    "id" SERIAL NOT NULL,
    "monitorId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "year" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "totalChecks" INTEGER NOT NULL DEFAULT 0,
    "upChecks" INTEGER NOT NULL DEFAULT 0,
    "degradedChecks" INTEGER NOT NULL DEFAULT 0,
    "downChecks" INTEGER NOT NULL DEFAULT 0,
    "responseTimeSumMs" BIGINT NOT NULL DEFAULT 0,
    "responseTimeCount" INTEGER NOT NULL DEFAULT 0,
    "minResponseTime" DOUBLE PRECISION,
    "maxResponseTime" DOUBLE PRECISION,
    "ttfbSumMs" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "ttfbCount" INTEGER NOT NULL DEFAULT 0,
    "dnsSumMs" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "dnsCount" INTEGER NOT NULL DEFAULT 0,
    "incidentCount" INTEGER NOT NULL DEFAULT 0,
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MonthlyUptimeStat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UptimeStatsCursor" (
    "monitorId" INTEGER NOT NULL,
    "aggregatedUntil" TIMESTAMP(3) NOT NULL,
    "lastStatus" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UptimeStatsCursor_pkey" PRIMARY KEY ("monitorId")
);

-- CreateIndex
CREATE INDEX "MonthlyUptimeStat_userId_year_month_idx" ON "MonthlyUptimeStat"("userId", "year", "month");

-- CreateIndex
CREATE UNIQUE INDEX "MonthlyUptimeStat_monitorId_year_month_key" ON "MonthlyUptimeStat"("monitorId", "year", "month");

-- AddForeignKey
ALTER TABLE "MonthlyUptimeStat" ADD CONSTRAINT "MonthlyUptimeStat_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "UptimeMonitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MonthlyUptimeStat" ADD CONSTRAINT "MonthlyUptimeStat_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UptimeStatsCursor" ADD CONSTRAINT "UptimeStatsCursor_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "UptimeMonitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
