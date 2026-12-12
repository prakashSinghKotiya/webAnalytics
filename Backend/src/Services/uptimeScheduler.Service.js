import { Prisma } from "@prisma/client";
import { performance } from "node:perf_hooks";
import { prisma } from "../config/db.prismaSQL.js";
import {
  boss,
  uptimeBatchQueueName,
  uptimeDispatcherQueueName,
  uptimeQueueName,
  enqueueUptimeBatch,
} from "../queue/uptime.queue.js";
import { getRunnerById, getDefaultRunner } from "./runners/index.js";
import {
  getUptimeBatchSize,
  getUptimeBatchExpireSeconds,
  getUptimeLeaseCapSeconds,
  getUptimeDispatchIntervalSeconds,
  getUptimeDispatchLimit,
  computeLeaseSeconds,
} from "../config/uptime.config.js";

export { enqueueUptimeBatch };

// Constant 32-bit advisory lock ID dedicated to uptime monitor dispatch acquisition
const DISPATCHER_ADVISORY_LOCK_KEY = 78421001;
const MAX_DRAINS_PER_TICK = 20;

const INTERVALS = {
  "1m": 60 * 1000,
  "m1": 60 * 1000,
  "5m": 5 * 60 * 1000,
  "m5": 5 * 60 * 1000,
  "10m": 10 * 60 * 1000,
  "m10": 10 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "m15": 15 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "m30": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "h1": 60 * 60 * 1000,
};

const MISSED_LOG_INTERVAL_MS = 60_000;
let lastMissedCheckLogAt = 0;

const dispatcherMetrics = {
  lastSweepAt: null,
  lastSweepDurationMs: 0,
  lastDueCount: 0,
  lastBatchesEnqueued: 0,
  missedChecks: {
    count: 0,
    oldestLagSeconds: 0,
    truncated: false,
    checkedAt: null,
  },
};

export const getUptimeDispatcherMetrics = () => ({
  ...dispatcherMetrics,
  missedChecks: { ...dispatcherMetrics.missedChecks },
});

export const getIntervalMs = (interval) => {
  return INTERVALS[interval] || 5 * 60 * 1000;
};

/**
 * Computes a random initial jitter offset within [0, intervalMs] (capped at intervalMs)
 * so newly created or resumed monitors distribute evenly across their interval.
 *
 * @param {string|number} intervalOrMs
 * @returns {number} Jitter in milliseconds
 */
export const computeInitialJitterMs = (intervalOrMs) => {
  const intervalMs =
    typeof intervalOrMs === "number"
      ? Math.max(1000, intervalOrMs)
      : getIntervalMs(intervalOrMs);
  return Math.min(intervalMs, Math.floor(Math.random() * intervalMs));
};

/**
 * Returns a jittered initial nextCheckAt Date = now + random(0, intervalMs).
 *
 * @param {string|number} intervalOrMs
 * @param {number} [nowMs=Date.now()]
 * @returns {Date}
 */
export const computeInitialNextCheckAt = (intervalOrMs, nowMs = Date.now()) => {
  return new Date(nowMs + computeInitialJitterMs(intervalOrMs));
};




export const chunkArray = (array, chunkSize = 50) => {
  if (!Array.isArray(array) || array.length === 0) return [];
  const size = Math.max(1, Number(chunkSize) || 50);
  const chunks = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
};

/**
 * Resets nextCheckAt to UTC NOW() for active monitors whose batch job failed or expired,
 * provided their nextCheckAt is still held in the future by the dispatcher lease.
 * Safe and idempotent across both worker catch handlers and pg-boss completion events.
 *
 * @param {Array<number|string>} monitorIds
 * @param {{ batchId?: string, state?: string, reason?: string }} [context]
 * @returns {Promise<number>} Number of monitor leases reset
 */
export const resetMonitorNextCheckOnFailure = async (monitorIds, context = {}) => {
  if (!Array.isArray(monitorIds) || monitorIds.length === 0) {
    return 0;
  }

  const validIds = Array.from(
    new Set(
      monitorIds
        .map((id) => (typeof id === "number" ? id : parseInt(id, 10)))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  );

  if (validIds.length === 0) {
    return 0;
  }

  try {
    const resetCount = await prisma.$executeRaw`
      UPDATE "UptimeMonitor"
      SET "nextCheckAt" = (NOW() AT TIME ZONE 'UTC'),
          "updatedAt" = (NOW() AT TIME ZONE 'UTC')
      WHERE id IN (${Prisma.join(validIds)})
        AND status = 'active'
        AND "nextCheckAt" > (NOW() AT TIME ZONE 'UTC')
    `;

    return Number(resetCount || 0);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "uptime.lease_reset_error",
        batchId: context.batchId || null,
        state: context.state || "failed",
        monitorCount: validIds.length,
        error: err.message,
      })
    );
    return 0;
  }
};

/**
 * Scans PostgreSQL atomically for due active monitors using FOR UPDATE SKIP LOCKED,
 * extends their nextCheckAt by an interval-aware lease:
 *   min(UPTIME_LEASE_SECONDS, max(2 * batchExpireSeconds, intervalSeconds * 2))
 * detects missed checks from the acquired due set (nextCheckAt < NOW() - 2 * interval),
 * groups by runnerId (null = default), chunks each group by batchSize, and enqueues batches.
 *
 * @returns {Promise<number>} Number of due monitors acquired and dispatched
 */
export const dispatchDueMonitors = async () => {
  const sweepStartedMs = performance.now();
  try {
    const dispatchLimit = getUptimeDispatchLimit();
    const leaseCapSeconds = getUptimeLeaseCapSeconds();
    const minExpireLeaseSeconds = 2 * getUptimeBatchExpireSeconds();

    // Transaction-scoped advisory lock avoids concurrent multi-instance index contention
    // while releasing immediately upon commit; SKIP LOCKED remains as defense-in-depth.
    const acquired = await prisma.$transaction(async (tx) => {
      const lockRows = await tx.$queryRaw`
        SELECT pg_try_advisory_xact_lock(${DISPATCHER_ADVISORY_LOCK_KEY}) AS "locked"
      `;
      if (!lockRows?.[0]?.locked) {
        return null;
      }

      return tx.$queryRaw`
        WITH due AS (
          SELECT
            id,
            "runnerId",
            "interval",
            EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - "nextCheckAt"))::float8 AS "lagSeconds"
          FROM "UptimeMonitor"
          WHERE status = 'active'
            AND "nextCheckAt" <= (NOW() AT TIME ZONE 'UTC')
          ORDER BY "nextCheckAt" ASC
          LIMIT ${dispatchLimit}
          FOR UPDATE SKIP LOCKED
        ),
        updated AS (
          UPDATE "UptimeMonitor" m
          SET "nextCheckAt" = (NOW() AT TIME ZONE 'UTC') + (
                LEAST(
                  ${leaseCapSeconds}::int,
                  GREATEST(
                    ${minExpireLeaseSeconds}::int,
                    CASE m."interval"::text
                      WHEN '1m' THEN 120
                      WHEN '5m' THEN 600
                      WHEN '10m' THEN 1200
                      WHEN '15m' THEN 1800
                      WHEN '30m' THEN 3600
                      WHEN '1h' THEN 7200
                      ELSE 600
                    END
                  )
                ) * INTERVAL '1 second'
              ),
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          FROM due
          WHERE m.id = due.id
          RETURNING m.id, m."runnerId"
        )
        SELECT
          u.id,
          u."runnerId",
          d."interval"::text AS "interval",
          d."lagSeconds"
        FROM updated u
        JOIN due d ON d.id = u.id
        ORDER BY d."lagSeconds" DESC
      `;
    });

    if (acquired === null) {
      return 0;
    }

    const nowIso = new Date().toISOString();

    if (!acquired || acquired.length === 0) {
      dispatcherMetrics.lastSweepAt = nowIso;
      dispatcherMetrics.lastSweepDurationMs = Math.round(performance.now() - sweepStartedMs);
      dispatcherMetrics.lastDueCount = 0;
      dispatcherMetrics.lastBatchesEnqueued = 0;
      if (Date.now() - lastMissedCheckLogAt >= MISSED_LOG_INTERVAL_MS) {
        dispatcherMetrics.missedChecks = {
          count: 0,
          oldestLagSeconds: 0,
          truncated: false,
          checkedAt: nowIso,
        };
      }
      return 0;
    }

    // Missed-check detector: reuse the acquired due set (0 extra DB queries)
    let missedCount = 0;
    let oldestLagSeconds = 0;
    for (const item of acquired) {
      const lag = Number(item.lagSeconds || 0);
      const intervalSeconds = getIntervalMs(item.interval) / 1000;
      if (lag > intervalSeconds * 2) {
        missedCount++;
        if (lag > oldestLagSeconds) {
          oldestLagSeconds = lag;
        }
      }
    }

    const truncated = acquired.length >= dispatchLimit;
    const roundedOldestLag = Math.round(oldestLagSeconds * 100) / 100;
    dispatcherMetrics.missedChecks = {
      count: missedCount,
      oldestLagSeconds: roundedOldestLag,
      truncated,
      checkedAt: nowIso,
    };

    const nowMs = Date.now();
    if (missedCount > 0 && nowMs - lastMissedCheckLogAt >= MISSED_LOG_INTERVAL_MS) {
      lastMissedCheckLogAt = nowMs;
      console.warn(
        JSON.stringify({
          event: "uptime.missed_checks",
          count: missedCount,
          oldestLagSeconds: roundedOldestLag,
          acquiredCount: acquired.length,
          truncated,
          timestamp: nowIso,
        })
      );
    }

    const defaultBatchSize = getUptimeBatchSize();

    // Group acquired monitors by runnerId (null indicates default runner)
    const groups = new Map();
    for (const item of acquired) {
      const rId =
        item.runnerId !== undefined && item.runnerId !== null ? Number(item.runnerId) : null;
      if (!groups.has(rId)) {
        groups.set(rId, []);
      }
      groups.get(rId).push(item.id);
    }

    // Resolve per-runner batch size from runner.config.batchSize and chunk each runner group
    const chunksToDispatch = [];
    for (const [rId, ids] of groups.entries()) {
      let runnerBatchSize = defaultBatchSize;
      try {
        const runner = rId !== null ? await getRunnerById(rId) : await getDefaultRunner();
        if (runner?.config?.batchSize) {
          const customBatchSize = Number(runner.config.batchSize);
          if (Number.isFinite(customBatchSize) && customBatchSize > 0) {
            runnerBatchSize = Math.min(100, Math.max(1, Math.floor(customBatchSize)));
          }
        }
      } catch (err) {
        // Fall back to default batch size if runner lookup fails
      }

      const chunks = chunkArray(ids, runnerBatchSize);
      for (const chunk of chunks) {
        chunksToDispatch.push({ chunk, runnerId: rId });
      }
    }

    const enqueueResults = await Promise.allSettled(
      chunksToDispatch.map(({ chunk, runnerId }) =>
        enqueueUptimeBatch(chunk, runnerId)
      )
    );

    // If any enqueue fails, immediately release that chunk's lease so monitors aren't stranded
    let enqueueFailures = 0;
    const failedChunkIds = [];
    enqueueResults.forEach((res, idx) => {
      if (res.status === "rejected") {
        enqueueFailures++;
        failedChunkIds.push(...chunksToDispatch[idx].chunk);
        console.error(
          JSON.stringify({
            event: "uptime.enqueue_failed",
            runnerId: chunksToDispatch[idx].runnerId,
            monitorCount: chunksToDispatch[idx].chunk.length,
            error: res.reason?.message || "Unknown enqueue error",
          })
        );
      }
    });

    if (failedChunkIds.length > 0) {
      await resetMonitorNextCheckOnFailure(failedChunkIds, {
        state: "enqueue_failed",
        reason: "enqueueUptimeBatch rejected",
      });
    }

    const durationMs = Math.round(performance.now() - sweepStartedMs);
    const batchesEnqueued = chunksToDispatch.length - enqueueFailures;

    dispatcherMetrics.lastSweepAt = nowIso;
    dispatcherMetrics.lastSweepDurationMs = durationMs;
    dispatcherMetrics.lastDueCount = acquired.length;
    dispatcherMetrics.lastBatchesEnqueued = batchesEnqueued;

    console.log(
      JSON.stringify({
        event: "uptime.dispatch_sweep",
        dueCount: acquired.length,
        batchesEnqueued,
        enqueueFailures,
        runners: groups.size,
        missedChecks: missedCount,
        oldestLagSeconds: roundedOldestLag,
        durationMs,
      })
    );

    return acquired.length;
  } catch (err) {
    console.error("[Uptime Scheduler] Error dispatching due monitors:", err);
    return 0;
  }
};

/**
 * Removes any legacy 1-minute pg-boss cron schedule for uptime-dispatcher since the
 * dispatcher now runs at sub-minute UPTIME_DISPATCH_INTERVAL_SECONDS granularity.
 */
export const initUptimeScheduler = async () => {
  try {
    const schedules = await boss.getSchedules().catch(() => []);
    const exists = schedules.some((s) => s.name === uptimeDispatcherQueueName);
    if (exists) {
      await boss.unschedule(uptimeDispatcherQueueName).catch(() => {});
      console.log(
        `[Uptime Scheduler] Unscheduled legacy 1-minute pg-boss cron for '${uptimeDispatcherQueueName}'.`
      );
    }
  } catch (err) {
    console.error("[Uptime Scheduler] Failed checking legacy schedule in pg-boss:", err);
  }
};

/**
 * Starts the high-frequency dispatcher loop (UPTIME_DISPATCH_INTERVAL_SECONDS, default 10s).
 * Includes:
 * - In-process non-overlapping guard (`isSweepRunning`)
 * - PostgreSQL transaction-scoped advisory lock + FOR UPDATE SKIP LOCKED
 * - Immediate drain loop when due count equals UPTIME_DISPATCH_LIMIT
 */
export const startUptimeScheduler = async () => {
  await initUptimeScheduler();

  const intervalSeconds = getUptimeDispatchIntervalSeconds();
  const dispatchLimit = getUptimeDispatchLimit();
  let isSweepRunning = false;
  let stopped = false;

  const runDispatchCycle = async () => {
    if (stopped || isSweepRunning) return 0;
    isSweepRunning = true;
    let totalDispatched = 0;

    try {
      let drainCount = 0;
      while (!stopped && drainCount < MAX_DRAINS_PER_TICK) {
        drainCount++;
        const acquired = await dispatchDueMonitors();
        totalDispatched += acquired;
        // Stop draining when fewer than dispatchLimit rows were due
        if (acquired < dispatchLimit) {
          break;
        }
      }
      return totalDispatched;
    } catch (err) {
      console.error("[Uptime Scheduler] Dispatch cycle error:", err);
      return totalDispatched;
    } finally {
      isSweepRunning = false;
    }
  };

  const timer = setInterval(() => {
    runDispatchCycle().catch((err) => {
      console.error("[Uptime Scheduler] Interval sweep error:", err);
    });
  }, intervalSeconds * 1000);

  console.log(
    `[Uptime Scheduler] High-frequency dispatcher active (interval=${intervalSeconds}s, limit=${dispatchLimit}).`
  );

  // Run an immediate sweep on boot to catch any due monitors without waiting for first tick
  runDispatchCycle().catch((err) => {
    console.error("[Uptime Scheduler] Initial sweep error:", err);
  });

  return {
    intervalSeconds,
    dispatchLimit,
    runDispatchCycle,
    close: async () => {
      stopped = true;
      clearInterval(timer);
    },
  };
};

/**
 * Sets jittered nextCheckAt = now + random(0, intervalMs) for a newly created or resumed monitor,
 * and optionally enqueues an immediate 1-monitor probe check (preserving the initial stagger).
 *
 * @param {object} monitor
 * @param {string|null} roomId
 * @param {{ immediate?: boolean }} [options]
 */
export const createUptimeScheduler = async (monitor, roomId, options = {}) => {
  const rawId = monitor.id ?? monitor._id;
  const parsedId = typeof rawId === "number" ? rawId : parseInt(rawId, 10);
  const monitorId = parsedId?.toString();
  const schedulerId = `uptime-monitor:${monitorId}`;
  const rawUserId = monitor.userId ?? monitor.user?.id ?? monitor.user?._id;
  const userId = rawUserId?.toString();
  const targetRoomId = roomId || (userId ? `user:${userId}` : null);
  const runnerId =
    monitor.runnerId !== undefined && monitor.runnerId !== null
      ? Number(monitor.runnerId)
      : null;

  const immediate = options.immediate !== false;
  const jitterNextCheckAt = computeInitialNextCheckAt(monitor.interval);

  if (!Number.isNaN(parsedId)) {
    await prisma.uptimeMonitor
      .update({
        where: { id: parsedId },
        data: {
          nextCheckAt: jitterNextCheckAt,
        },
      })
      .catch(() => null);
  }

  // Send an immediate 1-monitor batch job for interactive UI feedback while flagging
  // preserveInitialJitter so handleBatchJob doesn't overwrite the staggered cadence.
  let jobId = null;
  if (immediate && !Number.isNaN(parsedId)) {
    jobId = await enqueueUptimeBatch([parsedId], runnerId, {
      preserveInitialJitter: true,
    });
  }

  return {
    schedulerId,
    jobId,
    roomId: targetRoomId,
    nextCheckAt: jitterNextCheckAt,
  };
};

export const updateUptimeScheduler = async (monitor, roomId, options = {}) => {
  return createUptimeScheduler(monitor, roomId, options);
};

export const removeUptimeScheduler = async (monitorId, roomId) => {
  const schedulerId = `uptime-monitor:${monitorId}`;
  return {
    schedulerId,
    monitorId: monitorId?.toString(),
    roomId,
  };
};

export default {
  startUptimeScheduler,
  createUptimeScheduler,
  updateUptimeScheduler,
  removeUptimeScheduler,
  dispatchDueMonitors,
  resetMonitorNextCheckOnFailure,
  getUptimeDispatcherMetrics,
  computeInitialJitterMs,
  computeInitialNextCheckAt,
  getIntervalMs,
};
