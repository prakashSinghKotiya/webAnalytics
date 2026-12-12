import { checkUrl } from "../uptimeChecker.Service.js";
import { getUptimeBatchDeadlineMs } from "../../config/uptime.config.js";

const DEFAULT_CONCURRENCY = 20;
const DEFAULT_PER_CHECK_HARD_TIMEOUT_MS = 25_000;

const extractHostname = (rawUrl) => {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return null;
  }
};

const buildTimeoutResult = (url, timestamp, errorCode = "BATCH_DEADLINE_EXCEEDED") => ({
  status: "DOWN",
  reason: "TIMEOUT",
  httpStatus: null,
  responseTime: null,
  TotalresponseTime: null,
  ttfb: null,
  DNSTime: null,
  tcpConnectTime: null,
  dnsAddress: null,
  checkingFor: extractHostname(url),
  error: errorCode,
  timestamp,
});

export const runLocalBatch = async (monitors, options = {}) => {
  if (!Array.isArray(monitors) || monitors.length === 0) {
    return [];
  }

  const concurrency =
    Number(options.concurrency || process.env.UPTIME_LOCAL_RUNNER_CONCURRENCY) ||
    DEFAULT_CONCURRENCY;
  const batchDeadlineMs =
    Number(options.batchDeadlineMs) || getUptimeBatchDeadlineMs();
  const perCheckHardTimeoutMs =
    Number(options.perCheckHardTimeoutMs || process.env.UPTIME_CHECK_HARD_TIMEOUT_MS) ||
    DEFAULT_PER_CHECK_HARD_TIMEOUT_MS;

  const batchStartedAt = new Date().toISOString();
  const batchController = new AbortController();
  const batchTimer = setTimeout(
    () => batchController.abort("BATCH_DEADLINE_EXCEEDED"),
    batchDeadlineMs
  );

  const results = new Array(monitors.length);
  const dnsCache = new Map(); // Per-batch DNS cache to avoid duplicate lookups for shared hosts
  let currentIndex = 0;

  const worker = async () => {
    while (!batchController.signal.aborted) {
      const idx = currentIndex++;
      if (idx >= monitors.length) return;

      const monitor = monitors[idx];
      const checkStartedAt = new Date().toISOString();
      const checkController = new AbortController();

      const onBatchAbort = () =>
        checkController.abort("BATCH_DEADLINE_EXCEEDED");
      batchController.signal.addEventListener("abort", onBatchAbort, {
        once: true,
      });

      const perCheckTimer = setTimeout(
        () => checkController.abort("CHECK_HARD_TIMEOUT"),
        perCheckHardTimeoutMs
      );

      const allowPrivateNetworks =
        options.allowPrivateNetworks === true ||
        (process.env.NODE_ENV !== "production" &&
          process.env.UPTIME_LOADTEST_ALLOW_PRIVATE === "true");

      try {
        const rawResult = await checkUrl(monitor.url, {
          dnsCache,
          signal: checkController.signal,
          ...(allowPrivateNetworks ? { allowPrivateNetworks: true } : {}),
        });

        let finalResult;
        if (rawResult?.reason === "ABORTED") {
          const reasonCode = batchController.signal.aborted
            ? "BATCH_DEADLINE_EXCEEDED"
            : "CHECK_HARD_TIMEOUT";
          finalResult = buildTimeoutResult(
            monitor.url,
            rawResult?.timestamp || checkStartedAt,
            reasonCode
          );
        } else {
          finalResult = {
            ...rawResult,
            timestamp: rawResult?.timestamp || checkStartedAt,
          };
        }

        results[idx] = {
          monitorId: monitor.id,
          result: finalResult,
        };
      } catch (err) {
        results[idx] = {
          monitorId: monitor.id,
          result: {
            status: "DOWN",
            reason: "ERROR",
            error: err.message || "Local check failed unexpectedly",
            timestamp: checkStartedAt,
          },
        };
      } finally {
        clearTimeout(perCheckTimer);
        batchController.signal.removeEventListener("abort", onBatchAbort);
      }
    }
  };

  try {
    const poolSize = Math.min(concurrency, monitors.length);
    const pool = Array.from({ length: poolSize }, () => worker());
    await Promise.allSettled(pool);
  } finally {
    clearTimeout(batchTimer);
  }

  // Ensure every monitor in the batch receives a result (TIMEOUT if skipped after deadline)
  for (let i = 0; i < monitors.length; i++) {
    if (!results[i]) {
      results[i] = {
        monitorId: monitors[i].id,
        result: buildTimeoutResult(monitors[i].url, batchStartedAt),
      };
    }
  }

  return results;
};

export default runLocalBatch;
