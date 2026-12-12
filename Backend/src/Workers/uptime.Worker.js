import { performance } from "node:perf_hooks";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.prismaSQL.js";
import {
  boss,
  uptimeBatchQueueName,
  uptimeQueueName,
} from "../queue/uptime.queue.js";
import { sendSiteDownEmail } from "../Services/SenddOtp.Service.js";
import {
  runBatch,
  getRunnerById,
  getDefaultRunner,
} from "../Services/runners/index.js";
import {
  getIntervalMs,
  resetMonitorNextCheckOnFailure,
} from "../Services/uptimeScheduler.Service.js";
import {
  evaluateMonitorResult,
  REACHABILITY_FAILURE_REASONS,
  NON_ALERTABLE_FAILURE_REASONS,
} from "../Services/uptimeChecker.Service.js";
import { getUptimeWorkerConcurrency } from "../config/uptime.config.js";

export {
  evaluateMonitorResult,
  REACHABILITY_FAILURE_REASONS,
  NON_ALERTABLE_FAILURE_REASONS,
};

const CONCURRENCY = getUptimeWorkerConcurrency();
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;
const MAX_STALE_TIMESTAMP_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Resolves the per-monitor check start timestamp from the runner result,
 * falling back to `fallbackDate` if missing, invalid, or implausibly skewed.
 *
 * @param {object|null|undefined} rawResult
 * @param {Date} fallbackDate
 * @returns {Date}
 */
export const resolveMonitorCheckedAt = (rawResult, fallbackDate) => {
  const rawTs = rawResult?.timestamp;
  if (rawTs === null || rawTs === undefined || rawTs === "") {
    return fallbackDate;
  }

  const parsed = rawTs instanceof Date ? new Date(rawTs.getTime()) : new Date(rawTs);
  const parsedMs = parsed.getTime();
  if (Number.isNaN(parsedMs)) {
    return fallbackDate;
  }

  const refMs = fallbackDate.getTime();
  if (
    parsedMs > refMs + MAX_FUTURE_CLOCK_SKEW_MS ||
    parsedMs < refMs - MAX_STALE_TIMESTAMP_AGE_MS
  ) {
    return fallbackDate;
  }

  return parsed;
};

/**
 * Computes drift-free nextCheckAt = checkedAt + intervalMs, clamped to nowMs
 * if already in the past so the monitor is acquired on the next sweep without
 * leaving nextCheckAt behind by more than the interval.
 *
 * @param {Date} checkedAt
 * @param {number} intervalMs
 * @param {number} [nowMs=Date.now()]
 * @returns {Date}
 */
export const computeNextCheckAt = (
  checkedAt,
  intervalMs,
  nowMs = Date.now(),
  options = {}
) => {
  const candidateMs = checkedAt.getTime() + intervalMs;
  if (candidateMs > nowMs) {
    return new Date(candidateMs);
  }

  // Clamp overdue checks to nowMs; optionally apply deterministic sub-tick spread
  // so multiple clamped monitors in the same batch do not re-collapse to one instant.
  const spreadMs = Number(options.staggerSpreadMs) || 0;
  const monitorId = Number(options.monitorId) || 0;
  const deterministicOffset =
    spreadMs > 0 && monitorId > 0
      ? (monitorId % 10) * Math.floor(spreadMs / 10)
      : 0;

  return new Date(nowMs + deterministicOffset);
};

/**
 * Builds a single parameterized SQL statement to update N UptimeMonitor rows
 * via UPDATE ... FROM (VALUES ...).
 * Preserves all fields previously set by prisma.uptimeMonitor.update():
 *   - lastResult (jsonb)
 *   - lastCheckedAt (timestamp(3) UTC)
 *   - nextCheckAt (timestamp(3) UTC, omitted/preserved via COALESCE when missing from runner)
 *   - updatedAt (timestamp(3) UTC, matching Prisma @updatedAt)
 *
 * @param {Array<{ id: number, lastResultJson: string, lastCheckedAtIso: string, nextCheckAtIso: string|null }>} rows
 * @returns {import("@prisma/client").Prisma.Sql}
 */
export const buildBatchMonitorUpdateSql = (rows) => {
  const valueRows = rows.map(
    (row) => Prisma.sql`(
      ${row.id}::int,
      ${row.lastResultJson}::jsonb,
      (${row.lastCheckedAtIso}::timestamptz AT TIME ZONE 'UTC'),
      (${row.nextCheckAtIso}::timestamptz AT TIME ZONE 'UTC')
    )`
  );

  return Prisma.sql`
    UPDATE "UptimeMonitor" AS m
    SET
      "lastResult" = v."lastResult",
      "lastCheckedAt" = v."lastCheckedAt",
      "nextCheckAt" = COALESCE(v."nextCheckAt", m."nextCheckAt"),
      "updatedAt" = (NOW() AT TIME ZONE 'UTC')
    FROM (VALUES ${Prisma.join(valueRows)}) AS v("id", "lastResult", "lastCheckedAt", "nextCheckAt")
    WHERE m."id" = v."id"
  `;
};

// Starvation prevention: limit concurrent executions of slow remote HTTP runners
const REMOTE_CONCURRENCY_LIMIT =
  Number(process.env.UPTIME_REMOTE_RUNNER_MAX_CONCURRENCY) || 2;
let activeRemoteChecks = 0;
const remoteWaitQueue = [];

const acquireRemoteSlot = async () => {
  if (activeRemoteChecks < REMOTE_CONCURRENCY_LIMIT) {
    activeRemoteChecks++;
    return;
  }
  return new Promise((resolve) => remoteWaitQueue.push(resolve));
};

const releaseRemoteSlot = () => {
  activeRemoteChecks = Math.max(0, activeRemoteChecks - 1);
  if (remoteWaitQueue.length > 0) {
    const next = remoteWaitQueue.shift();
    activeRemoteChecks++;
    next();
  }
};


// By default, HTTP status codes alone (e.g. 403, 404, 500, 503) do NOT trigger a DOWN
// status or email alert when DNS resolution and TTFB succeeded; they are classified as DEGRADED.
// Alerts trigger only on actual reachability/transport failures (DNS, TTFB, timeout, SSL, TCP).
export const ALERTABLE_HTTP_STATUS_CODES = Object.freeze(new Set());

/**
 * Returns the active Set of explicitly configured alertable HTTP status codes (empty by default).
 * Supports optional environment variable override via UPTIME_ALERT_STATUS_CODES (comma-separated).
 */
export const getAlertableStatusCodes = () => {
  if (process.env.UPTIME_ALERT_STATUS_CODES) {
    const parsed = process.env.UPTIME_ALERT_STATUS_CODES.split(",")
      .map((c) => parseInt(c.trim(), 10))
      .filter((c) => Number.isInteger(c));
    if (parsed.length > 0) {
      return new Set(parsed);
    }
  }
  return ALERTABLE_HTTP_STATUS_CODES;
};

/**
 * Checks whether a given HTTP status code is explicitly configured in the alertable status set.
 */
export const isAlertableStatusCode = (statusCode, customSet = null) => {
  if (statusCode === null || statusCode === undefined) return false;
  const code = typeof statusCode === "number" ? statusCode : parseInt(statusCode, 10);
  if (!Number.isInteger(code)) return false;
  const targetSet = customSet || getAlertableStatusCodes();
  return targetSet.has(code);
};

export const processResult = async (monitor, result, checkedAt, options = {}) => {
  const acceptedStatusCodes =
    options.acceptedStatusCodes instanceof Set
      ? options.acceptedStatusCodes
      : Array.isArray(options.acceptedStatusCodes)
      ? new Set(options.acceptedStatusCodes.map(Number).filter(Number.isInteger))
      : undefined;

  const evaluation = evaluateMonitorResult(result, {
    isMissingFromRunner: Boolean(options.isMissingFromRunner),
    acceptedStatusCodes,
  });

  const effectiveResult = evaluation.normalizedResult;
  const parsedHttpStatus = evaluation.parsedHttpStatus;
  const isDown = evaluation.isDown;
  const isDegraded = evaluation.isDegraded;
  const isUp = evaluation.isUp;

  // Optional explicit HTTP status code override if configured by caller/env
  let alertableSet = null;
  if (options.alertableStatusCodes) {
    alertableSet =
      options.alertableStatusCodes instanceof Set
        ? options.alertableStatusCodes
        : new Set(
            (Array.isArray(options.alertableStatusCodes) ? options.alertableStatusCodes : [])
              .map(Number)
              .filter(Number.isInteger)
          );
  } else {
    alertableSet = getAlertableStatusCodes();
  }

  const hasExplicitAlertableStatus = isAlertableStatusCode(parsedHttpStatus, alertableSet);

  // Send down email ONLY on true reachability failures (DNS fail, TTFB fail, timeout, SSL/TCP fail),
  // excluding internal/runner faults (ABORTED, BLOCKED_TARGET, INVALID_URL, RUNNER_MISSING),
  // unless an HTTP status code was explicitly opted into alerting.
  const isAlertableDowntime =
    (isDown &&
      !options.isMissingFromRunner &&
      !NON_ALERTABLE_FAILURE_REASONS.has(effectiveResult.reason) &&
      options.alertOnNetworkErrors !== false) ||
    hasExplicitAlertableStatus;

  let alertSent = false;
  let alertError = null;

  if (isDown || hasExplicitAlertableStatus) {
    const userEmail = monitor.user?.email || options.userEmail;
    const userName = monitor.user?.name || "User";

    if (!isAlertableDowntime) {
      console.log(
        `[Uptime Worker] Site ${monitor.url} check failed internally/non-alertable (Reason: ${
          effectiveResult?.reason || "N/A"
        }, HTTP: ${parsedHttpStatus ?? "N/A"}). Skipping alert email to ${userEmail || "user"}.`
      );
    } else {
      // Alert deduplication / cooldown:
      const previousResult = monitor.lastResult;
      const wasPreviouslyDown = Boolean(
        previousResult &&
          (previousResult.status === "DOWN" || previousResult.status === "down")
      );
      const lastAlertSentAt = previousResult?.lastAlertSentAt
        ? new Date(previousResult.lastAlertSentAt).getTime()
        : 0;

      // Cooldown between repeated DOWN notifications (default 30 mins)
      const ALERT_COOLDOWN_MS =
        Number(process.env.UPTIME_ALERT_COOLDOWN_MS) || 30 * 60 * 1000;
      const isThrottleDisabled = process.env.UPTIME_ALERT_THROTTLE === "false";
      const shouldSendAlert =
        isThrottleDisabled ||
        !wasPreviouslyDown ||
        Date.now() - lastAlertSentAt >= ALERT_COOLDOWN_MS ||
        Boolean(options.forceAlert);

      if (userEmail && shouldSendAlert) {
        console.log(
          `[Uptime Worker] Site ${monitor.url} is DOWN (Reason: ${
            effectiveResult?.reason || "ERROR"
          }, DNS: ${effectiveResult?.DNSTime ?? "FAIL"}, TTFB: ${
            effectiveResult?.ttfb ?? "FAIL"
          }). Dispatching alert email to ${userEmail}...`
        );
        try {
          const mailSender =
            typeof options.sendEmail === "function" ? options.sendEmail : sendSiteDownEmail;
          const emailRes = await mailSender({
            to: userEmail,
            userName,
            url: monitor.url,
            monitorId: monitor.id,
            result: effectiveResult,
            checkedAt,
            hostinginfo: monitor.hostinginfo,
          });

          if (emailRes?.success) {
            alertSent = true;
            console.log(
              `[Uptime Worker] Alert email dispatched successfully to ${userEmail} for monitor ${monitor.id}`
            );
          } else if (emailRes?.skipped) {
            console.warn(
              `[Uptime Worker] Alert email skipped for ${userEmail}: ${emailRes.error}`
            );
          } else {
            alertError = emailRes?.error || "Unknown email failure";
            console.error(
              `[Uptime Worker] Failed to send alert email to ${userEmail}:`,
              alertError
            );
          }
        } catch (mailErr) {
          alertError = mailErr.message;
          console.error(
            `[Uptime Worker] Exception sending alert email to ${userEmail}:`,
            mailErr.message
          );
        }
      } else if (userEmail && wasPreviouslyDown && !shouldSendAlert) {
        console.log(
          `[Uptime Worker] Site ${monitor.url} is still DOWN. Alert email throttled (last alert sent at ${new Date(
            lastAlertSentAt
          ).toISOString()}).`
        );
      } else if (!userEmail) {
        console.warn(
          `[Uptime Worker] No user email found for monitor ${monitor.id} (userId: ${monitor.userId}). Cannot send alert email.`
        );
      }
    }
  } else if (isDegraded) {
    console.log(
      `[Uptime Worker] Site ${monitor.url} is DEGRADED (HTTP: ${
        parsedHttpStatus ?? "N/A"
      }, Reason: ${effectiveResult?.reason || "DEGRADED"}, DNS: ${
        effectiveResult?.DNSTime ?? "N/A"
      }ms, TTFB: ${effectiveResult?.ttfb ?? "N/A"}ms). Marked DEGRADED without down alert.`
    );
  }

  // Build metadata to persist in uptimeMonitor.lastResult
  const lastResultData = {
    ...effectiveResult,
    alertSent,
    lastAlertSentAt: alertSent
      ? checkedAt.toISOString()
      : isDown && monitor.lastResult?.lastAlertSentAt
      ? monitor.lastResult.lastAlertSentAt
      : null,
  };

  return {
    monitorId: monitor.id,
    userId: monitor.userId,
    interval: monitor.interval,
    result: effectiveResult,
    lastResultData,
    status: isUp ? "up" : "down",
    isDegraded,
    alertSent,
    alertError: alertError || undefined,
  };
};

/**
 * Handles execution of a batch check job.
 */
export const handleBatchJob = async (job) => {
  const jobStartedMs = performance.now();
  const { monitorIds, runnerId } = job.data || {};
  const rawIds =
    monitorIds ||
    (job.data?.monitorId != null ? [job.data.monitorId] : []);

  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    console.warn(`[Uptime Worker] Job ${job.id} contained no monitor IDs. Skipping.`);
    return { runnerName: "none", items: [] };
  }

  const parsedIds = rawIds
    .map((id) => (typeof id === "number" ? id : parseInt(id, 10)))
    .filter((id) => !Number.isNaN(id));

  if (parsedIds.length === 0) {
    console.warn(`[Uptime Worker] Job ${job.id} contained only invalid monitor IDs.`);
    return { runnerName: "none", items: [] };
  }

  try {
    // Resolve the assigned runner or fallback to system default runner
    let resolvedRunner = null;
    if (runnerId !== undefined && runnerId !== null) {
      resolvedRunner = await getRunnerById(runnerId);
      if (!resolvedRunner || !resolvedRunner.isActive) {
        console.warn(
          `[Uptime Worker] Job ${job.id}: Runner ID ${runnerId} is ${
            !resolvedRunner ? "missing/deleted" : "inactive/disabled"
          }. Falling back to system default runner.`
        );
        resolvedRunner = await getDefaultRunner();
      }
    } else {
      // Old queued jobs or default monitor batches use system default runner
      resolvedRunner = await getDefaultRunner();
    }

    // 1. Load active monitors (skip paused/deleted)
    const monitors = await prisma.uptimeMonitor.findMany({
      where: {
        id: { in: parsedIds },
        status: "active",
      },
      select: {
        id: true,
        userId: true,
        url: true,
        interval: true,
        status: true,
        nextCheckAt: true,
        hostinginfo: true,
        lastResult: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    if (!monitors || monitors.length === 0) {
      console.log(
        `[Uptime Worker] Job ${job.id}: none of the ${parsedIds.length} monitors are active. Skipping.`
      );
      return { runnerName: "none", items: [] };
    }

    // 2. Dispatch batch check to the resolved runner (with remote concurrency isolation)
    const isRemote = resolvedRunner?.type === "http";
    if (isRemote) {
      await acquireRemoteSlot();
    }

    let runnerName = "none";
    let results = [];
    try {

      console.warn(
  JSON.stringify({
    event: "uptime.batch_started",
    jobId: job.id,
    runnerName: resolvedRunner?.name || "Main Server",
    runnerType: resolvedRunner?.type || "local", // "lambda" (AWS) or "local"
    monitorsInBatch: monitors.length,
  })
);

      const batchPayload = monitors.map((m) => ({ id: m.id, url: m.url }));
      const batchRun = await runBatch(batchPayload, resolvedRunner);
      runnerName = batchRun.runnerName;
      results = batchRun.results;

      console.warn(
  JSON.stringify({
    event: "uptime.batch_started",
    jobId: job.id,
    runnerName: resolvedRunner?.name || "Main Server",
    runnerType: resolvedRunner?.type || "local", // "lambda" (AWS) or "local"
    monitorsInBatch: monitors.length,
  })
);
    } finally {
      if (isRemote) {
        releaseRemoteSlot();
      }
    }

    const batchFallbackCheckedAt = new Date();

    const resultMap = new Map();
    if (Array.isArray(results)) {
      for (const r of results) {
        if (r && r.monitorId != null) {
          resultMap.set(Number(r.monitorId), r.result);
        }
      }
    }

    // 3. Process each monitor result using its own per-monitor checkedAt timestamp
    const processedList = [];
    let missingCount = 0;
    for (const monitor of monitors) {
      const rawResult = resultMap.get(monitor.id);
      const isMissingFromRunner = !rawResult;
      if (isMissingFromRunner) missingCount++;

      const monitorCheckedAt = resolveMonitorCheckedAt(
        rawResult,
        batchFallbackCheckedAt
      );

      let checkResult;
      if (isMissingFromRunner) {
        console.warn(
          `[Uptime Worker] Monitor ${monitor.id} (${monitor.url}) missing from runner response (${runnerName}). Treating as failed check; lease preserved for retry.`
        );
        checkResult = {
          status: "DOWN",
          reason: "RUNNER_MISSING",
          error: "Check execution incomplete or missing response",
          timestamp: monitorCheckedAt.toISOString(),
        };
      } else {
        checkResult = {
          ...rawResult,
        };
      }

      const processed = await processResult(monitor, checkResult, monitorCheckedAt, {
        forceAlert: Boolean(job.data?.forceAlert),
        isMissingFromRunner,
      });

      processedList.push({
        ...processed,
        checkedAt: monitorCheckedAt,
        existingNextCheckAt: monitor.nextCheckAt,
        url: monitor.url,
        hostinginfo: monitor.hostinginfo,
        isMissingFromRunner,
      });
    }

    // 4. Persist in a single short $transaction (no network/SMTP I/O inside):
    // - Skip storing results whose reason === "ABORTED"
    // - uptimeResult.createMany (persists runnerName in ADMIN-ONLY column)
    // - single parameterized batch UPDATE of lastResult, lastCheckedAt, nextCheckAt, updatedAt
    const resultsToInsert = [];
    const monitorUpdateRows = [];
    const persistNowMs = Date.now();
    const preserveInitialJitter = Boolean(job.data?.preserveInitialJitter);

    for (const item of processedList) {
      if (item.result?.reason === "ABORTED") {
        console.log(
          `[Uptime Worker] Skipping storage for aborted check on monitor ${item.monitorId}`
        );
        continue;
      }

      resultsToInsert.push({
        monitorId: item.monitorId,
        userId: item.userId,
        result: item.result,
        runnerName, // ADMIN-ONLY column for debugging & latency comparison
        checkedAt: item.checkedAt,
      });

      const intervalMs = getIntervalMs(item.interval);
      const keepExistingJitter =
        preserveInitialJitter &&
        item.existingNextCheckAt instanceof Date &&
        item.existingNextCheckAt.getTime() > persistNowMs;

      // Preserve nextCheckAt (NULL => COALESCE keeps DB value) when missing from runner
      // or when an immediate creation/resume probe runs before the monitor's initial staggered slot.
      const nextCheckAtIso =
        item.isMissingFromRunner || keepExistingJitter
          ? null
          : computeNextCheckAt(item.checkedAt, intervalMs, persistNowMs, {
              monitorId: item.monitorId,
              staggerSpreadMs: Math.min(3000, Math.floor(intervalMs / 4)),
            }).toISOString();

      monitorUpdateRows.push({
        id: item.monitorId,
        lastResultJson: JSON.stringify(item.lastResultData),
        lastCheckedAtIso: item.checkedAt.toISOString(),
        nextCheckAtIso,
      });
    }

    const txOps = [];
    if (resultsToInsert.length > 0) {
      txOps.push(
        prisma.uptimeResult.createMany({
          data: resultsToInsert,
        })
      );
    }
    if (monitorUpdateRows.length > 0) {
      txOps.push(
        prisma.$executeRaw(buildBatchMonitorUpdateSql(monitorUpdateRows))
      );
    }

    if (txOps.length > 0) {
      await prisma.$transaction(txOps);
    }

    // 5. Construct socket item payloads for queue completion events (omits runner details)
    const socketItems = processedList
      .filter((item) => item.result?.reason !== "ABORTED")
      .map((item) => ({
        jobId: job.id,
        monitorId: item.monitorId.toString(),
        userId: item.userId.toString(),
        roomId: `user:${item.userId}`,
        url: item.url,
        result: item.result,
        status: item.status,
        hostinginfo: item.hostinginfo || null,
        alertSent: item.alertSent,
        alertError: item.alertError,
      }));

    const durationMs = Math.round(performance.now() - jobStartedMs);
    const upCount = socketItems.filter((i) => i.result?.status === "UP").length;
    const degradedCount = socketItems.filter((i) => i.result?.status === "DEGRADED").length;
    const downCount = socketItems.filter((i) => i.status === "down").length;

    console.log(
      JSON.stringify({
        event: "uptime.batch_completed",
        jobId: job.id,
        runnerName,
        batchSize: monitors.length,
        processed: socketItems.length,
        up: upCount,
        degraded: degradedCount,
        down: downCount,
        missing: missingCount,
        durationMs,
      })
    );

    return {
      runnerName,
      items: socketItems,
    };
  } catch (err) {
    // Only reset nextCheckAt when retries are exhausted; otherwise pg-boss retries the same job
    const retryCount = Number(job?.retrycount ?? 0);
    const retryLimit = Number(job?.retrylimit ?? 1);
    const willRetry = retryCount < retryLimit;

    let resetCount = 0;
    if (!willRetry) {
      resetCount = await resetMonitorNextCheckOnFailure(parsedIds, {
        batchId: job.id,
        state: "failed",
        reason: err?.message,
      });
    }

    console.warn(
      JSON.stringify({
        event: "uptime.batch_failed",
        batchId: job.id,
        monitorCount: parsedIds.length,
        retryCount,
        retryLimit,
        willRetry,
        resetCount,
        error: err?.message || "Unknown batch error",
      })
    );

    throw err;
  }
};

/**
 * Starts the pg-boss batch worker.
 * Listens on uptimeBatchQueueName (and drains legacy uptimeQueueName).
 */
export const startUptimeWorker = async () => {
  const workerOptions = {
    includeMetadata: true,
    teamSize: CONCURRENCY,
    teamConcurrency: CONCURRENCY,
    teamRefill: true,
    newJobCheckInterval: 500,
  };

  // Primary batch queue worker
  const batchWorkerId = await boss.work(
    uptimeBatchQueueName,
    workerOptions,
    handleBatchJob
  );

  // Backward compatibility: drain any legacy individual jobs on old queue
  const legacyWorkerId = await boss.work(
    uptimeQueueName,
    workerOptions,
    handleBatchJob
  );

  console.log(
    `[Uptime Worker] Batch worker active on '${uptimeBatchQueueName}' (and legacy '${uptimeQueueName}') with concurrency ${CONCURRENCY}.`
  );

  return {
    batchWorkerId,
    legacyWorkerId,
    close: async () => {
      await Promise.allSettled([
        boss.offWork(batchWorkerId),
        boss.offWork(legacyWorkerId),
      ]);
    },
  };
};

export default startUptimeWorker;
