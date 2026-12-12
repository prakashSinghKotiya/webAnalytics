import { boss } from "../queue/boss.js";
import {
  aggregateAllMonitors,
  finalizePreviousMonths,
} from "./monthlyStats.Service.js";

export const MONTHLY_STATS_QUEUE_NAME = "monthly-stats-aggregator";
export const monthlyStatsQueueName = MONTHLY_STATS_QUEUE_NAME;

/**
 * Registers the 6-hour recurring pg-boss cron schedule for monthly aggregation.
 * Cron pattern: '0 *\/6 * * *' (runs at 00:00, 06:00, 12:00, 18:00 UTC).
 */
export const initMonthlyStatsScheduler = async () => {
  try {
    const schedules = await boss.getSchedules().catch(() => []);
    const exists = schedules.some((s) => s.name === monthlyStatsQueueName);
    if (!exists) {
      await boss.schedule(monthlyStatsQueueName, "0 */6 * * *", {});
      console.log(
        `[MonthlyStats Scheduler] Registered pg-boss recurring schedule for '${monthlyStatsQueueName}'.`
      );
    }
  } catch (err) {
    console.error(
      "[MonthlyStats Scheduler] Failed to register schedule in pg-boss:",
      err
    );
  }
};

/**
 * Starts the pg-boss worker listening for the 6-hour aggregation cron tick.
 * Calls aggregateAllMonitors() and then finalizes completed previous months.
 *
 * @returns {Promise<{ workerId: string, close: () => Promise<void> }>}
 */
export const startMonthlyStatsScheduler = async () => {
  await initMonthlyStatsScheduler();

  const workerId = await boss.work(
    monthlyStatsQueueName,
    { teamSize: 1, teamConcurrency: 1, newJobCheckInterval: 5000 },
    async (job) => {
      console.log(
        `[MonthlyStats Scheduler] Running scheduled 6-hour aggregation (job ${job?.id || "manual"})...`
      );
      try {
        const stats = await aggregateAllMonitors();
        console.log(
          `[MonthlyStats Scheduler] Aggregation completed: ${stats.processed} monitor(s) processed (${stats.totalRows} check rows), ${stats.failed} failed.`
        );
      } catch (err) {
        console.error(
          "[MonthlyStats Scheduler] Error during scheduled aggregation:",
          err
        );
        throw err;
      }
    }
  );

  console.log(
    `[MonthlyStats Scheduler] Worker active and listening for cron ticks on '${monthlyStatsQueueName}'.`
  );

  return {
    workerId,
    close: async () => {
      await boss.offWork(workerId).catch(() => {});
    },
  };
};

export default {
  startMonthlyStatsScheduler,
  initMonthlyStatsScheduler,
  monthlyStatsQueueName,
};
