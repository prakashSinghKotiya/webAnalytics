import http from "node:http";
import https from "node:https";
import net from "node:net";
import { performance } from "node:perf_hooks";

/** Standard HTTP redirect status codes */
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/** Common HTTP status messages for clear display */
const HTTP_STATUS_TEXTS = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  410: "Gone",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** Get standardized HTTP status text */
const getStatusText = (code, defaultMessage = "") => {
  return (
    HTTP_STATUS_TEXTS[code] ||
    defaultMessage ||
    (code >= 200 && code < 300
      ? "OK"
      : code >= 300 && code < 400
      ? "Redirect"
      : code >= 400 && code < 500
      ? "Client Error"
      : code >= 500
      ? "Server Error"
      : "Unknown")
  );
};

/** Categorize redirect type */
const getRedirectType = (code) => {
  switch (code) {
    case 301:
      return "Permanent Redirect (301)";
    case 302:
      return "Temporary Redirect (302)";
    case 303:
      return "See Other (303)";
    case 307:
      return "Temporary Redirect (307)";
    case 308:
      return "Permanent Redirect (308)";
    default:
      return null;
  }
};

/** Check for private or loopback IPv4 addresses */
const isPrivateIpv4 = (host) => {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
};

/** Hostname SSRF validation */
const isPrivateHost = (hostname) => {
  if (!hostname) return true;
  const lower = hostname.toLowerCase().trim();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower === "0.0.0.0") {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) return isPrivateIpv4(lower);
  if (ipType === 6) {
    return lower === "::1" || lower === "::" || lower.startsWith("fe80:");
  }
  return false;
};

/** Normalize URL to a canonical key for robust loop detection */
const canonicalUrlKey = (parsed) => {
  try {
    const proto = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const port =
      parsed.port &&
      !((proto === "http:" && parsed.port === "80") || (proto === "https:" && parsed.port === "443"))
        ? `:${parsed.port}`
        : "";
    const pathname = (parsed.pathname || "/").replace(/\/+$/, "") || "/";
    return `${proto}//${host}${port}${pathname}${parsed.search || ""}`;
  } catch {
    return parsed.toString();
  }
};

/** Clean and resolve Location header (relative, protocol-relative, spaces, unicode) */
const sanitizeLocationHeader = (locationStr, baseParsedUrl) => {
  if (!locationStr || typeof locationStr !== "string") return null;
  const trimmed = locationStr.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return null;

  try {
    const sanitized = trimmed.replace(/\s/g, "%20");
    const nextUrl = new URL(sanitized, baseParsedUrl);
    if (!["http:", "https:"].includes(nextUrl.protocol)) {
      return null;
    }
    return nextUrl;
  } catch {
    return null;
  }
};

/** Detect client-side HTML meta refresh tags (<meta http-equiv="refresh" content="0; url=...">) */
const extractMetaRefreshUrl = (htmlChunk, baseParsedUrl) => {
  if (!htmlChunk || typeof htmlChunk !== "string") return null;
  const match = htmlChunk.match(
    /<meta[^>]*http-equiv=["']?refresh["']?[^>]*content=["']?[^"'>]*url=([^"'>\s;]+)/i
  );
  if (!match || !match[1]) return null;
  return sanitizeLocationHeader(match[1], baseParsedUrl);
};

const codedError = (code, message) => Object.assign(new Error(message), { code });

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Single probe to inspect headers and detect redirection */
function probe(url, options = {}) {
  const { timeout = 10000, userAgent = DEFAULT_USER_AGENT, checkMetaRefresh = true } = options;

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (data) => {
      if (settled) return;
      settled = true;
      resolve(data);
    };

    const client = url.protocol === "https:" ? https : http;
    const start = performance.now();

    const headers = {
      "User-Agent": userAgent,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Ch-Ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      "Sec-Ch-Ua-Mobile": "?0",
      "Sec-Ch-Ua-Platform": '"Windows"',
      "Upgrade-Insecure-Requests": "1",
      Connection: "close",
    };

    const req = client.request(
      url,
      {
        method: "GET",
        timeout,
        headers,
        rejectUnauthorized: false, // Allows tracing through self-signed or staging environments
      },
      (res) => {
        const timeMs = Math.round(performance.now() - start);
        const remoteIp = res.socket?.remoteAddress || null;
        const statusCode = res.statusCode || 200;
        const statusMessage = res.statusMessage || "";
        const locationHeader = res.headers.location || null;
        const serverHeader = res.headers.server || null;
        const contentTypeHeader = res.headers["content-type"] || null;
        const hstsHeader = Boolean(res.headers["strict-transport-security"]);
        const xRedirectBy = res.headers["x-redirect-by"] || null;

        const isHtml = !contentTypeHeader || contentTypeHeader.includes("text/html");
        if (checkMetaRefresh && statusCode === 200 && isHtml) {
          let buffer = "";
          const onData = (chunk) => {
            buffer += chunk.toString("utf8");
            if (buffer.length > 8192 || buffer.includes("</head>") || buffer.includes("<body")) {
              cleanupAndFinish();
            }
          };

          const cleanupAndFinish = () => {
            res.removeListener("data", onData);
            res.destroy();
            const metaUrl = extractMetaRefreshUrl(buffer, url);
            done({
              statusCode,
              statusText: getStatusText(statusCode, statusMessage),
              location: locationHeader,
              metaRefreshUrl: metaUrl?.toString() || null,
              timeMs,
              remoteIp,
              server: serverHeader,
              contentType: contentTypeHeader,
              hsts: hstsHeader,
              xRedirectBy,
            });
          };

          res.on("data", onData);
          res.on("end", cleanupAndFinish);
          res.on("close", cleanupAndFinish);
          res.on("error", () => cleanupAndFinish());
        } else {
          res.resume();
          res.destroy();

          done({
            statusCode,
            statusText: getStatusText(statusCode, statusMessage),
            location: locationHeader,
            metaRefreshUrl: null,
            timeMs,
            remoteIp,
            server: serverHeader,
            contentType: contentTypeHeader,
            hsts: hstsHeader,
            xRedirectBy,
          });
        }
      }
    );

    req.on("timeout", () => {
      req.destroy(codedError("ETIMEDOUT", `Request timed out after ${timeout}ms`));
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

/** Format error messages into clear, human-understandable diagnostics */
const formatErrorMessage = (err) => {
  if (!err) return "Request failed";
  const code = err.code || "";
  const msg = err.message || "";

  if (code === "ENOTFOUND") return "Domain name could not be resolved (DNS lookup failed).";
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return "Request timed out while connecting to server.";
  if (code === "ECONNREFUSED") return "Connection refused by target server.";
  if (code === "ECONNRESET") return "Connection was unexpectedly reset by target server.";
  if (code === "REDIRECT_LOOP") return msg || "Redirect loop detected: URL redirects back to a previously visited URL.";
  if (code === "TOO_MANY_REDIRECTS") return msg || "Too many redirects encountered in chain.";
  if (code === "BLOCKED_PRIVATE_IP") return "Redirect targeted a private or local network address.";
  if (code === "INVALID_URL") return "Invalid or unsupported target URL.";

  return msg || "Redirect check request failed.";
};

/**
 * Intelligent Redirect Checker Service
 *
 * Traces full redirect chain for a URL with high accuracy, browser emulation,
 * loop prevention, SSRF defense, and rich diagnostic metadata.
 *
 * Reaching ANY terminal HTTP status code (200, 301, 400, 404, 500, etc.)
 * is considered a successful trace execution (`success: true`).
 */
export const findRedirects = async (targetUrl, options = {}) => {
  const {
    timeout = 10000,
    maxRedirects = 10,
    userAgent = DEFAULT_USER_AGENT,
    followMetaRefresh = true,
  } = options;

  let currentUrl;
  try {
    const raw = String(targetUrl || "").trim();
    if (!raw) {
      throw codedError("INVALID_URL", "URL must not be empty.");
    }
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    if (hasScheme && !/^https?:\/\//i.test(raw)) {
      throw codedError("INVALID_URL", "Only HTTP and HTTPS protocols are supported.");
    }
    currentUrl = new URL(hasScheme ? raw : `http://${raw}`);
    if (!["http:", "https:"].includes(currentUrl.protocol)) {
      throw codedError("INVALID_URL", "Protocol must be http: or https:");
    }
  } catch (urlErr) {
    return {
      success: false,
      inputUrl: targetUrl,
      error: "INVALID_URL",
      message: urlErr.message || "Invalid target URL format. Must start with http:// or https://",
      finalUrl: null,
      finalStatus: null,
      redirectCount: 0,
      totalTimeMs: 0,
      chain: [],
    };
  }

  const chain = [];
  const visitedKeys = new Set();
  const start = performance.now();

  const buildResult = (extra = {}) => {
    const lastHop = chain.at(-1);
    const redirectCount = Math.max(chain.length - 1, 0);
    const totalTimeMs = Math.round(performance.now() - start);
    const initialUrlStr = targetUrl;
    const finalUrlStr = lastHop?.url ?? currentUrl.toString();
    const finalStatus = lastHop?.statusCode ?? null;
    const isHttpsUpgrade =
      chain.length > 1 &&
      chain[0].url.startsWith("http://") &&
      finalUrlStr.startsWith("https://");
    const isHttpsDowngrade =
      chain.length > 1 &&
      chain[0].url.startsWith("https://") &&
      finalUrlStr.startsWith("http://");

    return {
      success: extra.error ? false : true,
      inputUrl: initialUrlStr,
      finalUrl: finalUrlStr,
      finalStatus,
      finalStatusText: lastHop?.statusText ?? (finalStatus ? getStatusText(finalStatus) : null),
      redirectCount,
      totalTimeMs,
      chain,
      summary: {
        hasRedirects: redirectCount > 0,
        redirectCount,
        isHttpsUpgrade,
        isHttpsDowngrade,
        destinationHealthy: finalStatus != null && finalStatus >= 200 && finalStatus < 400,
        hstsEnforced: Boolean(lastHop?.hsts),
        chainTypes: chain.map((h) => h.redirectType).filter(Boolean),
      },
      ...extra,
    };
  };

  try {
    for (let hop = 1; hop <= maxRedirects + 1; hop++) {
      const href = currentUrl.toString();
      const canonicalKey = canonicalUrlKey(currentUrl);

      // Check SSRF protection on each hop
      if (isPrivateHost(currentUrl.hostname)) {
        throw codedError(
          "BLOCKED_PRIVATE_IP",
          `Redirect target '${href}' resolved to a restricted or private address.`
        );
      }

      // Check for redirect loop
      if (visitedKeys.has(canonicalKey)) {
        throw codedError("REDIRECT_LOOP", `Redirect loop detected at ${href}`);
      }
      visitedKeys.add(canonicalKey);

      const probeResult = await probe(currentUrl, {
        timeout,
        userAgent,
        checkMetaRefresh: followMetaRefresh && hop <= maxRedirects,
      });

      const {
        statusCode,
        statusText,
        location,
        metaRefreshUrl,
        timeMs,
        remoteIp,
        server,
        contentType,
        hsts,
        xRedirectBy,
      } = probeResult;

      let nextUrl = null;
      let redirectType = null;

      if (REDIRECT_CODES.has(statusCode) && location) {
        nextUrl = sanitizeLocationHeader(location, currentUrl);
        redirectType = getRedirectType(statusCode);
      } else if (followMetaRefresh && metaRefreshUrl) {
        nextUrl = sanitizeLocationHeader(metaRefreshUrl, currentUrl);
        redirectType = "HTML Meta Refresh";
      }

      chain.push({
        hop,
        url: href,
        statusCode,
        statusText,
        redirectsTo: nextUrl?.toString() ?? null,
        redirectType,
        timeMs,
        ip: remoteIp,
        server,
        contentType,
        hsts,
        xRedirectBy,
      });

      // If no redirect exists, we reached the final destination (200, 400, 404, 500, etc.)
      if (!nextUrl) {
        return buildResult();
      }

      currentUrl = nextUrl;
    }

    throw codedError(
      "TOO_MANY_REDIRECTS",
      `Redirect chain exceeded maximum limit of ${maxRedirects} redirects.`
    );
  } catch (err) {
    const errorFormatted = formatErrorMessage(err);
    return buildResult({
      success: false,
      error: err.code || "REQUEST_FAILED",
      message: errorFormatted,
    });
  }
};

export default findRedirects;
