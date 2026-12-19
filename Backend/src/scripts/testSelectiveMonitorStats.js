/**
 * Integration test for selective website (monitor) stats calculation in Hosting Reviews.
 * Creates temporary User, UptimeMonitor, UptimeResult, and HostingReview rows,
 * verifies all service & controller behaviors, and cleans up in finally.
 *
 * Run: node --env-file=.env src/scripts/testSelectiveMonitorStats.js
 */
import assert from 'node:assert/strict';
import { prisma } from '../config/db.prismaSQL.js';
import {
  listProviderMonitors,
  validateProviderMonitorIds,
  computeProviderStats,
} from '../Services/Hostingreview.Service.js';
import {
  getProviderMonitors,
  previewProviderStats,
  createReview,
  updateReview,
  refreshReviewStats,
  getReviewBySlug,
} from '../Controllers/HostingReview.Controller.js';

function makeMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function runHandler(handler, req) {
  const res = makeMockRes();
  let nextErr = null;
  await handler(req, res, (err) => {
    nextErr = err;
  });
  if (nextErr) throw nextErr;
  return res;
}

async function main() {
  const stamp = Date.now();
  const testEmail = `selective-stats-${stamp}@example.test`;
  const providerRaw = `SELECTIVE-TEST-HOST-${stamp}, INC.`;
  const otherProviderRaw = `OTHER-TEST-HOST-${stamp}, LLC`;

  let user, goodMon, badMon, otherMon, createdReviewId;

  try {
    user = await prisma.user.create({
      data: {
        name: 'Selective Stats Tester',
        email: testEmail,
        role: 'Admin',
      },
    });

    goodMon = await prisma.uptimeMonitor.create({
      data: {
        userId: user.id,
        url: `https://healthy-${stamp}.example.test`,
        status: 'active',
        hostinginfo: { hostedBy: providerRaw },
      },
    });

    badMon = await prisma.uptimeMonitor.create({
      data: {
        userId: user.id,
        url: `https://broken-${stamp}.example.test`,
        status: 'active',
        hostinginfo: { hostedBy: providerRaw },
      },
    });

    otherMon = await prisma.uptimeMonitor.create({
      data: {
        userId: user.id,
        url: `https://foreign-${stamp}.example.test`,
        status: 'paused',
        hostinginfo: { hostedBy: otherProviderRaw },
      },
    });

    // Seed 120 UP checks for goodMon (avg 200ms) and 60 DOWN checks for badMon
    const now = Date.now();
    const goodResults = Array.from({ length: 120 }, (_, i) => ({
      monitorId: goodMon.id,
      userId: user.id,
      checkedAt: new Date(now - (i + 1) * 60_000),
      result: { status: 'UP', responseTime: 200 },
    }));
    const badResults = Array.from({ length: 60 }, (_, i) => ({
      monitorId: badMon.id,
      userId: user.id,
      checkedAt: new Date(now - (i + 1) * 60_000),
      result: { status: 'DOWN', responseTime: null },
    }));
    await prisma.uptimeResult.createMany({ data: [...goodResults, ...badResults] });

    const providerKey = `selective-test-host-${stamp}`;

    // 1. listProviderMonitors returns both monitors with accurate health metrics
    const monitors = await listProviderMonitors(providerKey);
    assert.ok(Array.isArray(monitors), 'monitors should be an array');
    assert.equal(monitors.length, 2);
    const gm = monitors.find((m) => m.id === goodMon.id);
    const bm = monitors.find((m) => m.id === badMon.id);
    assert.equal(gm.totalChecks, 120);
    assert.equal(gm.uptimePercentage, 100);
    assert.equal(bm.totalChecks, 60);
    assert.equal(bm.uptimePercentage, 0);
    assert.equal(bm.downChecks, 60);
    console.log('✓ listProviderMonitors verified');

    // 2. validateProviderMonitorIds detects foreign monitor IDs
    const vOk = await validateProviderMonitorIds(providerKey, [goodMon.id]);
    assert.equal(vOk.valid, true);
    const vBad = await validateProviderMonitorIds(providerKey, [goodMon.id, otherMon.id]);
    assert.equal(vBad.valid, false);
    assert.deepEqual(vBad.invalidIds, [otherMon.id]);
    console.log('✓ validateProviderMonitorIds verified');

    // 3. computeProviderStats: all vs healthy-only vs bad-only
    const allStats = await computeProviderStats(providerKey, []);
    assert.equal(allStats.checks.total, 180);
    assert.equal(allStats.monitors.total, 2);
    assert.equal(allStats.monitors.availableTotal, 2);
    assert.equal(allStats.isFiltered, false);
    assert.ok(allStats.uptime.percentage < 70, `Expected dragged-down uptime < 70, got ${allStats.uptime.percentage}`);

    const healthyStats = await computeProviderStats(providerKey, [goodMon.id]);
    assert.equal(healthyStats.checks.total, 120);
    assert.equal(healthyStats.uptime.percentage, 100);
    assert.equal(healthyStats.monitors.total, 1);
    assert.equal(healthyStats.monitors.availableTotal, 2);
    assert.equal(healthyStats.isFiltered, true);
    assert.deepEqual(healthyStats.selectedMonitorIds, [goodMon.id]);
    console.log('✓ computeProviderStats filtering verified (66.667% -> 100%)');

    // 4. Controller: GET /admin/providers/:providerKey/monitors
    const monRes = await runHandler(getProviderMonitors, { params: { providerKey } });
    assert.equal(monRes.statusCode, 200);
    assert.equal(monRes.body.data.length, 2);
    console.log('✓ getProviderMonitors controller verified');

    // 5. Controller: previewProviderStats rejects foreign ID and malformed query
    const badQueryRes = await runHandler(previewProviderStats, {
      params: { providerKey },
      query: { monitorIds: '1,abc' },
    });
    assert.equal(badQueryRes.statusCode, 400);

    const foreignRes = await runHandler(previewProviderStats, {
      params: { providerKey },
      query: { monitorIds: `${goodMon.id},${otherMon.id}` },
    });
    assert.equal(foreignRes.statusCode, 400);

    const filteredPreviewRes = await runHandler(previewProviderStats, {
      params: { providerKey },
      query: { monitorIds: String(goodMon.id) },
    });
    assert.equal(filteredPreviewRes.statusCode, 200);
    assert.equal(filteredPreviewRes.body.data.uptime.percentage, 100);
    console.log('✓ previewProviderStats controller verified');

    // 6. Controller: createReview rejects <100 checks (badMon alone has 60)
    const lowDataRes = await runHandler(createReview, {
      user: { id: user.id },
      body: {
        providerKey,
        providerName: `SelectiveTest${stamp}`,
        title: 'Selective test review title',
        reviewText: 'This is a comprehensive test review body that easily exceeds fifty characters in length.',
        selectedMonitorIds: JSON.stringify([badMon.id]),
      },
    });
    assert.equal(lowDataRes.statusCode, 422);

    // 7. Controller: createReview succeeds with goodMon only and persists selectedMonitorIds
    const createRes = await runHandler(createReview, {
      user: { id: user.id },
      body: {
        providerKey,
        providerName: `SelectiveTest${stamp}`,
        title: 'Selective test review title',
        reviewText: 'This is a comprehensive test review body that easily exceeds fifty characters in length.',
        selectedMonitorIds: JSON.stringify([goodMon.id]),
      },
    });
    assert.equal(createRes.statusCode, 201);
    createdReviewId = createRes.body.data.id;
    assert.deepEqual(createRes.body.data.selectedMonitorIds, [goodMon.id]);
    assert.equal(createRes.body.data.stats.uptime.percentage, 100);
    assert.equal(createRes.body.data.stats.monitors.total, 1);
    console.log('✓ createReview persists selectedMonitorIds and filtered stats');

    // 8. Controller: refreshReviewStats keeps only goodMon
    const refreshRes = await runHandler(refreshReviewStats, {
      params: { id: String(createdReviewId) },
    });
    assert.equal(refreshRes.statusCode, 200);
    assert.equal(refreshRes.body.data.stats.uptime.percentage, 100);
    assert.equal(refreshRes.body.data.stats.checks.total, 120);
    console.log('✓ refreshReviewStats preserves selectedMonitorIds filter');

    // 9. Controller: updateReview switching back to all ([]) recomputes merged stats
    const updateRes = await runHandler(updateReview, {
      params: { id: String(createdReviewId) },
      body: { selectedMonitorIds: '[]' },
    });
    assert.equal(updateRes.statusCode, 200);
    assert.deepEqual(updateRes.body.data.selectedMonitorIds, []);
    assert.equal(updateRes.body.data.stats.checks.total, 180);
    assert.ok(updateRes.body.data.stats.uptime.percentage < 70);
    console.log('✓ updateReview recomputes stats when selectedMonitorIds changes');

    // 10. Controller: public getReviewBySlug respects selectedMonitorIds & never leaks URLs
    await prisma.hostingReview.update({
      where: { id: createdReviewId },
      data: { isPublished: true, publishedAt: new Date(), selectedMonitorIds: [goodMon.id] },
    });
    const slug = updateRes.body.data.slug;
    const publicRes = await runHandler(getReviewBySlug, { params: { slug } });
    assert.equal(publicRes.statusCode, 200);
    assert.equal(publicRes.body.data.stats.uptime.percentage, 100);
    assert.equal(publicRes.body.data.stats.checks.total, 120);
    assert.equal(publicRes.body.data.stats.sites[0].label, 'Site 1');
    assert.ok(!JSON.stringify(publicRes.body.data.stats.sites).includes('example.test'));
    console.log('✓ getReviewBySlug respects selectedMonitorIds and anonymizes site labels');

    console.log('\nALL SELECTIVE MONITOR STATS TESTS PASSED!');
  } finally {
    if (createdReviewId) {
      await prisma.hostingReview.deleteMany({ where: { id: createdReviewId } }).catch(() => {});
    }
    if (user) {
      await prisma.user.deleteMany({ where: { id: user.id } }).catch(() => {});
    }
    await prisma.$disconnect().catch(() => {});
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
