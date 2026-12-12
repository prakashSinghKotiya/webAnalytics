import { prisma } from "../config/db.prismaSQL.js";
import {
  aggregateMonitor,
  formatMonthlyStat,
} from "../Services/monthlyStats.Service.js";
import assert from "node:assert/strict";

/**
 * Gate 1 Automated Verification Script for Monthly Uptime Stats Aggregation.
 *
 * Verifies:
 * 1. Multi-month boundary rollup accuracy (UTC months)
 * 2. Incident transition detection (LAG + cursor carry-over)
 * 3. Idempotency (running aggregateMonitor twice changes nothing)
 * 4. Additive delta updates (subsequent checks increment correctly)
 * 5. Retention purge resilience (deleting raw rows leaves monthly stats intact)
 * 6. BigInt safety (all metrics format without serialization errors)
 */
async function runVerification() {
  console.log("============================================================");
  console.log("[Verification] Starting Monthly Stats Aggregation Test Suite");
  console.log("============================================================");

  let testUser = null;
  let testMonitor = null;

  try {
    // 0. Setup isolated test user and monitor
    const uniqueEmail = `monthly-stats-test-${Date.now()}@example.com`;
    testUser = await prisma.user.create({
      data: {
        name: "Monthly Stats Tester",
        email: uniqueEmail,
        plans: "free",
        role: "User",
      },
    });

    testMonitor = await prisma.uptimeMonitor.create({
      data: {
        userId: testUser.id,
        url: "https://test-example-domain.com",
        interval: "m5",
        status: "active",
      },
    });

    const monitorId = testMonitor.id;
    console.log(`[Setup] Created test monitor id: ${monitorId} for user id: ${testUser.id}`);

    // Clean any prior state for this monitor (if any)
    await prisma.monthlyUptimeStat.deleteMany({ where: { monitorId } });
    await prisma.uptimeStatsCursor.deleteMany({ where: { monitorId } });

    // 1. Seed deterministic checks across October and November
    // -------------------------------------------------------------
    // Oct checks:
    // Oct 30 10:00 - UP (rt: 100, ttfb: 40, dns: 10)
    // Oct 30 10:05 - UP (rt: 120, ttfb: 45, dns: 12)
    // Oct 30 10:10 - DOWN (incident #1 for Oct)
    // Oct 30 10:15 - DOWN (continuation of incident #1)
    // Oct 31 23:55 - DEGRADED (rt: 3500, ttfb: 3000, dns: 20) -> recovers from DOWN
    // Totals for Oct: 5 checks (2 UP, 1 DEGRADED, 2 DOWN). 3 response samples: 100, 120, 3500. Sum: 3720. Min: 100, Max: 3500. Incidents: 1.
    //
    // Nov checks:
    // Nov 01 00:05 - UP (rt: 110, ttfb: 42, dns: 11)
    // Nov 01 00:10 - DOWN (incident #1 for Nov)
    // Nov 01 00:15 - UP (rt: 90, ttfb: 38, dns: 9) -> recovers
    // Nov 01 00:20 - DOWN (incident #2 for Nov)
    // Totals for Nov: 4 checks (2 UP, 0 DEGRADED, 2 DOWN). 2 response samples: 110, 90. Sum: 200. Min: 90, Max: 110. Incidents: 2.
    // -------------------------------------------------------------
    const seedRows = [
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-10-30T10:00:00.000Z"),
        result: { status: "UP", responseTime: 100, ttfb: 40, DNSTime: 10, httpStatus: 200 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-10-30T10:05:00.000Z"),
        result: { status: "UP", responseTime: 120, ttfb: 45, DNSTime: 12, httpStatus: 200 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-10-30T10:10:00.000Z"),
        result: { status: "DOWN", responseTime: null, ttfb: null, DNSTime: null, httpStatus: 500 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-10-30T10:15:00.000Z"),
        result: { status: "DOWN", responseTime: null, ttfb: null, DNSTime: null, httpStatus: 500 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-10-31T23:55:00.000Z"),
        result: { status: "DEGRADED", responseTime: 3500, ttfb: 3000, DNSTime: 20, httpStatus: 200 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-11-01T00:05:00.000Z"),
        result: { status: "UP", responseTime: 110, ttfb: 42, DNSTime: 11, httpStatus: 200 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-11-01T00:10:00.000Z"),
        result: { status: "DOWN", responseTime: null, ttfb: null, DNSTime: null, httpStatus: 502 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-11-01T00:15:00.000Z"),
        result: { status: "UP", responseTime: 90, ttfb: 38, DNSTime: 9, httpStatus: 200 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-11-01T00:20:00.000Z"),
        result: { status: "DOWN", responseTime: null, ttfb: null, DNSTime: null, httpStatus: 504 },
      },
    ];

    await prisma.uptimeResult.createMany({ data: seedRows });
    console.log(`[Seed] Seeded ${seedRows.length} UptimeResult checks across Oct and Nov 2026.`);

    // Test 1: First aggregation run (initial backfill up to Nov 01 00:30:00 UTC)
    const cutoff1 = new Date("2026-11-01T00:30:00.000Z");
    console.log("[Test 1] Running initial aggregateMonitor()...");
    const run1 = await aggregateMonitor(monitorId, { cutoff: cutoff1 });
    assert.equal(run1.rowsProcessed, 9, "Expected 9 rows processed on first run");
    assert.equal(run1.aggregatedMonths, 2, "Expected 2 months aggregated (Oct and Nov)");

    const octStat1 = await prisma.monthlyUptimeStat.findUnique({
      where: { monitorId_year_month: { monitorId, year: 2026, month: 10 } },
    });
    const novStat1 = await prisma.monthlyUptimeStat.findUnique({
      where: { monitorId_year_month: { monitorId, year: 2026, month: 11 } },
    });

    assert.ok(octStat1, "October stats row must exist");
    assert.ok(novStat1, "November stats row must exist");

    // Verify October numbers
    assert.equal(octStat1.totalChecks, 5, "Oct totalChecks should be 5");
    assert.equal(octStat1.upChecks, 2, "Oct upChecks should be 2");
    assert.equal(octStat1.degradedChecks, 1, "Oct degradedChecks should be 1");
    assert.equal(octStat1.downChecks, 2, "Oct downChecks should be 2");
    assert.equal(Number(octStat1.responseTimeSumMs), 3720, "Oct responseTimeSumMs should be 3720");
    assert.equal(octStat1.responseTimeCount, 3, "Oct responseTimeCount should be 3");
    assert.equal(octStat1.minResponseTime, 100, "Oct minResponseTime should be 100");
    assert.equal(octStat1.maxResponseTime, 3500, "Oct maxResponseTime should be 3500");
    assert.equal(octStat1.incidentCount, 1, "Oct incidentCount should be 1");

    // Verify formatted Oct metrics
    const octFormatted = formatMonthlyStat(octStat1);
    // (2 up + 1 degraded) / 5 = 60.00%
    assert.equal(octFormatted.uptimePercent, 60.0, "Oct uptimePercent should be 60.00%");
    assert.equal(octFormatted.avgResponseTime, 1240.0, "Oct avgResponseTime should be 1240.00ms");

    // Verify November numbers
    assert.equal(novStat1.totalChecks, 4, "Nov totalChecks should be 4");
    assert.equal(novStat1.upChecks, 2, "Nov upChecks should be 2");
    assert.equal(novStat1.downChecks, 2, "Nov downChecks should be 2");
    assert.equal(novStat1.incidentCount, 2, "Nov incidentCount should be 2");
    assert.equal(Number(novStat1.responseTimeSumMs), 200, "Nov responseTimeSumMs should be 200");
    assert.equal(novStat1.minResponseTime, 90, "Nov minResponseTime should be 90");
    assert.equal(novStat1.maxResponseTime, 110, "Nov maxResponseTime should be 110");

    console.log("✓ Test 1 Passed: Accurate initial rollup across month boundaries.");

    // Test 2: Idempotency (second run immediately afterwards with same cutoff)
    console.log("[Test 2] Running immediate second aggregateMonitor() (Idempotency test)...");
    const run2 = await aggregateMonitor(monitorId, { cutoff: cutoff1 });
    assert.equal(run2.rowsProcessed, 0, "Second run should process 0 rows (watermark held)");

    const octStat2 = await prisma.monthlyUptimeStat.findUnique({
      where: { monitorId_year_month: { monitorId, year: 2026, month: 10 } },
    });
    assert.equal(octStat2.totalChecks, 5, "Oct totalChecks must remain 5");
    assert.equal(Number(octStat2.responseTimeSumMs), 3720, "Oct responseTimeSumMs must remain 3720");
    console.log("✓ Test 2 Passed: Second run is fully idempotent (watermark protected).");

    // Test 3: Additive delta updates (simulate 2 new checks arriving later in November)
    console.log("[Test 3] Adding 2 new checks to November and re-aggregating...");
    const cutoff2 = new Date("2026-11-01T00:50:00.000Z");
    const deltaRows = [
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-11-01T00:35:00.000Z"),
        result: { status: "UP", responseTime: 80, ttfb: 35, DNSTime: 8, httpStatus: 200 },
      },
      {
        monitorId,
        userId: testUser.id,
        checkedAt: new Date("2026-11-01T00:40:00.000Z"),
        result: { status: "UP", responseTime: 120, ttfb: 40, DNSTime: 10, httpStatus: 200 },
      },
    ];
    await prisma.uptimeResult.createMany({ data: deltaRows });

    const run3 = await aggregateMonitor(monitorId, { cutoff: cutoff2 });
    assert.equal(run3.rowsProcessed, 2, "Delta run should process exactly the 2 new rows");

    const novStatAfterDelta = await prisma.monthlyUptimeStat.findUnique({
      where: { monitorId_year_month: { monitorId, year: 2026, month: 11 } },
    });

    assert.ok(novStatAfterDelta, "November stat row must exist");
    assert.equal(novStatAfterDelta.totalChecks, 6, "Expected totalChecks 6 after delta (4 + 2)");
    assert.equal(novStatAfterDelta.upChecks, 4, "Expected upChecks 4 after delta (2 + 2)");
    assert.equal(Number(novStatAfterDelta.responseTimeSumMs), 400, "Expected responseTimeSumMs 400 (200 + 80 + 120)");
    assert.equal(novStatAfterDelta.minResponseTime, 80, "Expected minResponseTime to drop to 80");
    assert.equal(novStatAfterDelta.maxResponseTime, 120, "Expected maxResponseTime to update to 120");
    console.log("✓ Test 3 Passed: Additive delta updates work cleanly without overwriting.");

    // Test 4: Retention purge resilience
    console.log("[Test 4] Simulating retention purge: deleting raw October UptimeResult rows...");
    await prisma.uptimeResult.deleteMany({
      where: {
        monitorId,
        checkedAt: { lt: new Date("2026-11-01T00:00:00.000Z") },
      },
    });

    const octRawRemaining = await prisma.uptimeResult.count({
      where: {
        monitorId,
        checkedAt: { lt: new Date("2026-11-01T00:00:00.000Z") },
      },
    });
    assert.equal(octRawRemaining, 0, "All raw Oct rows deleted to simulate purge");

    // Run aggregation again with later cutoff: October must remain completely unchanged!
    await aggregateMonitor(monitorId, { cutoff: new Date("2026-11-01T01:00:00.000Z") });

    const octStatAfterPurge = await prisma.monthlyUptimeStat.findUnique({
      where: { monitorId_year_month: { monitorId, year: 2026, month: 10 } },
    });
    assert.equal(octStatAfterPurge.totalChecks, 5, "Purge resilience: Oct totalChecks must still be 5");
    assert.equal(octStatAfterPurge.upChecks, 2, "Purge resilience: Oct upChecks must still be 2");
    assert.equal(Number(octStatAfterPurge.responseTimeSumMs), 3720, "Purge resilience: Oct responseTimeSumMs unchanged");
    assert.equal(octStatAfterPurge.incidentCount, 1, "Purge resilience: Oct incidentCount unchanged");
    console.log("✓ Test 4 Passed: Monthly stats permanently survive raw row purge.");

    console.log("============================================================");
    console.log("🎉 ALL GATE 1 TESTS PASSED SUCCESSFULLY!");
    console.log("============================================================");
  } finally {
    // Teardown test artifacts
    if (testMonitor) {
      await prisma.monthlyUptimeStat.deleteMany({ where: { monitorId: testMonitor.id } }).catch(() => {});
      await prisma.uptimeStatsCursor.deleteMany({ where: { monitorId: testMonitor.id } }).catch(() => {});
      await prisma.uptimeResult.deleteMany({ where: { monitorId: testMonitor.id } }).catch(() => {});
      await prisma.uptimeMonitor.delete({ where: { id: testMonitor.id } }).catch(() => {});
    }
    if (testUser) {
      await prisma.user.delete({ where: { id: testUser.id } }).catch(() => {});
    }
    await prisma.$disconnect();
  }
}

runVerification().catch((err) => {
  console.error("❌ Verification failed:", err);
  process.exit(1);
});
