import { measureTTFB } from "../Services/ttfb.Service.js";
import { prisma } from "../config/db.prismaSQL.js";
import { boss, ttfbQueues } from "../queue/ttfb.queue.js";

const CONCURRENCY = Number(process.env.TTFB_WORKER_CONCURRENCY) || 10;
const REMOTE_TIMEOUT_MS = 30000;
const MAX_REMOTE_RETRIES = 2;

// Dynamic region config resolution to prevent static module import-order env bugs
export function getRegionConfig(region) {
  if (region === "india") {
    return { type: "local" };
  }
  if (region === "singapore") {
    return {
      type: "remote",
      url: (process.env.LAMBDA_SG_URL || "").trim(),
      secret: (process.env.WORKER_SECRET || "").trim(),
    };
  }
  if (region === "canada") {
    return {
      type: "remote",
      url: (process.env.LAMBDA_SG_URL_CA || "").trim(),
      secret: (process.env.WORKER_SECRET_CA || "").trim(),
    };
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function measureRemote(url, targetUrl, secret, region) {
  if (!url) {
    return {
      success: false,
      statusCode: null,
      error: `Missing remote endpoint URL in .env for region: ${region}`,
    };
  }

  const sendRequest = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
    try {
      console.warn(`[${region}] Fetching remote probe: ${url}`);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/plain, */*",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "x-worker-secret": secret,
        },
        body: JSON.stringify({ targetUrl }),
        signal: controller.signal,
      });
      console.warn(`[${region}] Fetching remote probe RESULT CAME :`, res);

      if (!res.ok) {
        const rawBody = await res.text().catch(() => "");
        console.warn(`[${region}] Remote probe returned HTTP ${res.status}. Body: ${rawBody}`);

        let errMessage = "";
        try {
          const errJson = JSON.parse(rawBody);
          errMessage = errJson?.error || errJson?.message || errJson?.Message || "";
        } catch {
          errMessage = rawBody;
        }

        return {
          success: false,
          statusCode: res.status,
          error: `Remote probe error (HTTP ${res.status}${errMessage ? `: ${errMessage.slice(0, 100)}` : ""})`,
        };
      }

      const data = await res.json();
      console.warn(`[${region}] Remote probe SUCCESS: HTTP ${res.status}`);
      return data;
    } catch (err) {
      return {
        success: false,
        statusCode: null,
        error:
          err.name === "AbortError"
            ? "Remote probe timed out"
            : err.message || "Remote connection failed",
      };
    } finally {
      clearTimeout(timer);
    }
  };

  let result;
  for (let attempt = 0; attempt <= MAX_REMOTE_RETRIES; attempt++) {
    result = await sendRequest();
    if (result && result.success) return result;

    // Retry transient issues: 403 (WAF rate limit), 429, 500-504, timeout, network glitch
    const isRetryable =
      result?.statusCode === 403 ||
      result?.statusCode === 429 ||
      (result?.statusCode >= 500 && result?.statusCode <= 504) ||
      result?.error?.includes("timed out") ||
      result?.error?.includes("connection failed") ||
      result?.error?.includes("fetch failed");

    if (!isRetryable || attempt === MAX_REMOTE_RETRIES) break;

    // Exponential backoff with jitter (400ms, 800ms)
    const delay = 400 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
    await sleep(delay);
  }

  return result;
}

export const startTtfbWorker = async (region) => {
  const queueName = ttfbQueues[region];
  if (!queueName) throw new Error(`Unknown region queue for: ${region}`);

  const workerId = await boss.work(
    queueName,
    {
      includeMetadata: true,
      teamSize: CONCURRENCY,
      teamConcurrency: CONCURRENCY,
      teamRefill: true,
      newJobCheckInterval: 500,
    },
    async (job) => {
      console.log(`Processing TTFB job ${job.id} for region: ${region}`);

      const { targetUrl, userId, guestId, roomId, ttfbdbId, region: jobRegion } = job.data;
      const targetRegion = jobRegion || region;

      if (!targetUrl || !ttfbdbId || (!userId && !guestId) || !roomId) {
        throw new Error(
          `Invalid job data. TargetUrl: ${targetUrl}, ttfbdbId: ${ttfbdbId}, actor: ${userId || guestId}`
        );
      }

      const cfg = getRegionConfig(targetRegion) || getRegionConfig(region);
      if (!cfg) {
        throw new Error(`Unknown region configuration for: ${targetRegion}`);
      }

      try {
        let result;
        const shouldFallback = process.env.RUNNER_FALLBACK_LOCAL !== "false";

        if (cfg.type === "local") {
          result = await measureTTFB(targetUrl);
        } else {
          result = await measureRemote(cfg.url, targetUrl, cfg.secret, targetRegion);

          // If remote probe failed (e.g. 403 WAF block, Lambda down/offline, timeout),
          // gracefully fallback to local high-precision measurement engine if fallback is enabled.
          if ((!result || !result.success) && shouldFallback) {
            console.warn(
              `[${targetRegion}] Remote probe failed (${result?.error || "unknown"}). Falling back to local engine...`
            );
            const fallbackResult = await measureTTFB(targetUrl);
            if (fallbackResult && fallbackResult.success) {
              result = {
                ...fallbackResult,
                fallback: true,
                fallbackReason: result?.error || "Remote probe failed",
              };
            }
          }
        }

        console.log(`[${targetRegion}] TTFB measurement complete`);
        const isSuccess = Boolean(result && result.success);

        const id = parseInt(ttfbdbId, 10);
        if (!Number.isNaN(id)) {
          await prisma.ttfb
            .update({
              where: { id },
              data: {
                status: isSuccess ? "completed" : "failed",
                result: isSuccess
                  ? result
                  : {
                      region: targetRegion,
                      status: "failed",
                      error: result?.error || "TTFB measurement failed",
                    },
                error: isSuccess ? null : result?.error || "TTFB measurement failed",
                completedAt: new Date(),
              },
            })
            .catch((err) => {
              if (err.code === "P2025") return null;
              throw err;
            });
        }

        console.log(`[${region}] Job ${job.id} finished with status: ${isSuccess ? "completed" : "failed"}`);

        return {
          jobId: job.id,
          userId,
          guestId,
          roomId,
          ttfbdbId,
          region: targetRegion,
          result: isSuccess
            ? result
            : {
                region: targetRegion,
                status: "failed",
                error: result?.error || "TTFB measurement failed",
              },
          status: isSuccess ? "completed" : "failed",
        };
      } catch (error) {
        console.error(`[${targetRegion}] Error processing job ${job.id}:`, error);

        const id = parseInt(ttfbdbId, 10);
        if (!Number.isNaN(id)) {
          await prisma.ttfb
            .update({
              where: { id },
              data: {
                status: "failed",
                error: error.message || "Worker execution failed",
                result: {
                  region: targetRegion,
                  status: "failed",
                  error: error.message || "Worker execution failed",
                },
                completedAt: new Date(),
              },
            })
            .catch(() => {});
        }

        // Return gracefully so pg-boss marks completed and emits socket event immediately!
        // NEVER re-throw unhandled errors here, which would cause endless pg-boss retries and frontend timeouts!
        return {
          jobId: job.id,
          userId,
          guestId,
          roomId,
          ttfbdbId,
          region: targetRegion,
          result: {
            region: targetRegion,
            status: "failed",
            error: error.message || "Worker execution failed",
          },
          status: "failed",
        };
      }
    }
  );

  return {
    workerId,
    close: async () => boss.offWork(workerId),
  };
};

export default startTtfbWorker;
