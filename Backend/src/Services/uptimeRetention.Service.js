import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { prisma } from "../config/db.prismaSQL.js";
import { boss } from "../queue/boss.js";
import {
  getUptimeResultRetentionDays,
  getUptimeRetentionChunkSize,
  getUptimeRetentionCron,
} from "../config/uptime.config.js";

export const UPTIME_RETENTION_QUEUE_NAME = "uptime-result-retention";

const DEFAULT_PAUSE_MS = 100;

/**
 * NOTE ON FUTURE SCALING (Partitioning):
 * At 1,000–2,000+ monitors on 1-minute intervals (~1.4M–2.9M rows/day), chunked DELETE
 * keeps individual locks short, but VACUUM / index maintenance still grows over time.
 * As a future step (beyond this retention job), migrate "UptimeResult" to PostgreSQL
 * monthly range partitioning on "checkedAt" so expired months can be dropped via
 * instant metadata operations (DROP TABLE / DETACH PARTITION) with zero vacuum bloat.
 */

/**
 * Deletes UptimeResult rows older than `retentionDays` (default UPTIME_RESULT_RETENTION_DAYS = 30)
 * in bounded chunks (default 10,000 rows per statement) with a short pause between chunks
 * to avoid long locks, WAL spikes, and autovacuum starvation.
 *
 * Uses existing index UptimeResult_checkedAt_idx on ("checkedAt").
 *
 * @param {object} [options]
 * @param {number} [options.retentionDays]
 * @param {number} [options.chunkSize]
 * @param {number} [options.pauseMs=100]
 * @param {Date} [options.cutoff] - Explicit cutoff override (useful for deterministic testing)
 * @param {number} [options.maxChunks] - Optional safety bound for testing
 * @returns {Promise<{ deletedTotal: number, chunks: number, retentionDays: number, cutoff: string, durationMs: number }>}
 */
export const purgeExpiredUptimeResults = async (options = {}) => {
  const startedMs = performance.now();
  const retentionDays =
    Number.isInteger(options.retentionDays) && options.retentionDays > 0
      ? options.retentionDays
      : getUptimeResultRetentionDays();
  const chunkSize =
    Number.isInteger(options.chunkSize) && options.chunkSize > 0
      ? options.chunkSize
      : getUptimeRetentionChunkSize();
  const pauseMs =
    Number.isFinite(options.pauseMs) && options.pauseMs >= 0
      ? Math.trunc(options.pauseMs)
      : DEFAULT_PAUSE_MS;
  const maxChunks =
    Number.isInteger(options.maxChunks) && options.maxChunks > 0
      ? options.maxChunks
      : Infinity;

  const cutoffDate =
    options.cutoff instanceof Date
      ? options.cutoff
      : new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const cutoffIso = cutoffDate.toISOString();

  let deletedTotal = 0;
  let chunks = 0;

  while (chunks < maxChunks) {
    const deleted = await prisma.$executeRaw`
      DELETE FROM "UptimeResult"
      WHERE id IN (
        SELECT id
        FROM "UptimeResult"
        WHERE "checkedAt" < (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
        ORDER BY "checkedAt" ASC
        LIMIT ${chunkSize}::int
      )
    `;

    const deletedCount = Number(deleted || 0);
    chunks++;
    deletedTotal += deletedCount;

    if (deletedCount < chunkSize) {
      break;
    }

    if (pauseMs > 0 && chunks < maxChunks) {
      await sleep(pauseMs);
    }
  }

  const durationMs = Math.round(performance.now() - startedMs);

  console.log(
    JSON.stringify({
      event: "uptime.retention_purge",
      retentionDays,
      cutoff: cutoffIso,
      chunkSize,
      chunks,
      deletedTotal,
      durationMs,
    })
  );

  return {
    deletedTotal,
    chunks,
    retentionDays,
    cutoff: cutoffIso,
    durationMs,
  };
};

/**
 * Registers or updates the daily off-peak pg-boss cron schedule for UptimeResult retention.
 */
export const initUptimeRetentionScheduler = async () => {
  const cronExpr = getUptimeRetentionCron();
  try {
    const schedules = await boss.getSchedules().catch(() => []);
    const existing = schedules.find(
      (s) => s.name === UPTIME_RETENTION_QUEUE_NAME
    );

    if (!existing || existing.cron !== cronExpr) {
      await boss.schedule(
        UPTIME_RETENTION_QUEUE_NAME,
        cronExpr,
        {},
        {
          tz: "UTC",
          expireInSeconds: 600,
          retryLimit: 1,
          onComplete: false,
        }
      );
      console.log(
        `[Uptime Retention] Scheduled daily purge '${UPTIME_RETENTION_QUEUE_NAME}' (${cronExpr} UTC).`
      );
    }
  } catch (err) {
    console.error(
      "[Uptime Retention] Failed to register schedule in pg-boss:",
      err
    );
  }
};

/**
 * Starts the pg-boss worker listening for the daily off-peak UptimeResult retention job.
 *
 * @returns {Promise<{ workerId: string, close: () => Promise<void> }>}
 */
export const startUptimeRetentionScheduler = async () => {
  await initUptimeRetentionScheduler();

  const workerId = await boss.work(
    UPTIME_RETENTION_QUEUE_NAME,
    { teamSize: 1, teamConcurrency: 1, newJobCheckInterval: 5000 },
    async () => {
      return purgeExpiredUptimeResults();
    }
  );

  console.log(
    `[Uptime Retention] Worker active on '${UPTIME_RETENTION_QUEUE_NAME}' (retention=${getUptimeResultRetentionDays()}d, chunk=${getUptimeRetentionChunkSize()}).`
  );

  return {
    workerId,
    close: async () => {
      await boss.offWork(workerId).catch(() => {});
    },
  };
};

export default {
  UPTIME_RETENTION_QUEUE_NAME,
  purgeExpiredUptimeResults,
  initUptimeRetentionScheduler,
  startUptimeRetentionScheduler,
};
