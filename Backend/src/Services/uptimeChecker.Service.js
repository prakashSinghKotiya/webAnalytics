
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import {
  getUptimeCheckTimeoutMs,
  getUptimeDegradedThresholdMs,
} from "../config/uptime.config.js";

/* -------------------------------------------------------------------------- */
/*  Constants                                                                 */
/* -------------------------------------------------------------------------- */

export const STATUS = Object.freeze({
  UP: "UP",
  DOWN: "DOWN",
  DEGRADED: "DEGRADED",
});

// Transport, DNS, TLS, and timeout reasons that indicate the target could not be reached.
export const REACHABILITY_FAILURE_REASONS = Object.freeze(
  new Set([
    "DNS_ERROR",
    "TIMEOUT",
    "CONNECTION_TIMEOUT",
    "CONNECTION_REFUSED",
    "CONNECTION_RESET",
    "HOST_UNREACHABLE",
    "NETWORK_ERROR",
    "SSL_ERROR",
    "INVALID_RESPONSE",
    "INVALID_URL",
    "BLOCKED_TARGET",
    "INTERNAL_ERROR",
    "CHECK_ERROR",
    "ERROR",
    "KEYWORD_MISMATCH",
  ])
);

// Failures that indicate an internal/config/runner issue rather than a live site outage.
export const NON_ALERTABLE_FAILURE_REASONS = Object.freeze(
  new Set(["ABORTED", "BLOCKED_TARGET", "INVALID_URL", "INTERNAL_ERROR", "RUNNER_MISSING"])
);

const DEFAULTS = Object.freeze({
  timeout: 10_000, // hard deadline for ONE attempt
  degradedThreshold: 3_000, // ms; slower than this => DEGRADED
  retries: 1, // extra attempts for transient failures only
  retryDelay: 500, // ms; multiplied by attempt number, with jitter
  method: "GET",
  ipFamily: 0, // 0 = auto, 4 = IPv4 only, 6 = IPv6 only
  maxBodyBytes: 1_048_576, // stop reading the body after this many bytes
  allowPrivateNetworks: false, // SSRF guard: block private/reserved targets
});

// Header names are lowercase so user overrides never create duplicates.
// Pass `null` for a header in options.headers to remove a default.
const DEFAULT_HEADERS = Object.freeze({
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  "cache-control": "no-cache",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "upgrade-insecure-requests": "1",
});

// Failures worth re-checking before declaring the target DOWN.
const RETRYABLE_REASONS = new Set([
  "TIMEOUT",
  "DNS_ERROR",
  "CONNECTION_REFUSED",
  "CONNECTION_RESET",
  "CONNECTION_TIMEOUT",
  "HOST_UNREACHABLE",
  "NETWORK_ERROR",
]);
const RETRYABLE_HTTP_STATUS = new Set([502, 503, 504]);

// Certificate/handshake failures: the site is DOWN, and retrying won't help.
const TLS_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "EPROTO",
]);

const EMPTY_OUTCOME = Object.freeze({
  httpStatus: null,
  responseTime: null,
  ttfb: null,
  DNSTime: null,
  tcpConnectTime: null,
  dnsAddress: null,
  error: null,
});

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

const round = (value) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

const toBoundedInt = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

const stripBrackets = (hostname) => hostname.replace(/^\[|\]$/g, "");

/**
 * Normalizes IPs for comparison: strips zone IDs and converts IPv4-mapped
 * IPv6 (both "::ffff:1.2.3.4" and the hex form "::ffff:7f00:1" that
 * WHATWG URL produces) into plain IPv4.
 */
const normalizeIp = (ip) => {
  if (typeof ip !== "string") return null;
  const clean = ip.split("%")[0];

  const dotted = clean.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dotted) return dotted[1];

  const hex = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return clean;
};

const getErrorCode = (error) =>
  error?.code ?? error?.errors?.[0]?.code ?? error?.message ?? "UNKNOWN";

const getErrorReason = (error) => {
  const code = getErrorCode(error);

  switch (code) {
    case "EBLOCKED_ADDRESS":
      return "BLOCKED_TARGET";
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "ENODATA":
    case "ESERVFAIL":
      return "DNS_ERROR";
    case "ECONNREFUSED":
      return "CONNECTION_REFUSED";
    case "ECONNRESET":
    case "EPIPE":
      return "CONNECTION_RESET";
    case "ETIMEDOUT":
    case "ESOCKETTIMEDOUT":
      return "CONNECTION_TIMEOUT";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "HOST_UNREACHABLE";
    default:
      if (typeof code !== "string") return "NETWORK_ERROR";
      if (TLS_ERROR_CODES.has(code) || code.startsWith("ERR_SSL")) {
        return "SSL_ERROR";
      }
      if (code.startsWith("HPE_")) return "INVALID_RESPONSE";
      return "NETWORK_ERROR";
  }
};

/* -------------------------------------------------------------------------- */
/*  SSRF guard                                                                */
/* -------------------------------------------------------------------------- */

const BLOCKED_RANGES = new BlockList();
[
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local + cloud metadata (169.254.169.254)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
].forEach(([addr, prefix]) => BLOCKED_RANGES.addSubnet(addr, prefix, "ipv4"));
BLOCKED_RANGES.addAddress("::", "ipv6");
BLOCKED_RANGES.addAddress("::1", "ipv6");
[
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
].forEach(([addr, prefix]) => BLOCKED_RANGES.addSubnet(addr, prefix, "ipv6"));

const isBlockedIp = (ip) => {
  const normalized = normalizeIp(ip);
  const family = normalized ? isIP(normalized) : 0;
  if (!family) return true; // unparseable => treat as unsafe
  return BLOCKED_RANGES.check(normalized, family === 4 ? "ipv4" : "ipv6");
};

const blockedError = (hostname) =>
  Object.assign(new Error(`Blocked address for ${hostname}`), {
    code: "EBLOCKED_ADDRESS",
  });

/**
 * Custom DNS lookup used by the socket. Validating the address HERE (not
 * before the request) closes the DNS-rebinding window, and gives us an
 * accurate DNS timing.
 * Supports an optional per-batch `dnsCache` Map so shared hostnames within one
 * batch coalesce into a single lookup while keeping SSRF validation intact.
 */
const createLookup = (config, timing) => (hostname, options, callback) => {
  if (typeof options === "function") {
    callback = options;
    options = {};
  } else if (typeof options === "number") {
    options = { family: options };
  }

  const started = performance.now();
  const useCache =
    config.dnsCache instanceof Map && !config.bypassDnsCache;
  const cacheKey = useCache
    ? `${hostname}|${options.family ?? 0}|${Boolean(options.all)}`
    : null;

  const performLookup = () =>
    new Promise((resolveLookup) => {
      dns.lookup(hostname, options, (err, address, family) => {
        if (err) return resolveLookup({ err });

        if (options.all) {
          const allowed = config.allowPrivateNetworks
            ? address
            : address.filter((a) => !isBlockedIp(a.address));
          if (allowed.length === 0) {
            return resolveLookup({ err: blockedError(hostname) });
          }
          return resolveLookup({ all: true, address: allowed });
        }

        if (!config.allowPrivateNetworks && isBlockedIp(address)) {
          return resolveLookup({ err: blockedError(hostname) });
        }
        return resolveLookup({ all: false, address, family });
      });
    });

  let lookupPromise;
  if (useCache) {
    lookupPromise = config.dnsCache.get(cacheKey);
    if (!lookupPromise) {
      lookupPromise = performLookup().then((res) => {
        // Never retain failed or SSRF-blocked DNS results in the batch cache
        if (res.err) {
          config.dnsCache.delete(cacheKey);
        }
        return res;
      });
      config.dnsCache.set(cacheKey, lookupPromise);
    }
  } else {
    lookupPromise = performLookup();
  }

  lookupPromise.then((res) => {
    const ended = performance.now();
    timing.dnsEnd = ended;

    if (res.err) return callback(res.err);
    timing.dnsMs ??= ended - started;
    if (res.all) {
      timing.address ??= normalizeIp(res.address[0].address);
      return callback(null, res.address);
    }
    timing.address ??= normalizeIp(res.address);
    return callback(null, res.address, res.family);
  });
};

const PRESERVED_HTTP_REASONS = new Set(["WAF_CHALLENGE", "HIGH_RESPONSE_TIME"]);

/**
 * Classifies HTTP status codes into granular diagnostic reasons when DNS and TTFB succeeded.
 */
export const classifyHttpErrorReason = (statusCode, existingReason = null) => {
  const normalizedExisting =
    typeof existingReason === "string" && existingReason.trim()
      ? existingReason.trim().toUpperCase()
      : null;
  if (normalizedExisting && PRESERVED_HTTP_REASONS.has(normalizedExisting)) {
    return normalizedExisting;
  }
  if (statusCode === 429) return "RATE_LIMITED";
  if (statusCode === 401 || statusCode === 403) return "ACCESS_RESTRICTED";
  if (statusCode === 404 || statusCode === 410) return "HTTP_NOT_FOUND";
  if (statusCode >= 500) return "SERVER_ERROR";
  return "HTTP_ERROR";
};

/**
 * Detects CDN / WAF bot challenges (Cloudflare, AWS WAF/CloudFront, Akamai, Sucuri, Imperva, etc.)
 * from response headers alone (zero body allocation).
 */
export const detectWafChallenge = (statusCode, headers = {}) => {
  if (![403, 429, 503].includes(statusCode) || !headers || typeof headers !== "object") {
    return false;
  }

  const server = String(headers["server"] || "").toLowerCase();
  const cfMitigated = String(headers["cf-mitigated"] || "").toLowerCase();
  const hasCfRay = Boolean(headers["cf-ray"]);

  if (cfMitigated === "challenge" || (hasCfRay && server.includes("cloudflare"))) {
    return true;
  }
  if (headers["x-amzn-waf-action"] || (statusCode === 403 && (server.includes("cloudfront") || server.includes("awselb")))) {
    return true;
  }
  if (headers["x-sucuri-id"] || headers["x-sucuri-block"] || headers["x-wordfence-blocked"]) {
    return true;
  }
  if (headers["akamai-grn"] || server.includes("akamaighost")) {
    return true;
  }
  if (headers["x-iinfo"] || String(headers["x-cdn"] || "").toLowerCase().includes("imperva")) {
    return true;
  }
  if (server.includes("ddos-guard")) {
    return true;
  }
  return false;
};

/* -------------------------------------------------------------------------- */
/*  Single HTTP attempt                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Performs exactly one request and always resolves (never rejects).
 */
const attemptCheck = (url, config) =>
  new Promise((resolve) => {
    const startedAt = performance.now();
    const bareHost = stripBrackets(url.hostname);
    const isLiteralIp = isIP(bareHost) !== 0;

    const timing = {
      dnsMs: isLiteralIp ? 0 : null,
      dnsEnd: startedAt,
      tcpMs: null,
      ttfbMs: null,
      address: isLiteralIp ? normalizeIp(bareHost) : null,
    };

    let settled = false;
    let req;
    let timer;
    let onAbort;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      config.signal?.removeEventListener("abort", onAbort);

      const hasCompletedResponse =
        result.status !== STATUS.DOWN || result.reason === "KEYWORD_MISMATCH";

      resolve({
        ...EMPTY_OUTCOME,
        ...result,
        responseTime: hasCompletedResponse
          ? round(performance.now() - startedAt)
          : null,
        ttfb: round(timing.ttfbMs),
        DNSTime: round(timing.dnsMs),
        tcpConnectTime: round(timing.tcpMs),
        dnsAddress: timing.address,
      });
    };

    /** Settle first, then tear down the socket. */
    const finishAndDestroy = (result) => {
      finish(result);
      req?.destroy();
    };

    const failWith = (error) =>
      finish({
        status: STATUS.DOWN,
        reason: getErrorReason(error),
        error: String(getErrorCode(error)),
      });

    const classify = (statusCode, elapsedMs, body, headers) => {
      const accepted = config.acceptedStatusCodes.has(statusCode);

      if (!accepted && (statusCode >= 400 || statusCode < 200)) {
        // DNS succeeded, TCP/TLS connected, TTFB arrived, and HTTP response completed within timeout.
        // The host is reachable -> classify as DEGRADED rather than DOWN.
        const reason = detectWafChallenge(statusCode, headers)
          ? "WAF_CHALLENGE"
          : classifyHttpErrorReason(statusCode);
        return { status: STATUS.DEGRADED, reason, httpStatus: statusCode };
      }

      if (config.keyword !== null && body !== null) {
        if (body.includes(config.keyword) === config.invertKeyword) {
          return { status: STATUS.DOWN, reason: "KEYWORD_MISMATCH", httpStatus: statusCode };
        }
      }

      if (elapsedMs >= config.degradedThreshold) {
        return { status: STATUS.DEGRADED, reason: "HIGH_RESPONSE_TIME", httpStatus: statusCode };
      }

      // 2xx and 3xx both mean the target answered. Redirects are not followed.
      return { status: STATUS.UP, reason: "HTTP_OK", httpStatus: statusCode };
    };

    // --- Pre-flight checks ------------------------------------------------
    if (config.signal?.aborted) {
      finish({ status: STATUS.DOWN, reason: "ABORTED", error: "ABORT_ERR" });
      return;
    }
    if (isLiteralIp && !config.allowPrivateNetworks && isBlockedIp(bareHost)) {
      failWith({ code: "EBLOCKED_ADDRESS" });
      return;
    }

    timer = setTimeout(
      () =>
        finishAndDestroy({
          status: STATUS.DOWN,
          reason: "TIMEOUT",
          error: "ETIMEDOUT",
        }),
      config.timeout
    );

    onAbort = () =>
      finishAndDestroy({ status: STATUS.DOWN, reason: "ABORTED", error: "ABORT_ERR" });
    config.signal?.addEventListener("abort", onAbort, { once: true });

    // --- Request ----------------------------------------------------------
    try {
      const client = url.protocol === "https:" ? https : http;

      req = client.request(
        url,
        {
          method: config.method,
          agent: false, // fresh socket => accurate timings, no pooled state
          family: config.ipFamily,
          headers: config.headers,
          lookup: createLookup(config, timing),
        },
        (res) => {
          timing.ttfbMs = performance.now() - startedAt;
          const statusCode = res.statusCode;

          const wantBody = config.keyword !== null;
          const chunks = [];
          let received = 0;

          const complete = () =>
            classify(
              statusCode,
              performance.now() - startedAt,
              wantBody ? Buffer.concat(chunks).toString("utf8") : null,
              res.headers
            );

          res.on("data", (chunk) => {
            if (settled) return;
            received += chunk.length;
            if (wantBody) chunks.push(chunk);
            if (received >= config.maxBodyBytes) finishAndDestroy(complete());
          });
          res.on("end", () => finish(complete()));
          res.on("error", failWith);
          // Connection dropped mid-body: "end" never fires, "close" does.
          res.on("close", () =>
            finish({
              status: STATUS.DOWN,
              reason: "CONNECTION_RESET",
              httpStatus: statusCode,
              error: "ECONNRESET",
            })
          );
        }
      );

      req.on("socket", (socket) => {
        socket.once("connect", () => {
          timing.tcpMs = Math.max(0, performance.now() - timing.dnsEnd);
          // The address actually connected to (correct for IPv4/IPv6 races)
          if (socket.remoteAddress) timing.address = normalizeIp(socket.remoteAddress);
        });
      });

      req.on("error", failWith);
      req.end();
    } catch (error) {
      failWith(error);
    }
  });

/* -------------------------------------------------------------------------- */
/*  Public API                                                                */
/* -------------------------------------------------------------------------- */

const parseTarget = (targetUrl) => {
  try {
    const url = new URL(targetUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

const normalizeHeaders = (custom) => {
  const merged = { ...DEFAULT_HEADERS };
  if (custom && typeof custom === "object") {
    for (const [key, value] of Object.entries(custom)) {
      const name = key.toLowerCase();
      if (value === null || value === undefined) delete merged[name];
      else merged[name] = String(value);
    }
  }
  return merged;
};

const normalizeOptions = (options = {}) => {
  const keyword =
    typeof options.keyword === "string" && options.keyword.length > 0
      ? options.keyword
      : null;
  const requestedMethod = String(options.method ?? "").toUpperCase();
  const defaultTimeoutMs = getUptimeCheckTimeoutMs();
  const defaultDegradedThresholdMs = getUptimeDegradedThresholdMs();

  return {
    timeout: toBoundedInt(options.timeout, defaultTimeoutMs, 1_000, 60_000),
    degradedThreshold: toBoundedInt(
      options.degradedThreshold,
      defaultDegradedThresholdMs,
      1,
      600_000
    ),
    retries: toBoundedInt(options.retries, DEFAULTS.retries, 0, 3),
    retryDelay: toBoundedInt(options.retryDelay, DEFAULTS.retryDelay, 0, 10_000),
    // HEAD has no body, so keyword checks force GET
    method: keyword
      ? "GET"
      : ["GET", "HEAD"].includes(requestedMethod)
        ? requestedMethod
        : DEFAULTS.method,
    ipFamily: [0, 4, 6].includes(options.ipFamily)
      ? options.ipFamily
      : DEFAULTS.ipFamily,
    maxBodyBytes: toBoundedInt(
      options.maxBodyBytes,
      DEFAULTS.maxBodyBytes,
      1_024,
      10_485_760
    ),
    allowPrivateNetworks:
      options.allowPrivateNetworks ?? DEFAULTS.allowPrivateNetworks,
    // e.g. [401, 403] for endpoints that are "up" even when auth is required
    acceptedStatusCodes: new Set(
      (Array.isArray(options.acceptedStatusCodes) ? options.acceptedStatusCodes : [])
        .map(Number)
        .filter((c) => Number.isInteger(c) && c >= 100 && c <= 599)
    ),
    keyword,
    invertKeyword: Boolean(options.invertKeyword), // true => keyword must be ABSENT
    headers: normalizeHeaders(options.headers),
    signal: options.signal instanceof AbortSignal ? options.signal : null,
    dnsCache: options.dnsCache instanceof Map ? options.dnsCache : null,
    bypassDnsCache: Boolean(options.bypassDnsCache),
  };
};

const isRetryable = (outcome) =>
  (outcome.status === STATUS.DOWN && RETRYABLE_REASONS.has(outcome.reason)) ||
  (outcome.status === STATUS.DEGRADED &&
    outcome.reason === "SERVER_ERROR" &&
    RETRYABLE_HTTP_STATUS.has(outcome.httpStatus));

const toFiniteNonNegative = (val) => {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * Central reachability evaluator shared across local, Lambda, and HTTP runners.
 * Guarantees that a target is declared DOWN only when DNS, TCP/TLS, TTFB, or overall
 * transport response fails. Any target that resolves DNS and returns TTFB/HTTP response
 * within timeout with an error HTTP status code (403, 404, 500, 503, etc.) is normalized
 * to DEGRADED rather than DOWN.
 *
 * @param {object|null|undefined} rawResult
 * @param {{ isMissingFromRunner?: boolean, acceptedStatusCodes?: Set<number> }} [options]
 * @returns {{
 *   normalizedResult: object,
 *   parsedHttpStatus: number|null,
 *   isDown: boolean,
 *   isDegraded: boolean,
 *   isUp: boolean,
 *   hasReachabilityFailure: boolean,
 * }}
 */
export const evaluateMonitorResult = (rawResult, options = {}) => {
  if (!rawResult || typeof rawResult !== "object") {
    return {
      normalizedResult: {
        status: STATUS.DOWN,
        reason: "ERROR",
        error: "Missing or invalid check result",
      },
      parsedHttpStatus: null,
      isDown: true,
      isDegraded: false,
      isUp: false,
      hasReachabilityFailure: true,
    };
  }

  const rawStatus =
    typeof rawResult.status === "string"
      ? rawResult.status.trim().toUpperCase()
      : null;
  const rawReason =
    typeof rawResult.reason === "string" && rawResult.reason.trim()
      ? rawResult.reason.trim().toUpperCase()
      : null;

  const rawHttpStatus = rawResult.httpStatus;
  const parsedHttpStatus =
    rawHttpStatus !== null &&
    rawHttpStatus !== undefined &&
    rawHttpStatus !== "" &&
    Number.isInteger(Number(rawHttpStatus))
      ? Number(rawHttpStatus)
      : null;

  const dnsTime = toFiniteNonNegative(rawResult.DNSTime);
  const ttfb = toFiniteNonNegative(rawResult.ttfb);
  const responseTime = toFiniteNonNegative(
    rawResult.responseTime ?? rawResult.TotalresponseTime
  );
  const dnsAddress =
    typeof rawResult.dnsAddress === "string" && rawResult.dnsAddress.trim()
      ? rawResult.dnsAddress.trim()
      : null;

  const hasDnsField = "DNSTime" in rawResult;
  const hasTtfbField = "ttfb" in rawResult;
  const hasResponseTimeField =
    "responseTime" in rawResult || "TotalresponseTime" in rawResult;

  const hasFailureReason = Boolean(
    rawReason && REACHABILITY_FAILURE_REASONS.has(rawReason)
  );
  const hasDnsFailure =
    rawReason === "DNS_ERROR" ||
    (hasDnsField && dnsTime === null) ||
    ("dnsAddress" in rawResult &&
      !dnsAddress &&
      parsedHttpStatus === null &&
      ttfb === null);
  const hasTtfbFailure = hasTtfbField && ttfb === null;
  const hasResponseFailure =
    rawReason === "TIMEOUT" ||
    rawReason === "CONNECTION_TIMEOUT" ||
    (hasResponseTimeField && responseTime === null);
  const hasUnattributedDown =
    rawStatus === STATUS.DOWN && parsedHttpStatus === null;
  const hasEmptyUnverifiedPayload =
    !rawStatus && parsedHttpStatus === null && ttfb === null;

  const hasReachabilityFailure = Boolean(
    options.isMissingFromRunner ||
      hasFailureReason ||
      hasDnsFailure ||
      hasTtfbFailure ||
      hasResponseFailure ||
      hasUnattributedDown ||
      hasEmptyUnverifiedPayload
  );

  const isErrorHttpStatus =
    parsedHttpStatus !== null &&
    (parsedHttpStatus >= 400 || parsedHttpStatus < 200);

  const acceptedSet =
    options.acceptedStatusCodes instanceof Set ? options.acceptedStatusCodes : null;
  const isExplicitlyAccepted =
    parsedHttpStatus !== null && Boolean(acceptedSet?.has(parsedHttpStatus));

  let effectiveStatus;
  let effectiveReason = rawReason;

  if (hasReachabilityFailure) {
    effectiveStatus = STATUS.DOWN;
    if (!effectiveReason) {
      if (hasDnsFailure) effectiveReason = "DNS_ERROR";
      else if (hasTtfbFailure) effectiveReason = "TTFB_TIMEOUT";
      else if (hasResponseFailure) effectiveReason = "TIMEOUT";
      else effectiveReason = "NETWORK_ERROR";
    }
  } else if (isErrorHttpStatus && !isExplicitlyAccepted && rawStatus !== STATUS.UP) {
    effectiveStatus = STATUS.DEGRADED;
    effectiveReason = classifyHttpErrorReason(parsedHttpStatus, rawReason);
  } else if (rawStatus === STATUS.DEGRADED) {
    effectiveStatus = STATUS.DEGRADED;
    effectiveReason = effectiveReason || "HIGH_RESPONSE_TIME";
  } else if (rawStatus === STATUS.DOWN) {
    effectiveStatus = STATUS.DEGRADED;
    effectiveReason =
      parsedHttpStatus !== null
        ? classifyHttpErrorReason(parsedHttpStatus, rawReason)
        : effectiveReason || "DEGRADED";
  } else {
    effectiveStatus = STATUS.UP;
    effectiveReason = effectiveReason || "HTTP_OK";
  }

  const normalizedResult = {
    ...rawResult,
    status: effectiveStatus,
    reason: effectiveReason,
  };

  const isDown = effectiveStatus === STATUS.DOWN;
  const isDegraded = effectiveStatus === STATUS.DEGRADED;

  return {
    normalizedResult,
    parsedHttpStatus,
    isDown,
    isDegraded,
    isUp: !isDown,
    hasReachabilityFailure,
  };
};

const buildResult = ({ checkingFor, outcome, timestamp = new Date().toISOString() }) => ({
  status: outcome.status,
  reason: outcome.reason,
  httpStatus: outcome.httpStatus,

  responseTime: outcome.responseTime,
  TotalresponseTime: outcome.responseTime, // kept for backward compatibility
  ttfb: outcome.ttfb,
  DNSTime: outcome.DNSTime,
  tcpConnectTime: outcome.tcpConnectTime,

  dnsAddress: outcome.dnsAddress,
  checkingFor,

  error: outcome.error,
  timestamp,
});

const failedResult = (reason, error, timestamp = new Date().toISOString()) =>
  buildResult({
    checkingFor: null,
    outcome: { ...EMPTY_OUTCOME, status: STATUS.DOWN, reason, error },
    timestamp,
  });


export const checkUrl = async (targetUrl, options = {}) => {
  const checkStartedAt = new Date().toISOString();
  try {
    const url = parseTarget(targetUrl);
    if (!url) return failedResult("INVALID_URL", "ERR_INVALID_URL", checkStartedAt);

    const config = normalizeOptions(options);
    const checkingFor = url.hostname;

    let outcome;
    let attempts = 0;

    while (true) {
      if (attempts > 0) {
        const delay = config.retryDelay * attempts * (0.75 + Math.random() * 0.5);
        try {
          await sleep(delay, undefined, { signal: config.signal ?? undefined });
        } catch {
          outcome = {
            ...EMPTY_OUTCOME,
            status: STATUS.DOWN,
            reason: "ABORTED",
            error: "ABORT_ERR",
          };
          break;
        }
      }

      attempts += 1;
      const attemptConfig =
        attempts > 1 ? { ...config, bypassDnsCache: true } : config;
      outcome = await attemptCheck(url, attemptConfig);

      if (!isRetryable(outcome) || attempts > config.retries) break;
    }

    return buildResult({ checkingFor, outcome, timestamp: checkStartedAt });
  } catch {
    return failedResult("INTERNAL_ERROR", "INTERNAL_ERROR", checkStartedAt);
  }
};