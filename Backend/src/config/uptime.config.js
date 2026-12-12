/**
 * Centralized configuration helpers for the uptime monitoring pipeline.
 * All settings read from environment variables with validated, safe defaults.
 */

const warnedInvalidKeys = new Set();

const warnOnce = (key, message) => {
  if (warnedInvalidKeys.has(key)) return;
  warnedInvalidKeys.add(key);
  console.warn(`[Uptime Config] ${message}`);
};

const parseBoundedInt = (envName, fallback, min, max) => {
  const raw = process.env[envName];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    warnOnce(
      envName,
      `${envName}="${raw}" is not a valid number; falling back to default ${fallback}.`
    );
    return fallback;
  }

  const truncated = Math.trunc(parsed);
  if (truncated < min || truncated > max) {
    const clamped = Math.min(max, Math.max(min, truncated));
    warnOnce(
      envName,
      `${envName}=${truncated} is outside allowed range [${min}, ${max}]; clamped to ${clamped}.`
    );
    return clamped;
  }

  return truncated;
};

/**
 * Number of batch jobs each pg-boss uptime worker processes concurrently.
 * Maps consistently to both pg-boss `teamSize` and `teamConcurrency`.
 */
export const getUptimeWorkerConcurrency = () =>
  parseBoundedInt("UPTIME_WORKER_CONCURRENCY", 10, 1, 100);

/**
 * Number of monitors dispatched per batch job (default 50, min 10, max 100).
 */
export const getUptimeBatchSize = () =>
  parseBoundedInt("UPTIME_BATCH_SIZE", 50, 10, 100);

/**
 * Single-attempt pg-boss job expiration timeout in seconds (default 60s).
 */
export const getUptimeBatchExpireSeconds = () =>
  parseBoundedInt("UPTIME_BATCH_EXPIRE_SECONDS", 60, 15, 600);

/**
 * Outbound HTTP timeout (ms) for remote lambda/http runner calls (default 50,000ms).
 * Kept below UPTIME_BATCH_EXPIRE_SECONDS so fetch aborts cleanly before pg-boss expires the job.
 */
export const getUptimeRunnerTimeoutMs = () =>
  parseBoundedInt("UPTIME_RUNNER_TIMEOUT_MS", 50_000, 5_000, 120_000);

/**
 * Maximum dispatcher lease ceiling in seconds (default 150s).
 */
export const getUptimeLeaseCapSeconds = () =>
  parseBoundedInt("UPTIME_LEASE_SECONDS", 150, 30, 600);

/**
 * Number of days to retain raw UptimeResult rows before daily chunked purge (default 30).
 */
export const getUptimeResultRetentionDays = () =>
  parseBoundedInt("UPTIME_RESULT_RETENTION_DAYS", 30, 1, 3650);

/**
 * Number of expired UptimeResult rows deleted per chunk during retention cleanup (default 10000).
 */
export const getUptimeRetentionChunkSize = () =>
  parseBoundedInt("UPTIME_RESULT_RETENTION_CHUNK_SIZE", 10_000, 100, 50_000);

/**
 * Off-peak UTC cron schedule for UptimeResult retention cleanup (default 03:15 UTC daily).
 */
export const getUptimeRetentionCron = () => {
  const raw = process.env.UPTIME_RESULT_RETENTION_CRON;
  return raw && String(raw).trim() ? String(raw).trim() : "15 3 * * *";
};

/**
 * Dispatcher sweep cadence in seconds (default 10s, min 2s, max 60s).
 */
export const getUptimeDispatchIntervalSeconds = () =>
  parseBoundedInt("UPTIME_DISPATCH_INTERVAL_SECONDS", 10, 2, 60);

/**
 * Maximum due monitors acquired per dispatcher sweep (default 1000, min 10, max 10000).
 * When acquired count equals this limit, the dispatcher immediately loops to drain backlog.
 */
export const getUptimeDispatchLimit = () =>
  parseBoundedInt("UPTIME_DISPATCH_LIMIT", 1000, 10, 10_000);

/**
 * Overall batch deadline (ms) for local runner execution (default 45000ms).
 */
export const getUptimeBatchDeadlineMs = () =>
  parseBoundedInt("UPTIME_BATCH_DEADLINE_MS", 45_000, 5_000, 110_000);

/**
 * Single HTTP check attempt timeout in milliseconds (default 10000ms).
 */
export const getUptimeCheckTimeoutMs = () =>
  parseBoundedInt("UPTIME_CHECK_TIMEOUT_MS", 10_000, 1_000, 60_000);

/**
 * Response latency threshold (ms) at or above which a healthy HTTP check is marked DEGRADED (default 3000ms).
 */
export const getUptimeDegradedThresholdMs = () =>
  parseBoundedInt("UPTIME_DEGRADED_THRESHOLD_MS", 3_000, 100, 600_000);

/**
 * Computes the dispatcher safety lease in seconds for a given monitor interval:
 *   lease = min(UPTIME_LEASE_SECONDS, max(2 * batchExpireSeconds, intervalSeconds * 2))
 * Keeps short intervals (e.g. 1m => 120s) shorter than the 150s max ceiling.
 *
 * @param {number} intervalMs
 * @returns {number} Lease duration in seconds
 */
export const computeLeaseSeconds = (intervalMs) => {
  const capSeconds = getUptimeLeaseCapSeconds();
  const minExpireLease = 2 * getUptimeBatchExpireSeconds();
  const safeIntervalSeconds = Math.max(
    1,
    Math.ceil((Number(intervalMs) || 300_000) / 1000)
  );
  const intervalLease = safeIntervalSeconds * 2;
  return Math.min(capSeconds, Math.max(minExpireLease, intervalLease));
};

export default {
  getUptimeWorkerConcurrency,
  getUptimeBatchSize,
  getUptimeBatchExpireSeconds,
  getUptimeRunnerTimeoutMs,
  getUptimeLeaseCapSeconds,
  getUptimeResultRetentionDays,
  getUptimeRetentionChunkSize,
  getUptimeRetentionCron,
  getUptimeDispatchIntervalSeconds,
  getUptimeDispatchLimit,
  getUptimeBatchDeadlineMs,
  getUptimeCheckTimeoutMs,
  getUptimeDegradedThresholdMs,
  computeLeaseSeconds,
};
