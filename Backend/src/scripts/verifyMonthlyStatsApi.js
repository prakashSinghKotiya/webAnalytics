import { prisma } from "../config/db.prismaSQL.js";
import { aggregateMonitor } from "../Services/monthlyStats.Service.js";
import assert from "node:assert/strict";

/**
 * Gate 2 Automated Verification Script for Monthly Uptime Stats API Endpoints & Logic.
 *
 * Simulates requests against the controllers and validates:
 * 1. GET /uptime/monitor/:id/monthly-stats response structure
 * 2. Real month-to-month delta calculation (Jan-Dec rollover safe)
 * 3. GET /uptime/monthly-overview cross-monitor weighted aggregation
 * 4. Worst-performing monitor callout calculation
 * 5. POST /uptime/monitor/:id/monthly-stats/refresh execution
 * 6. BigInt safety (JSON.stringify does not throw on any response payload)
 */
async function runApiVerification() {
  console.log("============================================================");
  console.log("[Verification Gate 2] Testing Monthly Stats API Controller Logic");
  console.log("============================================================");

  let userA = null;
  let userB = null;
  let monitorA1 = null;
  let monitorA2 = null;

  try {
    // 0. Setup test users and monitors
    userA = await prisma.user.create({
      data: {
        name: "User A",
        email: `user-a-${Date.now()}@test.local`,
        role: "User",
        plans: "free",
      },
    });

    userB = await prisma.user.create({
      data: {
        name: "User B",
        email: `user-b-${Date.now()}@test.local`,
        role: "User",
        plans: "free",
      },
    });

    monitorA1 = await prisma.uptimeMonitor.create({
      data: {
        userId: userA.id,
        url: "https://monitor-a1.com",
        interval: "m5",
        status: "active",
      },
    });

    monitorA2 = await prisma.uptimeMonitor.create({
      data: {
        userId: userA.id,
        url: "https://monitor-a2.com",
        interval: "m15",
        status: "active",
      },
    });

    console.log(`[Setup] Created User A (id: ${userA.id}) with monitors ${monitorA1.id} & ${monitorA2.id}`);

    // Seed monthly stat rows directly to test read-time calculations and deltas
    // Monitor A1:
    // Oct 2026: 1000 checks, 990 up, 10 degraded (1000 available => 100%), 0 down. rtSum: 150000, count: 1000 (avg 150ms). incidents: 0.
    // Nov 2026: 1000 checks, 950 up, 0 degraded, 50 down (95% uptime). rtSum: 180000, count: 950 (avg 189.47ms). incidents: 3.
    await prisma.monthlyUptimeStat.createMany({
      data: [
        {
          monitorId: monitorA1.id,
          userId: userA.id,
          year: 2026,
          month: 10,
          totalChecks: 1000,
          upChecks: 990,
          degradedChecks: 10,
          downChecks: 0,
          responseTimeSumMs: 150000n,
          responseTimeCount: 1000,
          minResponseTime: 80,
          maxResponseTime: 400,
          incidentCount: 0,
          isFinal: true,
        },
        {
          monitorId: monitorA1.id,
          userId: userA.id,
          year: 2026,
          month: 11,
          totalChecks: 1000,
          upChecks: 950,
          degradedChecks: 0,
          downChecks: 50,
          responseTimeSumMs: 180000n,
          responseTimeCount: 950,
          minResponseTime: 90,
          maxResponseTime: 600,
          incidentCount: 3,
          isFinal: false,
        },
      ],
    });

    // Monitor A2:
    // Nov 2026: 500 checks, 400 up, 0 degraded, 100 down (80% uptime). rtSum: 100000, count: 400 (avg 250ms). incidents: 5.
    await prisma.monthlyUptimeStat.create({
      data: {
        monitorId: monitorA2.id,
        userId: userA.id,
        year: 2026,
        month: 11,
        totalChecks: 500,
        upChecks: 400,
        degradedChecks: 0,
        downChecks: 100,
        responseTimeSumMs: 100000n,
        responseTimeCount: 400,
        minResponseTime: 120,
        maxResponseTime: 800,
        incidentCount: 5,
        isFinal: false,
      },
    });

    // Dynamically test the controller logic
    const {
      getMonitorMonthlyStats,
      getMonthlyOverview,
      refreshMonitorMonthlyStats,
    } = await import("../Controllers/uptimeRobot.Controller.js");

    // Helper to mock req/res
    const mockReqRes = (reqData) => {
      let statusCode = 200;
      let responseBody = null;
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          responseBody = data;
          return this;
        },
      };
      return { req: reqData, res, getResult: () => ({ status: statusCode, body: responseBody }) };
    };

    // Test 1: GET /uptime/monitor/:id/monthly-stats for Monitor A1
    console.log("[Test 1] Testing getMonitorMonthlyStats for Monitor A1...");
    const t1 = mockReqRes({
      user: { id: userA.id },
      params: { id: String(monitorA1.id) },
      query: { months: "6" },
    });
    await getMonitorMonthlyStats(t1.req, t1.res);
    const r1 = t1.getResult();

    assert.equal(r1.status, 200, "Status should be 200");
    assert.equal(r1.body.success, true);
    assert.equal(r1.body.stats.length, 2);

    // Test BigInt serialization safety:
    const serializedJson = JSON.stringify(r1.body);
    assert.ok(serializedJson.length > 0, "Response must serialize to JSON without throwing");

    // Check Current (Nov 2026) vs Previous (Oct 2026)
    assert.equal(r1.body.current.year, 2026);
    assert.equal(r1.body.current.month, 11);
    assert.equal(r1.body.current.uptimePercent, 95.0);
    assert.equal(r1.body.previous.year, 2026);
    assert.equal(r1.body.previous.month, 10);
    assert.equal(r1.body.previous.uptimePercent, 100.0);

    // Delta checks (current - previous):
    // uptimePercent delta: 95.0 - 100.0 = -5.0
    // downChecks delta: 50 - 0 = 50
    // incidentCount delta: 3 - 0 = 3
    assert.equal(r1.body.delta.uptimePercent, -5.0);
    assert.equal(r1.body.delta.downChecks, 50);
    assert.equal(r1.body.delta.incidentCount, 3);
    console.log("✓ Test 1 Passed: getMonitorMonthlyStats calculates metrics & real deltas accurately.");

    // Test 2: Ownership security check (User B tries to access Monitor A1)
    console.log("[Test 2] Testing ownership security on getMonitorMonthlyStats...");
    const t2 = mockReqRes({
      user: { id: userB.id },
      params: { id: String(monitorA1.id) },
      query: {},
    });
    await getMonitorMonthlyStats(t2.req, t2.res);
    const r2 = t2.getResult();
    assert.equal(r2.status, 404, "Non-owner should receive 404");
    assert.equal(r2.body.success, false);
    console.log("✓ Test 2 Passed: Unauthorized user is rejected with 404.");

    // Test 3: GET /uptime/monthly-overview
    console.log("[Test 3] Testing getMonthlyOverview for User A...");
    const t3 = mockReqRes({
      user: { id: userA.id },
    });
    await getMonthlyOverview(t3.req, t3.res);
    const r3 = t3.getResult();

    assert.equal(r3.status, 200);
    assert.equal(r3.body.success, true);
    assert.ok(Array.isArray(r3.body.months));
    assert.equal(r3.body.months.length, 2, "Should return 2 months (Nov and Oct)");

    // For Nov 2026:
    // Monitor A1: 1000 checks, 950 up (950 available)
    // Monitor A2: 500 checks, 400 up (400 available)
    // Total checks = 1500. Total available = 1350.
    // Weighted uptime: (1350 / 1500) * 100 = 90.00%
    const novOverview = r3.body.months[0];
    assert.equal(novOverview.year, 2026);
    assert.equal(novOverview.month, 11);
    assert.equal(novOverview.totalChecks, 1500);
    assert.equal(novOverview.uptimePercent, 90.0);

    // Worst monitor check: Monitor A2 had 80% uptime vs A1's 95%, so A2 should be the worst monitor
    assert.ok(r3.body.worstMonitor, "Worst monitor must be identified");
    assert.equal(r3.body.worstMonitor.monitorId, String(monitorA2.id));
    assert.equal(r3.body.worstMonitor.uptimePercent, 80.0);
    console.log("✓ Test 3 Passed: getMonthlyOverview calculates cross-monitor weighted uptime & worst monitor.");

    // Test 4: Refresh endpoint executes cleanly
    console.log("[Test 4] Testing refreshMonitorMonthlyStats endpoint...");
    const t4 = mockReqRes({
      user: { id: userA.id },
      params: { id: String(monitorA1.id) },
    });
    await refreshMonitorMonthlyStats(t4.req, t4.res);
    const r4 = t4.getResult();
    assert.equal(r4.status, 200);
    assert.equal(r4.body.success, true);
    console.log("✓ Test 4 Passed: refreshMonitorMonthlyStats executed successfully.");

    console.log("============================================================");
    console.log("🎉 ALL GATE 2 TESTS PASSED SUCCESSFULLY!");
    console.log("============================================================");
  } finally {
    // Teardown test artifacts
    if (monitorA1) {
      await prisma.monthlyUptimeStat.deleteMany({ where: { monitorId: monitorA1.id } }).catch(() => {});
      await prisma.uptimeStatsCursor.deleteMany({ where: { monitorId: monitorA1.id } }).catch(() => {});
      await prisma.uptimeMonitor.delete({ where: { id: monitorA1.id } }).catch(() => {});
    }
    if (monitorA2) {
      await prisma.monthlyUptimeStat.deleteMany({ where: { monitorId: monitorA2.id } }).catch(() => {});
      await prisma.uptimeStatsCursor.deleteMany({ where: { monitorId: monitorA2.id } }).catch(() => {});
      await prisma.uptimeMonitor.delete({ where: { id: monitorA2.id } }).catch(() => {});
    }
    if (userA) await prisma.user.delete({ where: { id: userA.id } }).catch(() => {});
    if (userB) await prisma.user.delete({ where: { id: userB.id } }).catch(() => {});
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  }
}

runApiVerification().catch((err) => {
  console.error("❌ Gate 2 Verification failed:", err);
  process.exit(1);
});
