import "dotenv/config";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Uptime Pipeline Load Test Script
 *
 * Seeds N fake 1-minute monitors pointing at an in-process local stub HTTP server
 * with a mix of fast, slow, and timing-out endpoints, runs the real dispatcher +
 * pg-boss queue + batch worker pipeline, and reports:
 *   - p50 / p95 / max scheduling lag (actual checkedAt - expected nextCheckAt)
 *   - missed checks (> 2x 1m interval)
 *   - batch durations (min / p50 / p95 / max)
 *
 * Always cleans up seeded test user, runner, monitors, and results on exit.
 *
 * Usage:
 *   node --env-file=.env src/scripts/loadtest-uptime.js --monitors=1000 --duration=150
 */

const parseArg = (name, fallback) => {
  const prefix = `--${name}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  if (!match) return fallback;
  const val = Number(match.slice(prefix.length));
  return Number.isFinite(val) ? val : fallback;
};

const MONITOR_COUNT = Math.max(10, Math.trunc(parseArg("monitors", 1000)));
const DURATION_SECONDS = Math.max(30, Math.trunc(parseArg("duration", 150)));
const SLOW_RATE = Math.min(0.5, Math.max(0, parseArg("slow-rate", 0.08)));
const TIMEOUT_RATE = Math.min(0.2, Math.max(0, parseArg("timeout-rate", 0.01)));
const DISPATCH_INTERVAL_ARG = parseArg("dispatch-interval", 5);
const CONCURRENCY_ARG = parseArg("concurrency", 10);

// Configure env before importing pg-boss / config modules
if (!process.env.UPTIME_DISPATCH_INTERVAL_SECONDS) {
  process.env.UPTIME_DISPATCH_INTERVAL_SECONDS = String(DISPATCH_INTERVAL_ARG);
}
if (!process.env.UPTIME_WORKER_CONCURRENCY) {
  process.env.UPTIME_WORKER_CONCURRENCY = String(CONCURRENCY_ARG);
} else if (process.argv.some((a) => a.startsWith("--concurrency="))) {
  process.env.UPTIME_WORKER_CONCURRENCY = String(CONCURRENCY_ARG);
}
if (process.argv.some((a) => a.startsWith("--dispatch-interval="))) {
  process.env.UPTIME_DISPATCH_INTERVAL_SECONDS = String(DISPATCH_INTERVAL_ARG);
}
// Allow loopback targets strictly in non-production load test
process.env.UPTIME_LOADTEST_ALLOW_PRIVATE = "true";
// Prevent load test timeouts from attempting real SMTP deliveries
delete process.env.EMAIL_USER_UPTIME;
delete process.env.EMAIL_PASS_UPTIME;

const { prisma } = await import("../config/db.prismaSQL.js");
const { stopUptimeQueue, boss } = await import("../queue/uptime.queue.js");
const { startUptimeWorker } = await import("../Workers/uptime.Worker.js");
const {
  startUptimeScheduler,
  getUptimeDispatcherMetrics,
} = await import("../Services/uptimeScheduler.Service.js");
const { computeDeterministicPhaseMs } = await import("./stagger-monitors.js");

const percentile = (sorted, p) => {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
};

const startStubServer = () =>
  new Promise((resolve, reject) => {
    const openSockets = new Set();
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/timeout")) {
        // Intentionally hold open until client times out / aborts
        return;
      }
      if (req.url?.startsWith("/slow")) {
        const delayMs = 250 + Math.floor(Math.random() * 550);
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("slow-ok");
          }
        }, delayMs);
        res.on("close", () => clearTimeout(t));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });

    server.on("connection", (socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        close: () =>
          new Promise((resClose) => {
            for (const s of openSockets) s.destroy();
            server.close(() => resClose());
          }),
      });
    });
  });

const runLoadTest = async () => {
  const tag = Date.now();
  const stub = await startStubServer();
  console.log(
    `[LoadTest] Stub HTTP server listening on http://127.0.0.1:${stub.port} ` +
      `(monitors=${MONITOR_COUNT}, duration=${DURATION_SECONDS}s, slowRate=${SLOW_RATE}, timeoutRate=${TIMEOUT_RATE})`
  );

  let testUser = null;
  let testRunner = null;
  let workerHandle = null;
  let schedulerHandle = null;

  // Intercept structured JSON logs for batch durations & missed checks
  const batchDurationsMs = [];
  const origConsoleLog = console.log;
  console.log = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]);
        if (parsed.event === "uptime.batch_completed" && typeof parsed.durationMs === "number") {
          batchDurationsMs.push(parsed.durationMs);
        }
      } catch {
        // Ignore non-JSON logs
      }
    }
    origConsoleLog(...args);
  };

  try {
    // 1. Provision isolated test user & dedicated local runner
    testUser = await prisma.user.create({
      data: {
        name: "LoadTest Ephemeral User",
        email: `loadtest-${tag}@example.local`,
        password: "not-a-real-password",
      },
    });

    testRunner = await prisma.uptimeRunner.create({
      data: {
        name: `loadtest-local-${tag}`,
        type: "local",
        isActive: true,
        isDefault: false,
        config: { batchSize: 50 },
      },
    });

    // 2. Seed N staggered 1-minute monitors
    const baseMs = Date.now();
    const slowCount = Math.round(MONITOR_COUNT * SLOW_RATE);
    const timeoutCount = Math.round(MONITOR_COUNT * TIMEOUT_RATE);

    const monitorCreateData = [];
    for (let i = 0; i < MONITOR_COUNT; i++) {
      let pathSuffix = `/fast/${i}`;
      if (i < timeoutCount) {
        pathSuffix = `/timeout/${i}`;
      } else if (i < timeoutCount + slowCount) {
        pathSuffix = `/slow/${i}`;
      }

      const phaseMs = computeDeterministicPhaseMs(i + 1, 60_000);
      // Spread evenly across [baseMs + 1000, baseMs + 61000)
      const initialNextCheckAt = new Date(baseMs + 1000 + phaseMs);

      monitorCreateData.push({
        userId: testUser.id,
        runnerId: testRunner.id,
        url: `http://127.0.0.1:${stub.port}${pathSuffix}`,
        interval: "m1",
        status: "active",
        nextCheckAt: initialNextCheckAt,
      });
    }

    await prisma.uptimeMonitor.createMany({ data: monitorCreateData });
    const seededMonitors = await prisma.uptimeMonitor.findMany({
      where: { userId: testUser.id },
      select: { id: true, nextCheckAt: true },
    });

    const expectedByMonitorId = new Map();
    for (const m of seededMonitors) {
      expectedByMonitorId.set(m.id, m.nextCheckAt.getTime());
    }

    console.log(
      `[LoadTest] Seeded ${seededMonitors.length} 1m monitors (fast=${
        MONITOR_COUNT - slowCount - timeoutCount
      }, slow=${slowCount}, timeout=${timeoutCount}). Starting worker & scheduler...`
    );

    // 3. Start worker + scheduler
    workerHandle = await startUptimeWorker();
    schedulerHandle = await startUptimeScheduler();

    // 4. Wait for test duration while periodically polling newly committed UptimeResult rows
    let lastResultId = 0n;
    const lagsMs = [];
    let maxMissedReported = 0;

    const collectNewResults = async () => {
      const rows = await prisma.uptimeResult.findMany({
        where: {
          userId: testUser.id,
          id: { gt: lastResultId },
        },
        orderBy: { id: "asc" },
        take: 2000,
        select: { id: true, monitorId: true, checkedAt: true },
      });

      for (const row of rows) {
        lastResultId = row.id;
        const checkedMs = row.checkedAt.getTime();
        const expectedMs = expectedByMonitorId.get(row.monitorId);
        if (expectedMs != null) {
          const lagMs = Math.max(0, checkedMs - expectedMs);
          lagsMs.push(lagMs);
          // Next expected cycle is checkedMs + 60s (clamped to checkedMs if overdue)
          expectedByMonitorId.set(row.monitorId, checkedMs + 60_000);
        }
      }

      const m = getUptimeDispatcherMetrics();
      if (m.missedChecks?.count > maxMissedReported) {
        maxMissedReported = m.missedChecks.count;
      }
    };

    const endAt = Date.now() + DURATION_SECONDS * 1000;
    while (Date.now() < endAt) {
      await sleep(2000);
      await collectNewResults();
    }

    // Drain any in-flight batches briefly
    await sleep(3000);
    await collectNewResults();

    lagsMs.sort((a, b) => a - b);
    batchDurationsMs.sort((a, b) => a - b);

    const missedOver120s = lagsMs.filter((l) => l > 120_000).length;

    const report = {
      monitors: MONITOR_COUNT,
      durationSeconds: DURATION_SECONDS,
      totalChecksCompleted: lagsMs.length,
      lagMs: {
        p50: Math.round(percentile(lagsMs, 50)),
        p95: Math.round(percentile(lagsMs, 95)),
        max: Math.round(lagsMs[lagsMs.length - 1] || 0),
      },
      missedChecks: {
        dispatcherPeakCount: maxMissedReported,
        checksWithLagOver120s: missedOver120s,
      },
      batchCount: batchDurationsMs.length,
      batchDurationMs: {
        min: Math.round(batchDurationsMs[0] || 0),
        p50: Math.round(percentile(batchDurationsMs, 50)),
        p95: Math.round(percentile(batchDurationsMs, 95)),
        max: Math.round(batchDurationsMs[batchDurationsMs.length - 1] || 0),
      },
    };

    origConsoleLog("\n=== UPTIME LOAD TEST REPORT ===");
    origConsoleLog(JSON.stringify(report, null, 2));
    return report;
  } finally {
    console.log = origConsoleLog;
    await Promise.allSettled([
      schedulerHandle?.close?.(),
      workerHandle?.close?.(),
    ]);
    await stopUptimeQueue().catch(() => {});

    // Clean up all test rows & any queued loadtest jobs
    if (testUser) {
      await prisma.uptimeResult
        .deleteMany({ where: { userId: testUser.id } })
        .catch(() => {});
      await prisma.uptimeMonitor
        .deleteMany({ where: { userId: testUser.id } })
        .catch(() => {});
      await prisma.user
        .delete({ where: { id: testUser.id } })
        .catch(() => {});
    }
    if (testRunner) {
      await prisma.uptimeRunner
        .delete({ where: { id: testRunner.id } })
        .catch(() => {});
    }
    // Purge any leftover pgboss uptime-batch & completion jobs created for the deleted runner
    if (testRunner?.id != null) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM pgboss.job
         WHERE name LIKE '%uptime-batch%'
           AND (
             (data->>'runnerId') = $1
             OR (data->'request'->'data'->>'runnerId') = $1
           )`,
        String(testRunner.id)
      ).catch(() => {});
    }

    await prisma.$disconnect().catch(() => {});
    await stub.close().catch(() => {});
  }
};

runLoadTest()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[LoadTest] Fatal error:", err);
    process.exit(1);
  });
